const mongoose = require('mongoose');
const MouvementStock = require('../models/MouvementStock');
const Stock = require('../models/Stock');
const { rangeFromQuery, AppError } = require('../utils/appError');
const { getTenant, runWithTenant } = require('../config/tenantContext');

// ============================================================
// ✅ Cahier V1.9 §1 — « Quantité vendue » dans la liste des articles
//   Source : mouvements de stock (date du mouvement) :
//   - ventes validées (ticket, BL, facture directe ; comptant ou crédit) + vente occasion
//   - retours déduits (avoir / bon de retour, annulation d'un BL) ; retour client
//     défectueux (hors stock vendable, mouvement à 0) : quantité lue sur la déclaration
//   - EXCLUS : consommations atelier, transferts, inventaires, devis / commandes (aucun mouvement)
//   - un BL ou un ticket transformé en facture : une seule sortie de stock → compté une fois
//   Portée (?vendusBoutique) : '' = la boutique de chaque article ; 'toutes' = toutes les
//   boutiques / dépôts autorisés ; <id> = une boutique autorisée. Même article = même référence.
// ============================================================
const TYPES_VENTE = ['SORTIE_VENTE', 'RETOUR_VENTE', 'VENTE_OCCASION', 'RETOUR_OCCASION'];

/** stockId → quantité vendue nette, pour des ids de stock (contexte tenant courant). */
const parStock = async (ids, from, to) => {
  if (!ids.length) return new Map();
  const periode = { createdAt: { $gte: from, $lte: to } };
  const [ventes, defectueux] = await Promise.all([
    MouvementStock.aggregate([
      { $match: { stock: { $in: ids }, type: { $in: TYPES_VENTE }, ...periode } },
      { $group: { _id: '$stock', q: { $sum: { $multiply: ['$quantite', -1] } } } },
    ]),
    // Retour client défectueux : le mouvement (quantité 0) pointe le document ; la quantité est sur la déclaration
    MouvementStock.aggregate([
      { $match: { stock: { $in: ids }, type: 'RETOUR_DEFECTUEUX', sourceType: 'DocumentVente', ...periode } },
      { $lookup: {
        from: require('../models/ArticleDefectueux').collection.name,
        let: { doc: '$sourceId', st: '$stock' },
        pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$document', '$$doc'] }, { $eq: ['$stock', '$$st'] }] } } }, { $project: { quantite: 1 } }],
        as: 'd',
      } },
      { $group: { _id: '$stock', q: { $sum: { $sum: '$d.quantite' } } } },
    ]),
  ]);
  const m = new Map(ventes.map((l) => [String(l._id), l.q]));
  defectueux.forEach((l) => m.set(String(l._id), (m.get(String(l._id)) || 0) - l.q));
  return m;
};

/** Boutiques visées par ?vendusBoutique (null = la boutique de chaque article). */
const boutiquesVisees = (valeur) => {
  const v = String(valeur || '').trim();
  if (!v) return null;
  const allowed = (getTenant()?.allowed || []).map(String);
  if (v === 'toutes') return allowed;
  if (!allowed.includes(v)) throw new AppError("Vous n'avez pas accès à cette boutique", 403);
  return [v];
};

/**
 * Map stockId → { vendu } pour les articles de la liste, période ?vendusDu&vendusAu (AAAA-MM-JJ),
 * portée ?vendusBoutique. Articles sans vente : absents (l'appelant affiche 0).
 */
const quantitesVendues = async (stocks, query) => {
  if (!stocks.length) return new Map();
  const [from, to] = rangeFromQuery({ from: query.vendusDu, to: query.vendusAu });
  const cibles = boutiquesVisees(query.vendusBoutique);
  const res = new Map();

  if (!cibles) {
    const m = await parStock(stocks.map((s) => s._id), from, to);
    m.forEach((q, id) => res.set(id, { vendu: q }));
    return res;
  }

  // Autres boutiques : même référence ; article sans référence = sa propre fiche si sa boutique est visée
  const ctx = getTenant() || {};
  const wide = { ...ctx, boutiques: cibles.map((b) => new mongoose.Types.ObjectId(b)), globalView: false };
  const refs = [...new Set(stocks.map((s) => s.reference).filter(Boolean))];
  return runWithTenant(wide, async () => {
    const fiches = refs.length
      ? await Stock.find({ reference: { $in: refs } }).select('_id reference').lean() : [];
    const seuls = stocks.filter((s) => !s.reference && cibles.includes(String(s.boutique)));
    const m = await parStock([...fiches.map((f) => f._id), ...seuls.map((s) => s._id)], from, to);
    const parRef = new Map();
    fiches.forEach((f) => parRef.set(f.reference, (parRef.get(f.reference) || 0) + (m.get(String(f._id)) || 0)));
    for (const s of stocks) {
      const q = s.reference ? (parRef.get(s.reference) || 0) : (m.get(String(s._id)) || 0);
      if (q) res.set(String(s._id), { vendu: q });
    }
    return res;
  });
};

module.exports = { quantitesVendues, parStock, TYPES_VENTE };
