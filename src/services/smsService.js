const logger = require('../config/logger');
const { runAsSystem } = require('../config/tenantContext');
const { normalizeStatus, rendre, modeleDuStatut, infosLongueur } = require('../utils/smsModeles');

// ============================================================
// ✅ SMS AUX CLIENTS
//
//  Une seule porte d'entrée : mettreEnFile(). Chaque SMS devient un document SmsMessage
//  (file d'attente + historique), puis part par :
//   - passerelle « telephone » (nouvelles sociétés) : le TÉLÉPHONE de la boutique (appli Android
//     « Safiteck SMS ») vient chercher ses SMS (cf. routes/smsPasserelleRoutes) ;
//   - passerelle « textbee » (sociétés existantes) : passerelle de la plateforme, envoi immédiat.
//   Choix du super admin (Organisation.sms.passerelle), sans repli de l'une sur l'autre.
//
//  Option SMS de la société (Organisation.sms) : sans elle, aucun SMS.
//  Quota mensuel (0 = illimité) : SMS en attente, envoyés ou délivrés du mois civil.
// ============================================================

// TEXTBEE_API_URL (env) : réservé aux tests (serveur injoignable) ; jamais à régler en production
const textbeeUrl = () => process.env.TEXTBEE_API_URL || 'https://api.textbee.dev/api/v1/gateway/send-sms';

const MAX_ESSAIS = 3; // tentatives d'envoi par le téléphone
const RESERVATION_MS = 2 * 60 * 1000; // délai pour que le téléphone rende son résultat
const EXPIRATION_MS = 48 * 60 * 60 * 1000; // SMS jamais pris après 48 h : abandonné
const MAX_LOT = 20; // SMS rendus au téléphone par appel

// ============================================================
// ✅ CONSTANTE : numéro par défaut (client sans téléphone)
// ============================================================
const DEFAULT_PHONE = '00000000';

// ============================================================
// ✅ Vérifier si un numéro est le numéro par défaut
// ============================================================
const isDefaultPhone = (phone) => {
  if (!phone) return true;
  if (typeof phone === 'object') return true; // ancienne donnée mal migrée
  const cleaned = String(phone).replace(/[^0-9]/g, '');
  if (!cleaned) return true; // "N/A", "+", "" → considéré par défaut
  return cleaned === DEFAULT_PHONE;
};

// ============================================================
// ✅ Formate un numéro au format E.164
// ============================================================
function formatPhoneNumber(phone) {
  if (!phone) return null;
  if (typeof phone === 'object') return null;

  let cleaned = String(phone).replace(/[^\d+]/g, '');
  if (!cleaned || cleaned === '+') return null;

  if (!cleaned.startsWith('+')) {
    if (cleaned.startsWith('216')) cleaned = '+' + cleaned;
    else if (cleaned.length === 8) cleaned = '+216' + cleaned;
    else cleaned = '+' + cleaned;
  }
  return cleaned;
}

// ============================================================
// ✅ Option SMS de la société + quota du mois
// ============================================================
const debutDuMois = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), 1);
const STATUTS_COMPTES = ['en_attente', 'reserve', 'envoye', 'delivre'];

/** Nombre de SMS du mois civil (hors échecs) d'une société. */
const smsDuMois = (organisation) => runAsSystem(() => require('../models/SmsMessage')
  .countDocuments({ organisation, createdAt: { $gte: debutDuMois() }, statut: { $in: STATUTS_COMPTES } }).exec());

/** Option SMS : { ok, passerelle } ou { ok:false, erreur }. passerelle : telephone | textbee. */
const verifierOption = async (organisation) => {
  const Organisation = require('../models/Organisation');
  const org = await Organisation.findById(organisation).select('sms').lean();
  if (!org?.sms?.actif) return { ok: false, erreur: 'SMS non activés pour cette société' };
  const quota = Number(org.sms.quotaMensuel) || 0;
  if (quota > 0 && (await smsDuMois(organisation)) >= quota) {
    return { ok: false, erreur: `Quota mensuel de SMS atteint (${quota})` };
  }
  return { ok: true, passerelle: org.sms.passerelle === 'textbee' ? 'textbee' : 'telephone' };
};

