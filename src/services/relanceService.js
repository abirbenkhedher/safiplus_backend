const mongoose = require('mongoose');
const DocumentVente = require('../models/DocumentVente');
const Reparation = require('../models/Reparation');
const Client = require('../models/Client');
const Boutique = require('../models/Boutique');
const RelanceClient = require('../models/RelanceClient');
const { getTenant } = require('../config/tenantContext');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ RELANCE DES CLIENTS (administrateurs)
// ------------------------------------------------------------
// Sans IA externe (gratuit, illimité) : statistiques sur l'historique des clients.
//  - perdu      : client habitué (au moins 3 visites en 2 ans) qui ne vient plus :
//                 absent depuis plus de 2,5 fois son rythme habituel (et au moins 60 jours)
//  - batterie   : batterie changée il y a 12 à 24 mois → proposer un contrôle
//  - protection : écran réparé il y a 15 jours à 6 mois, aucune protection achetée depuis
// Une visite = un jour avec une vente (facture / ticket) ou une réception de réparation.
// Rien n'est envoyé tout seul : l'administrateur relance (SMS, WhatsApp, appel) ou écarte.
// Un client relancé n'est plus proposé pendant 60 jours, un client écarté pendant 180 jours.
// ============================================================
const SEUILS = {
  moisHistorique: 24,
  visitesMin: 3,
  facteur: 2.5,
  joursMinPerdu: 60,
  joursMaxPerdu: 730,
  batterieMinMois: 12,
  batterieMaxMois: 24,
  protectionMinJours: 15,
  protectionMaxJours: 183,
  delaiRelance: 60,
  ignoreJours: 180,
  retourJours: 30,
  statsJours: 90,
};
const JOUR = 86400000;
const RE_BATTERIE = /batt/i;
const RE_ECRAN = /([ée]cran|lcd|oled|afficheur|vitre|tactile)/i;
const RE_PROTECTION = /(verre|protect|film|prot[eè]ge|hydrogel)/i;

const MODELES = {
  perdu: 'Bonjour {client}, cela fait longtemps ! L\'équipe {boutique} est toujours là pour vos réparations et accessoires. À bientôt !',
  batterie: 'Bonjour {client}, la batterie de votre {appareil} a été changée chez {boutique} il y a {mois} mois. Passez la faire contrôler. À bientôt !',
  protection: 'Bonjour {client}, pour protéger l\'écran de votre {appareil} réparé chez {boutique}, pensez au verre trempé. Passez nous voir !',
};

const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const idStr = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '');
const jourISO = (d) => new Date(d).toISOString().slice(0, 10);
const joursDepuis = (d, maintenant) => Math.floor((maintenant - new Date(d)) / JOUR);
const mediane = (l) => {
  if (!l.length) return null;
  const t = [...l].sort((a, b) => a - b);
  const m = Math.floor(t.length / 2);
  return t.length % 2 ? t[m] : (t[m - 1] + t[m]) / 2;
};
const remplir = (modele, v) => modele.replace(/\{(\w+)\}/g, (x, k) => (v[k] !== undefined && v[k] !== '' ? String(v[k]) : x))
  .replace(/ de votre \{appareil\}/g, '').replace(/ \{appareil\}/g, '').replace(/\{\w+\}/g, '').replace(/\s{2,}/g, ' ').trim();
const nomAppareil = (r) => [r.marque?.nom, r.modele?.nom].filter(Boolean).join(' ') || r.objet?.nom || '';

