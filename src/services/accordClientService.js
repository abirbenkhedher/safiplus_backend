const mongoose = require('mongoose');
const logger = require('../config/logger');
const Reparation = require('../models/Reparation');
const { AppError } = require('../utils/appError');
const { etapeReparation } = require('../utils/etapeReparation');
const { isStatutNonRepare, prixTotalReparation } = require('../utils/statutReparation');

// ============================================================
// ✅ ACCORD DU CLIENT DEPUIS SON TÉLÉPHONE (2026-12-30)
// ------------------------------------------------------------
// Sur la page de suivi (lien secret /s/<code>), le client accepte ou refuse lui-même chaque
// imprévu « en attente » qui a un prix.
//  - reponsesClient : preuve (texte et prix vus par le client, réponse, date, appareil) ;
//    on y ajoute seulement, le formulaire des employés ne peut ni la modifier ni l'effacer ;
//  - imprevus[].parClient : la décision vient du client → l'employé ne peut plus la changer,
//    sauf en changeant le texte ou le prix (la réponse ne vaut plus : nouvelle demande).
// ============================================================
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
const mil = (v) => Math.round((Number(v) || 0) * 1000);
const enAttente = (i) => i.accepte === null || i.accepte === undefined;
const aDemander = (i) => enAttente(i) && mil(i.prixSupplementaire) > 0 && !!String(i.description || '').trim();

/** Le client peut encore répondre : appareil pas rendu, dossier pas clôturé, pas « non réparé ». */
const reponsePossible = (rep, label) =>
  !rep.dateCloture && etapeReparation(label) !== 'livree' && !isStatutNonRepare(label);

/** Partie « accord » des données publiques (lien secret seulement, statut peuplé). */
const donneesAccord = (rep) => ({
  demandes: reponsePossible(rep, rep.status?.label)
    ? (rep.diagnosticImprevus?.imprevus || []).filter(aDemander)
      .map((i) => ({ id: String(i._id), description: i.description, prix: i.prixSupplementaire }))
    : [],
  reponses: (rep.reponsesClient || [])
    .map((r) => ({ description: r.description, prix: r.prixSupplementaire, accepte: r.accepte, date: r.date })),
});

/** Nouveaux imprévus saisis par un employé : jamais « répondu par le client ». */
const imprevusCreation = (liste) => (liste || []).filter((i) => i.description?.trim()).map((i) => ({ ...i, parClient: false }));

/** Imprévu d'avant correspondant à une ligne du formulaire (par identifiant, sinon même place et même texte). */
const ancienImprevu = (anciens, nouveau, idx) => {
  const liste = anciens || [];
  if (nouveau._id) return liste.find((o) => String(o._id) === String(nouveau._id)) || null;
  const o = liste[idx];
  return o && String(o.description).trim() === String(nouveau.description).trim() ? o : null;
};

/** Formulaire employé : une réponse du client reste valable tant que le texte et le prix n'ont pas changé. */
const garderReponseClient = (ancien, nouveau) => {
  if (!ancien?.parClient) return null;
  const pareil = String(ancien.description).trim() === String(nouveau.description).trim()
    && mil(ancien.prixSupplementaire) === mil(nouveau.prixSupplementaire);
  if (pareil) return { accepte: ancien.accepte, dateDecision: ancien.dateDecision, decisionPar: null, parClient: true };
  // Texte ou prix changé : la réponse ne vaut plus (sauf décision choisie ensuite par l'employé : parClient === false)
  return nouveau.parClient === false ? null : { accepte: null, dateDecision: null, decisionPar: null, parClient: false };
};

const resume = (rep) => ({
  constat: rep.diagnosticImprevus?.constat || '',
  imprevus: (rep.diagnosticImprevus?.imprevus || [])
    .map((i) => ({ description: i.description, prixSupplementaire: i.prixSupplementaire, accepte: i.accepte })),
});