// ============================================================
// ✅ Ancienne passerelle de la plateforme (TextBee) — transition
// ============================================================
const envoyerTextbee = async (phone, message) => {
  const response = await fetch(textbeeUrl(), {
    method: 'POST',
    headers: { 'x-api-key': process.env.TEXTBEE_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipients: [phone], message }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || data.message || `HTTP ${response.status}`);
  }
};

// ============================================================
// ✅ PORTE D'ENTRÉE : mettre un SMS en file
//   { organisation, boutique, telephone, message, clientNom, origine:{type,reparation,numero,statut}, userId }
//   → { ok, statut:'en_attente'|'envoye'|'echec', sms (document), telephone, erreur }
//   ok:false sans document = rien n'a été tenté (option, quota, numéro, aucun canal).
// ============================================================
const mettreEnFile = async ({ organisation, boutique, telephone, message, clientNom = '', origine = {}, userId = null }) => {
  if (!organisation || !boutique) return { ok: false, erreur: 'Société ou boutique manquante' };
  if (isDefaultPhone(telephone)) return { ok: false, erreur: `Numéro par défaut ou invalide (${telephone || 'aucun'})` };
  const phone = formatPhoneNumber(telephone);
  if (!phone || phone.replace(/\D/g, '').length < 8) return { ok: false, erreur: `Numéro invalide : ${telephone}` };
  const texte = String(message || '').trim().slice(0, 1000);
  if (!texte) return { ok: false, erreur: 'Message vide' };

  const option = await verifierOption(organisation);
  if (!option.ok) return option;

  return runAsSystem(async () => {
    const SmsAppareil = require('../models/SmsAppareil');
    const SmsMessage = require('../models/SmsMessage');
    // Passerelle choisie par le super admin, sans repli de l'une sur l'autre :
    //  textbee  → passerelle de la plateforme (sociétés existantes)
    //  telephone → téléphone de la boutique (nouvelles sociétés)
    let canal;
    if (option.passerelle === 'textbee') {
      if (!process.env.TEXTBEE_API_KEY) return { ok: false, erreur: 'Passerelle SMS indisponible pour le moment. Contactez le support Safiteck.' };
      canal = 'textbee';
    } else {
      if (!(await SmsAppareil.exists({ organisation, boutique, actif: true }))) return { ok: false, erreur: 'Aucun téléphone SMS lié à cette boutique (Paramètres → SMS)' };
      canal = 'appareil';
    }

    const sms = await SmsMessage.create({
      organisation, boutique, telephone: phone, message: texte, clientNom, canal,
      origine: { type: origine.type || 'manuel', reparation: origine.reparation || null, numero: origine.numero || '', statut: origine.statut || '' },
      parties: infosLongueur(texte).parties || 1,
      creePar: userId,
    });

    if (canal === 'appareil') {
      logger.info(`📨 SMS en file pour ${phone} (boutique ${boutique})`);
      return { ok: true, statut: 'en_attente', sms, telephone: phone };
    }

    // Passerelle de la plateforme : envoi immédiat
    try {
      await envoyerTextbee(phone, texte);
      sms.set({ statut: 'envoye', envoyeLe: new Date(), essais: 1 });
      await sms.save();
      logger.info(`✅ SMS envoyé à ${phone} (passerelle plateforme)`);
      return { ok: true, statut: 'envoye', sms, telephone: phone };
    } catch (error) {
      sms.set({ statut: 'echec', erreur: error.message, essais: 1 });
      await sms.save();
      logger.error(`❌ Échec SMS vers ${phone} : ${error.message}`);
      return { ok: false, statut: 'echec', sms, telephone: phone, erreur: error.message };
    }
  });
};