/** Visites par client (jours distincts), montant dépensé, dernière boutique. */
const visites = async (depuis) => {
  const [ventes, reps] = await Promise.all([
    DocumentVente.aggregate([
      { $match: { type: { $in: ['FACTURE', 'TICKET'] }, statut: 'valide', isDeleted: false, client: { $ne: null }, date: { $gte: depuis } } },
      { $sort: { date: 1 } },
      { $group: { _id: '$client', jours: { $addToSet: { $dateToString: { format: '%Y-%m-%d', date: '$date' } } }, total: { $sum: '$netAPayer' }, derniere: { $max: '$date' }, boutique: { $last: '$boutique' } } },
    ]),
    Reparation.aggregate([
      { $match: { isDeleted: { $ne: true }, client: { $ne: null }, dateReception: { $gte: depuis } } },
      { $sort: { dateReception: 1 } },
      { $group: { _id: '$client', jours: { $addToSet: { $dateToString: { format: '%Y-%m-%d', date: '$dateReception' } } }, total: { $sum: '$prix' }, derniere: { $max: '$dateReception' }, boutique: { $last: '$boutique' } } },
    ]),
  ]);
  const par = new Map();
  for (const x of [...ventes, ...reps]) {
    const k = String(x._id);
    const v = par.get(k) || { jours: new Set(), total: 0, derniere: null, boutique: null };
    x.jours.forEach((j) => v.jours.add(j));
    v.total += Number(x.total) || 0;
    if (!v.derniere || x.derniere > v.derniere) { v.derniere = x.derniere; v.boutique = x.boutique; }
    par.set(k, v);
  }
  return par;
};

/** Candidats « client perdu ». */
const clientsPerdus = (par, maintenant) => {
  const out = [];
  for (const [client, v] of par) {
    const jours = [...v.jours].sort();
    if (jours.length < SEUILS.visitesMin) continue;
    const ecarts = [];
    for (let i = 1; i < jours.length; i++) ecarts.push((new Date(jours[i]) - new Date(jours[i - 1])) / JOUR);
    const rythme = Math.max(1, Math.round(mediane(ecarts)));
    const absent = joursDepuis(jours[jours.length - 1], maintenant);
    if (absent < SEUILS.joursMinPerdu || absent > SEUILS.joursMaxPerdu || absent < rythme * SEUILS.facteur) continue;
    out.push({
      client, motif: 'perdu', date: v.derniere, boutique: v.boutique, depense: r3(v.total),
      raison: `Venait en moyenne tous les ${rythme} jours (${jours.length} visites), plus venu depuis ${absent} jours.`,
      score: v.total, vars: {},
    });
  }
  return out;
};

/** Candidats « batterie » et « protection d'écran » (réparations livrées). */
const occasionsReparations = async (maintenant) => {
  const depuis = new Date(maintenant.getTime() - SEUILS.batterieMaxMois * 31 * JOUR);
  const reps = await Reparation.find({
    isDeleted: { $ne: true }, isSAV: { $ne: true }, isReparable: { $ne: false }, client: { $ne: null },
    $or: [{ dateLivraison: { $gte: depuis } }, { dateLivraison: null, dateFinReelle: { $gte: depuis } }],
  }).select('client numero panneType dateLivraison dateFinReelle boutique marque modele objet')
    .populate('marque modele objet', 'nom').sort({ dateLivraison: -1 }).lean();
  const out = [];
  const vus = new Set();
  const ecransPar = new Map(); // client → date de la réparation d'écran (pour la vérification des achats)
  for (const r of reps) {
    const fin = r.dateLivraison || r.dateFinReelle;
    if (!fin) continue;
    const j = joursDepuis(fin, maintenant);
    const pannes = (r.panneType || []).join(' ');
    const appareil = nomAppareil(r);
    const c = idStr(r.client);
    if (RE_BATTERIE.test(pannes) && j >= SEUILS.batterieMinMois * 30.4 && j <= SEUILS.batterieMaxMois * 30.4 && !vus.has(`batterie:${c}`)) {
      vus.add(`batterie:${c}`);
      const mois = Math.round(j / 30.4);
      out.push({
        client: c, motif: 'batterie', date: fin, boutique: r.boutique, depense: null, score: -j,
        raison: `Batterie changée il y a ${mois} mois${appareil ? ` (${appareil})` : ''}, dossier ${r.numero || ''}.`,
        vars: { appareil, mois }, reparation: { _id: r._id, numero: r.numero },
      });
    }
    if (RE_ECRAN.test(pannes) && j >= SEUILS.protectionMinJours && j <= SEUILS.protectionMaxJours && !vus.has(`protection:${c}`)) {
      vus.add(`protection:${c}`);
      ecransPar.set(c, fin);
      out.push({
        client: c, motif: 'protection', date: fin, boutique: r.boutique, depense: null, score: -j,
        raison: `Écran réparé il y a ${j} jours${appareil ? ` (${appareil})` : ''}, aucune protection achetée depuis.`,
        vars: { appareil }, reparation: { _id: r._id, numero: r.numero },
      });
    }
  }
  // Protection déjà achetée depuis la réparation : pas de relance
  if (ecransPar.size) {
    const achats = await DocumentVente.find({
      type: { $in: ['FACTURE', 'TICKET'] }, statut: 'valide', isDeleted: false,
      client: { $in: [...ecransPar.keys()].map((x) => new mongoose.Types.ObjectId(x)) },
      date: { $gte: new Date(maintenant.getTime() - SEUILS.protectionMaxJours * JOUR) },
    }).select('client date lignes.designation').lean();
    const proteges = new Set(achats
      .filter((d) => d.date >= ecransPar.get(String(d.client)) && (d.lignes || []).some((l) => RE_PROTECTION.test(l.designation || '')))
      .map((d) => String(d.client)));
    return out.filter((x) => !(x.motif === 'protection' && proteges.has(x.client)));
  }
  return out;
};

