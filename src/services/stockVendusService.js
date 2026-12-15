const MouvementStock = require('../models/MouvementStock');
const { rangeFromQuery } = require('../utils/appError');

// ============================================================
// ✅ Quantités vendues par article sur une période (liste des produits)
//   - vendu      : ventes comptoir / factures / BL (+ occasion), retours déduits
//   - reparation : pièces montées en réparation, annulations déduites
//   Source : mouvements de stock de la boutique (date du mouvement).
// ============================================================
const TYPES_VENTE = ['SORTIE_VENTE', 'RETOUR_VENTE', 'VENTE_OCCASION', 'RETOUR_OCCASION'];
const TYPES_REPARATION = ['RETRAIT_REPARATION', 'RESTAURATION_REPARATION', 'ANNULATION_CONSOMMATION'];

/** Map stockId → { vendu, reparation } pour la période ?vendusDu&vendusAu (AAAA-MM-JJ). */
const quantitesVendues = async (stockIds, query) => {
  if (!stockIds.length) return new Map();
  const [from, to] = rangeFromQuery({ from: query.vendusDu, to: query.vendusAu });
  const lignes = await MouvementStock.aggregate([
    { $match: {
      stock: { $in: stockIds },
      type: { $in: [...TYPES_VENTE, ...TYPES_REPARATION] },
      createdAt: { $gte: from, $lte: to },
    } },
    { $group: {
      _id: '$stock',
      vendu: { $sum: { $cond: [{ $in: ['$type', TYPES_VENTE] }, { $multiply: ['$quantite', -1] }, 0] } },
      reparation: { $sum: { $cond: [{ $in: ['$type', TYPES_REPARATION] }, { $multiply: ['$quantite', -1] }, 0] } },
    } },
  ]);
  return new Map(lignes.map((l) => [String(l._id), { vendu: l.vendu, reparation: l.reparation }]));
};

module.exports = { quantitesVendues };