// ============================================================
// ✅ Variables d'une réparation pour les modèles ({client}, {numero}, {appareil}…)
// ============================================================
const montant = (v) => `${(Math.round((Number(v) || 0) * 1000) / 1000).toFixed(3).replace('.', ',')} DT`;
const courte = (t, max) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 3).trim()}...` : s;
};
const idDe = (v) => (v && v._id ? v._id : v) || null;

const variablesReparation = async (reparation) => {
  const { identiteBoutique } = require('./identiteBoutique');
  const identite = await identiteBoutique(reparation);
  const nomDe = async (modele, v) => {
    if (v && typeof v === 'object' && v.nom) return v.nom;
    const id = idDe(v);
    if (!id) return '';
    const doc = await runAsSystem(() => require(`../models/${modele}`).findById(id).select('nom').lean().exec()).catch(() => null);
    return doc?.nom || '';
  };
  const [marque, modele] = await Promise.all([nomDe('Marque', reparation.marque), nomDe('Modele', reparation.modele)]);
  const prix = reparation.prixTotal !== undefined ? reparation.prixTotal : Number(reparation.prix) || 0;
  const reste = reparation.reste !== undefined ? reparation.reste : Math.max(0, prix - (Number(reparation.acompte) || 0));
  const base = String(process.env.APP_PUBLIC_URL || process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  return {
    client: reparation.client?.nom || 'Client',
    numero: reparation.numero || '',
    appareil: [marque, modele].filter(Boolean).join(' '),
    // ✅ Description du problème dans le SMS (40 caractères au plus : le message reste en 1 SMS)
    description: courte(reparation.problemeDeclare, 40),
    boutique: identite.nom || 'Votre réparateur', // jamais un nom commun à la plateforme
    telephone_boutique: String(identite.telephone || '').split('\n')[0],
    prix: montant(prix),
    reste: montant(reste),
    lien_suivi: base && reparation.suiviToken ? `${base}/s/${reparation.suiviToken}` : '',
  };
};

/**
 * SMS lié à une réparation (statut ou envoi manuel) : texte du modèle → variables → file.
 * Retourne TOUJOURS un objet diagnostic (format de Reparation.smsEnvoyes) :
 * skip:true = rien n'a été tenté ; statutEnvoi : en_attente | succes | echec.
 */
const envoyerPourReparation = async (reparation, texte, { statut = 'Message', statutId = null, userId = null, type = 'reparation' } = {}) => {
  const baseError = {
    statut,
    statutId: statutId || reparation?.status?._id || reparation?.status || null,
    telephone: reparation?.client?.phone || 'N/A',
    clientNom: reparation?.client?.nom || 'Client',
    envoyePar: userId,
    envoyeLe: new Date(),
    statutEnvoi: 'echec',
    erreur: null,
    skip: true,
  };
  try {
    if (!reparation?.client?.phone) return { ...baseError, erreur: `Pas de téléphone pour ${reparation?.numero || 'N/A'}` };
    if (isDefaultPhone(reparation.client.phone)) return { ...baseError, erreur: `Numéro par défaut ou invalide (${reparation.client.phone})` };
    const option = await verifierOption(reparation.organisation);
    if (!option.ok) return { ...baseError, erreur: option.erreur };
    if (!String(texte || '').trim()) return { ...baseError, erreur: 'Message vide' };

    const messageBody = rendre(texte, await variablesReparation(reparation));
    const r = await mettreEnFile({
      organisation: reparation.organisation,
      boutique: idDe(reparation.boutique),
      telephone: reparation.client.phone,
      message: messageBody,
      clientNom: reparation.client.nom || '',
      origine: { type, reparation: reparation._id, numero: reparation.numero, statut },
      userId,
    });
    if (!r.sms) return { ...baseError, message: messageBody, erreur: r.erreur };
    return {
      ...baseError,
      sms: r.sms._id,
      message: messageBody,
      telephone: r.telephone,
      statutEnvoi: r.statut === 'en_attente' ? 'en_attente' : r.ok ? 'succes' : 'echec',
      erreur: r.ok ? null : r.erreur,
      skip: false,
    };
  } catch (error) {
    logger.error(`❌ Échec SMS pour ${reparation?.numero}: ${error.message}`);
    return { ...baseError, skip: false, message: 'SMS', erreur: error.message };
  }
};

// ============================================================
// ✅ SMS de changement de statut : modèle du statut (Status.sms), sinon texte par défaut du libellé.
//    status : document Status (ou libellé seul, compatibilité).
// ============================================================
exports.sendStatusSMS = async (reparation, status, userId) => {
  const st = status && typeof status === 'object' ? status : { label: String(status || '') };
  const modele = modeleDuStatut(st);
  const diag = { statut: st.label, statutId: st._id || null, telephone: reparation?.client?.phone || 'N/A', clientNom: reparation?.client?.nom || 'Client', envoyePar: userId, envoyeLe: new Date(), statutEnvoi: 'echec', skip: true };
  // Option SMS d'abord : une société sans l'option n'a aucun autre message
  const option = await verifierOption(reparation?.organisation).catch((e) => ({ ok: false, erreur: e.message }));
  if (!option.ok) return { ...diag, erreur: option.erreur };
  if (!modele.texte) return { ...diag, erreur: `Aucun modèle SMS pour le statut "${st.label}"` };
  if (!modele.actif) return { ...diag, erreur: `SMS désactivé pour le statut "${st.label}" (Paramètres → SMS)` };
  return envoyerPourReparation(reparation, modele.texte, { statut: st.label, statutId: st._id, userId });
};

// ============================================================
// ✅ PASSERELLE : appels du téléphone de la boutique
//    (contexte système ; tout est limité à appareil.boutique)
// ============================================================

/** Reflète le résultat sur l'historique de la réparation (Reparation.smsEnvoyes). */
const refleterSurReparation = async (sms) => {
  if (!sms.origine?.reparation) return;
  const Reparation = require('../models/Reparation');
  const statutEnvoi = ['envoye', 'delivre'].includes(sms.statut) ? 'succes' : sms.statut === 'echec' ? 'echec' : 'en_attente';
  await Reparation.updateOne(
    { _id: sms.origine.reparation, 'smsEnvoyes.sms': sms._id },
    { $set: { 'smsEnvoyes.$.statutEnvoi': statutEnvoi, 'smsEnvoyes.$.erreur': statutEnvoi === 'echec' ? sms.erreur : null } },
  ).exec();
};

/**
 * Remet en file les SMS réservés sans réponse, abandonne ceux qui ont épuisé leurs essais
 * ou attendent depuis trop longtemps. filtre : { boutique } (téléphone) ou {} (toutes).
 */
const recupererBloques = (filtre = {}) => runAsSystem(async () => {
  const SmsMessage = require('../models/SmsMessage');
  const maintenant = new Date();
  const base = { ...filtre, canal: 'appareil' };
  // Réservés expirés : encore des essais → en attente ; sinon échec
  await SmsMessage.updateMany(
    { ...base, statut: 'reserve', reserveJusqua: { $lt: maintenant }, essais: { $lt: MAX_ESSAIS } },
    { $set: { statut: 'en_attente', reserveJusqua: null, appareil: null } },
  ).exec();
  const abandonnes = await SmsMessage.find({
    ...base,
    $or: [
      { statut: 'reserve', reserveJusqua: { $lt: maintenant }, essais: { $gte: MAX_ESSAIS } },
      { statut: 'en_attente', createdAt: { $lt: new Date(maintenant - EXPIRATION_MS) } },
    ],
  }).exec();
  for (const sms of abandonnes) {
    sms.set({
      statut: 'echec', reserveJusqua: null,
      erreur: sms.statut === 'reserve' ? 'Pas de réponse du téléphone après 3 essais' : 'Téléphone SMS hors ligne pendant plus de 48 h',
    });
    await sms.save();
    await refleterSurReparation(sms);
  }
  return abandonnes.length;
});

/** Signal du téléphone (voyant + état). infos : { batterie, enCharge, reseau, modele, versionApp } */
const enregistrerSignal = (appareil, infos = {}) => runAsSystem(async () => {
  const SmsAppareil = require('../models/SmsAppareil');
  const set = { dernierSignal: new Date() };
  const b = Number(infos.batterie);
  if (infos.batterie !== undefined && Number.isFinite(b)) set.batterie = Math.max(0, Math.min(100, Math.round(b)));
  if (typeof infos.enCharge === 'boolean') set.enCharge = infos.enCharge;
  for (const [k, max] of [['reseau', 60], ['modele', 80], ['versionApp', 20]]) {
    if (typeof infos[k] === 'string') set[k] = infos[k].trim().slice(0, max);
  }
  await SmsAppareil.updateOne({ _id: appareil._id }, { $set: set }).exec();
});

/** Réserve et rend les prochains SMS de la boutique du téléphone (plus anciens d'abord). */
const prendreAEnvoyer = async (appareil, max = 10) => {
  await recupererBloques({ boutique: appareil.boutique });
  const n = Math.max(1, Math.min(MAX_LOT, Number(max) || 10));
  return runAsSystem(async () => {
    const SmsMessage = require('../models/SmsMessage');
    const lot = [];
    for (let i = 0; i < n; i += 1) {
      // Réservation atomique : un SMS ne peut pas partir deux fois
      const sms = await SmsMessage.findOneAndUpdate(
        { boutique: appareil.boutique, canal: 'appareil', statut: 'en_attente' },
        { $set: { statut: 'reserve', appareil: appareil._id, reserveJusqua: new Date(Date.now() + RESERVATION_MS) }, $inc: { essais: 1 } },
        { sort: { createdAt: 1 }, returnDocument: 'after' },
      ).exec();
      if (!sms) break;
      lot.push({ id: String(sms._id), telephone: sms.telephone, message: sms.message, parties: sms.parties });
    }
    return lot;
  });
};

/**
 * Résultats rendus par le téléphone : [{ id, statut:'envoye'|'delivre'|'echec', erreur }].
 * Échec avec des essais restants → remis en file. Retourne le nombre de SMS mis à jour.
 */
const enregistrerResultats = (appareil, resultats = []) => runAsSystem(async () => {
  const mongoose = require('mongoose');
  const SmsMessage = require('../models/SmsMessage');
  let n = 0;
  for (const r of (Array.isArray(resultats) ? resultats : []).slice(0, 100)) {
    if (!r || !mongoose.isValidObjectId(r.id) || !['envoye', 'delivre', 'echec'].includes(r.statut)) continue;
    const sms = await SmsMessage.findOne({ _id: r.id, boutique: appareil.boutique, canal: 'appareil', appareil: appareil._id }).exec();
    if (!sms) continue;
    const maintenant = new Date();
    if (r.statut === 'envoye' && sms.statut === 'reserve') {
      sms.set({ statut: 'envoye', envoyeLe: maintenant, reserveJusqua: null, erreur: null });
    } else if (r.statut === 'delivre' && ['reserve', 'envoye'].includes(sms.statut)) {
      sms.set({ statut: 'delivre', envoyeLe: sms.envoyeLe || maintenant, delivreLe: maintenant, reserveJusqua: null, erreur: null });
    } else if (r.statut === 'echec' && sms.statut === 'reserve') {
      const erreur = String(r.erreur || 'Échec de l\'envoi par le téléphone').slice(0, 300);
      if (sms.essais < MAX_ESSAIS) sms.set({ statut: 'en_attente', appareil: null, reserveJusqua: null, erreur });
      else sms.set({ statut: 'echec', reserveJusqua: null, erreur });
    } else {
      continue; // transition impossible (doublon, ordre inversé…) : ignorée
    }
    await sms.save();
    await refleterSurReparation(sms);
    n += 1;
  }
  return n;
});

// ============================================================
// ✅ Entretien périodique : SMS bloqués de toutes les boutiques (téléphones éteints)
// ============================================================
const demarrerEntretienSms = () => {
  const t = setInterval(() => {
    recupererBloques().catch((e) => logger.error(`Entretien SMS : ${e.message}`));
  }, 10 * 60 * 1000);
  t.unref();
};

exports.normalizeStatus = normalizeStatus;
exports.formatPhoneNumber = formatPhoneNumber;
exports.infosLongueur = infosLongueur;
exports.mettreEnFile = mettreEnFile;
exports.envoyerPourReparation = envoyerPourReparation;
exports.variablesReparation = variablesReparation;
exports.isDefaultPhone = isDefaultPhone;
exports.verifierOption = verifierOption;
exports.smsDuMois = smsDuMois;
exports.prendreAEnvoyer = prendreAEnvoyer;
exports.enregistrerResultats = enregistrerResultats;
exports.enregistrerSignal = enregistrerSignal;
exports.recupererBloques = recupererBloques;
exports.demarrerEntretienSms = demarrerEntretienSms;
exports.MAX_ESSAIS = MAX_ESSAIS;

// ============================================================
// ✅ SMS de la plateforme (alertes au super admin, activation de compte)
//    Ne dépend d'aucune réparation ni de l'option SMS. Retourne { ok, erreur }.
// ============================================================
exports.envoyerSMS = async (telephone, message) => {
  const phone = formatPhoneNumber(telephone);
  if (!phone) return { ok: false, erreur: 'Numéro invalide' };
  if (!process.env.TEXTBEE_API_KEY) return { ok: false, erreur: 'TEXTBEE_API_KEY non configurée' };
  try {
    await envoyerTextbee(phone, String(message).slice(0, 600));
    logger.info(`✅ SMS plateforme envoyé à ${phone}`);
    return { ok: true };
  } catch (error) {
    logger.error(`❌ SMS plateforme vers ${phone} : ${error.message}`);
    return { ok: false, erreur: error.message };
  }
};
