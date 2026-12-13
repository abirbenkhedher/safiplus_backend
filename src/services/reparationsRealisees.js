// ============================================================
// ✅ RÉPARATIONS « RÉALISÉES » (cahier complémentaire déc. 2026, §1.1)
// CA réalisé = réparations au statut « Sortie réparée » (payées ou non : crédit et
// paiement partiel inclus), datées du jour de la LIVRAISON.
//  - « Réparé, non livré » → pas encore réalisé (CA potentiel)
//  - « Sortie non réparée » / « Non réparé » → jamais réalisé
// Date de réalisation : dateLivraison ; anciens dossiers sans cette date →
// date de clôture, puis date de fin, puis date de réception.
// ============================================================
const Status = require('../models/Status');
const { isStatutCloture } = require('../utils/statutReparation');

const DATE_REALISATION = {
  $ifNull: ['$dateLivraison', { $ifNull: ['$dateCloture', { $ifNull: ['$dateFinReelle', { $ifNull: ['$dateReception', '$createdAt'] }] }] }],
};

/** Identifiants des statuts « Sortie réparée » (libellés libres de l'organisation). */
const statutsSortieRepare = async () => {
  const sts = await Status.find({}).select('label').lean();
  return sts.filter((s) => isStatutCloture(s.label)).map((s) => s._id);
};

/** Filtre Mongo des réparations réalisées entre start et end (dates incluses). */
const filtreRealise = async (start, end) => ({
  status: { $in: await statutsSortieRepare() },
  $expr: { $and: [{ $gte: [DATE_REALISATION, start] }, { $lte: [DATE_REALISATION, end] }] },
});

/**
 * ✅ Réparés NON LIVRÉS (§1.6) : statut « Réparé » (étape terminée, pas « non réparé »),
 * appareil encore à l'atelier. Situation actuelle : pas de période.
 */
const filtreReparesNonLivres = async () => {
  const { etapeReparation } = require('../utils/etapeReparation');
  const { isStatutNonRepare } = require('../utils/statutReparation');
  const sts = await Status.find({}).select('label').lean();
  const ids = sts.filter((s) => etapeReparation(s.label) === 'terminee' && !isStatutNonRepare(s.label)).map((s) => s._id);
  return { status: { $in: ids } };
};

module.exports = { DATE_REALISATION, statutsSortieRepare, filtreRealise, filtreReparesNonLivres };