/**
 * Liste des clients à relancer.
 * @param {{ afficherRelances?: boolean }} q
 */
const lister = async (q = {}) => {
  const ctx = getTenant() || {};
  const maintenant = new Date();
  const depuis = new Date(maintenant.getTime() - SEUILS.moisHistorique * 30.4 * JOUR);
  const par = await visites(depuis);
  const candidats = [...clientsPerdus(par, maintenant), ...(await occasionsReparations(maintenant))];

  const ids = [...new Set(candidats.map((x) => x.client))];
  const oids = ids.map((x) => new mongoose.Types.ObjectId(x));
  const [clients, enCours, relances, boutiques, organisation] = await Promise.all([
    Client.find({ _id: { $in: oids }, isActive: { $ne: false }, comptoir: { $ne: true }, passager: { $ne: true } }).select('nom phone code').lean(),
    Reparation.distinct('client', { client: { $in: oids }, isDeleted: { $ne: true }, dateFinReelle: null }),
    RelanceClient.find({ client: { $in: oids }, date: { $gte: new Date(maintenant.getTime() - SEUILS.ignoreJours * JOUR) } })
      .sort({ date: -1 }).populate('par', 'firstName lastName username').lean(),
    Boutique.find({ organisation: ctx.organisation }).select('nom').lean(),
    require('../models/Organisation').findById(ctx.organisation).select('sms.actif').lean(),
  ]);
  const { isDefaultPhone } = require('./smsService');
  const parClient = new Map(clients.map((c) => [String(c._id), c]));
  const actifs = new Set(enCours.map(String));
  const nomsB = new Map(boutiques.map((b) => [String(b._id), b.nom]));
  const derniere = new Map();
  for (const r of relances) if (!derniere.has(String(r.client))) derniere.set(String(r.client), r);
  const nomU = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '' : '');

  let sansTelephone = 0;
  const lignes = [];
  for (const x of candidats) {
    const c = parClient.get(x.client);
    if (!c || actifs.has(x.client)) continue; // client supprimé / technique, ou appareil encore à l'atelier
    if (isDefaultPhone(c.phone)) { sansTelephone += 1; continue; }
    const r = derniere.get(x.client);
    const age = r ? joursDepuis(r.date, maintenant) : null;
    const masquee = r && (r.canal === 'ignore' ? age <= SEUILS.ignoreJours : age <= SEUILS.delaiRelance);
    if (masquee && !q.afficherRelances) continue;
    const nomBoutique = nomsB.get(idStr(x.boutique)) || '';
    lignes.push({
      cle: `${x.motif}:${x.client}`,
      motif: x.motif,
      client: { _id: x.client, nom: c.nom, phone: c.phone, code: c.code || '' },
      raison: x.raison,
      depense: x.depense,
      date: x.date,
      boutique: x.boutique ? { _id: idStr(x.boutique), nom: nomBoutique } : null,
      reparation: x.reparation || null,
      message: remplir(MODELES[x.motif], { client: c.nom, boutique: nomBoutique, ...x.vars }),
      relance: r ? { date: r.date, canal: r.canal, par: nomU(r.par) } : null,
      score: x.score,
    });
  }
  const ordre = { perdu: 0, batterie: 1, protection: 2 };
  lignes.sort((a, b) => (!!a.relance - !!b.relance) || ordre[a.motif] - ordre[b.motif] || b.score - a.score);

  // Effet des relances : clients revenus dans les 30 jours (relances des 90 derniers jours)
  const recentes = await RelanceClient.find({ canal: { $ne: 'ignore' }, date: { $gte: new Date(maintenant.getTime() - SEUILS.statsJours * JOUR) } }).select('client date').lean();
  const premiere = new Map();
  for (const r of recentes) {
    const k = String(r.client);
    if (!premiere.has(k) || r.date < premiere.get(k)) premiere.set(k, r.date);
  }
  let revenus = 0;
  for (const [k, d] of premiere) {
    const v = par.get(k);
    const debut = jourISO(new Date(d.getTime() + JOUR));
    const fin = jourISO(new Date(d.getTime() + SEUILS.retourJours * JOUR));
    if (v && [...v.jours].some((j) => j >= debut && j <= fin)) revenus += 1;
  }

  return {
    smsActif: organisation?.sms?.actif === true,
    stats: {
      aRelancer: lignes.filter((l) => !l.relance).length,
      perdus: lignes.filter((l) => !l.relance && l.motif === 'perdu').length,
      depensePerdus: r3(lignes.filter((l) => !l.relance && l.motif === 'perdu').reduce((s, l) => s + (l.depense || 0), 0)),
      relances90: premiere.size,
      revenus90: revenus,
      sansTelephone,
    },
    lignes: lignes.map(({ score, ...l }) => l),
    seuils: SEUILS,
  };
};