/** Prévient les employés du dossier (notification push, si activée sur leur appareil). */
const prevenir = async (rep, reponse) => {
  const { pushActif, envoyer } = require('./pushService');
  if (!pushActif()) return;
  const User = require('../models/User');
  const PushSubscription = require('../models/PushSubscription');
  const ids = [...new Set([rep.prisEnChargePar, rep.reparateur, rep.representant, rep.createdBy].filter(Boolean).map(String))];
  const actifs = await User.find({ _id: { $in: ids }, isActive: { $ne: false } }).select('_id').lean();
  const subs = await PushSubscription.find({ user: { $in: actifs.map((u) => u._id) } }).lean();
  await Promise.all(subs.map((s) => envoyer(s, {
    title: `${reponse.accepte ? '✅ Client d\'accord' : '❌ Client pas d\'accord'} — ${rep.numero}`,
    body: `${reponse.description} : + ${Number(reponse.prixSupplementaire).toFixed(2)} DT`,
    url: `/reparations/${rep._id}`,
    tag: `safiteck-accord-${rep._id}`,
  })));
};

/**
 * Réponse du client (route publique, contexte système).
 * prix = prix affiché au client : s'il a changé entre-temps, la réponse est refusée.
 */
const repondre = async ({ token, imprevuId, accepte, prix, ip, appareil }) => {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw new AppError('Lien de suivi invalide', 404);
  if (typeof accepte !== 'boolean' || !mongoose.isValidObjectId(imprevuId)) throw new AppError('Réponse invalide');
  const rep = await Reparation.findOne({ suiviToken: token, isDeleted: false });
  if (!rep) throw new AppError('Lien de suivi invalide ou expiré', 404);

  const change = 'La demande a changé : relisez la page avant de répondre.';
  const imp = rep.diagnosticImprevus?.imprevus?.id(imprevuId);
  if (!imp) throw new AppError(change, 409);
  if (!enAttente(imp)) throw new AppError('Une réponse est déjà enregistrée. Pour changer d\'avis, appelez la boutique.', 409);
  if (!aDemander(imp) || mil(imp.prixSupplementaire) !== mil(prix)) throw new AppError(change, 409);

  const status = await mongoose.model('Status').findById(rep.status).select('label').lean();
  const facture = await require('./venteService').factureActiveDeReparation(rep._id);
  if (facture || !reponsePossible(rep, status?.label)) {
    throw new AppError('Ce dossier est terminé : appelez la boutique.', 409);
  }

  const date = new Date();
  const avant = resume(rep);
  imp.accepte = accepte;
  imp.dateDecision = date;
  imp.decisionPar = null;
  imp.parClient = true;
  const reponse = {
    imprevu: imp._id, description: imp.description, prixSupplementaire: imp.prixSupplementaire,
    accepte, date, ip: String(ip || '').slice(0, 60), appareil: String(appareil || '').slice(0, 300),
  };
  rep.reponsesClient.push(reponse);
  rep.modifications.push({
    field: 'diagnosticImprevus', oldValue: avant, newValue: resume(rep), modifiedBy: null, modifiedAt: date,
    source: 'client', comment: 'Réponse du client depuis le lien de suivi',
  });
  if (accepte) {
    const total = mil(prixTotalReparation(rep));
    const acompte = mil(rep.acompte);
    rep.paymentType = acompte <= 0 ? 'unpaid' : acompte >= total ? 'paid' : 'partial';
  }
  try {
    await rep.save();
  } catch (e) {
    // Double appui, ou employé qui enregistre au même moment : rien n'est écrasé
    if (e?.name === 'VersionError') throw new AppError(change, 409);
    throw e;
  }
  logger.info(`📱 ${rep.numero} : imprévu ${accepte ? 'accepté' : 'refusé'} par le client (lien de suivi)`);
  prevenir(rep, reponse).catch((e) => logger.warn(`Accord client, notification : ${e.message}`));
};

module.exports = { donneesAccord, imprevusCreation, ancienImprevu, garderReponseClient, repondre };