/** Enregistre une relance (et envoie le SMS si canal = sms). */
const relancer = async ({ client, motif, canal, message, boutique }, user) => {
  const ctx = getTenant() || {};
  if (!client || !mongoose.isValidObjectId(client)) throw new AppError('Client invalide');
  if (!['perdu', 'batterie', 'protection'].includes(motif)) throw new AppError('Motif invalide');
  if (!['sms', 'whatsapp', 'appel', 'ignore'].includes(canal)) throw new AppError('Canal invalide');
  const c = await Client.findById(client).select('nom phone').lean();
  if (!c) throw new AppError('Client introuvable', 404);
  const texte = String(message || '').trim().slice(0, 1000);
  if (canal === 'sms' && !texte) throw new AppError('Message vide');

  // Boutique : la boutique active, sinon (vue globale) celle de la dernière visite si elle est autorisée
  const autorisees = (ctx.allowed || ctx.boutiques || []).map(String);
  let bout = ctx.boutique ? String(ctx.boutique) : (boutique && autorisees.includes(String(boutique)) ? String(boutique) : null);
  if (!bout && autorisees.length === 1) bout = autorisees[0];

  let sms = null;
  let statut = null;
  if (canal === 'sms') {
    if (!bout) throw new AppError("Choisissez une boutique (en haut de l'écran) pour envoyer le SMS");
    const { mettreEnFile } = require('./smsService');
    const r = await mettreEnFile({
      organisation: ctx.organisation, boutique: bout, telephone: c.phone, message: texte, clientNom: c.nom,
      origine: { type: 'relance' }, userId: user._id || user.id,
    });
    if (!r.ok && !r.sms) throw new AppError(r.erreur || "Le SMS n'a pas pu être envoyé");
    if (!r.ok) throw new AppError(`Échec de l'envoi : ${r.erreur || 'erreur inconnue'}`);
    sms = r.sms?._id || null;
    statut = r.statut;
  }
  const doc = await RelanceClient.create({
    client, motif, canal, message: canal === 'ignore' ? '' : texte, boutique: bout, sms, par: user._id || user.id,
  });
  return { _id: doc._id, canal, statut };
};

module.exports = { lister, relancer, SEUILS, MODELES, remplir };
