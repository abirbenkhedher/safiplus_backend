const Reparation = require('../models/Reparation');
const VenteOccasion = require('../models/VenteOccasion');

// ✅ Statistiques de réparation de plusieurs clients en UNE requête (au lieu d'une
//    requête par client : 10 000 clients = 10 000 requêtes auparavant).
// Retourne Map(idClient → { totalReparations, totalPaye, totalRestant, lastReparation }).
const statsParClient = async (ids) => {
  const map = new Map();
  if (!ids || ids.length === 0) return map;
  const rows = await Reparation.aggregate([
    { $match: { client: { $in: ids }, isDeleted: false } },
    {
      $group: {
        _id: '$client',
        totalReparations: { $sum: 1 },
        totalPaye: { $sum: { $ifNull: ['$acompte', 0] } },
        totalRestant: { $sum: { $subtract: [{ $ifNull: ['$prix', 0] }, { $ifNull: ['$acompte', 0] }] } },
        lastReparation: { $max: '$createdAt' },
      },
    },
  ]);
  rows.forEach((r) => map.set(String(r._id), r));
  return map;
};

// ✅ Ventes occasion par client : payé (paiements, remboursements en négatif) et reste
//    (prix − payé, 0 si annulée). ids absent = tous les clients (filtres de la liste).
// Retourne Map(idClient → { nbOccasion, occasionPaye, occasionRestant }).
const occasionParClient = async (ids = null) => {
  const map = new Map();
  if (ids && ids.length === 0) return map;
  const rows = await VenteOccasion.aggregate([
    { $match: { isDeleted: { $ne: true }, client: ids ? { $in: ids } : { $ne: null } } },
    { $project: { client: 1, statut: 1, prix: { $ifNull: ['$prix', 0] }, paye: { $sum: { $ifNull: ['$paiements.montant', []] } } } },
    {
      $group: {
        _id: '$client',
        nbOccasion: { $sum: 1 },
        occasionPaye: { $sum: '$paye' },
        occasionRestant: {
          $sum: { $cond: [{ $eq: ['$statut', 'annule'] }, 0, { $max: [0, { $subtract: ['$prix', '$paye'] }] }] },
        },
      },
    },
  ]);
  const r3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
  rows.forEach((r) => map.set(String(r._id), {
    nbOccasion: r.nbOccasion, occasionPaye: r3(r.occasionPaye), occasionRestant: r3(r.occasionRestant),
  }));
  return map;
};

const VIDE = { totalReparations: 0, totalPaye: 0, totalRestant: 0, lastReparation: null };
const VIDE_OCC = { nbOccasion: 0, occasionPaye: 0, occasionRestant: 0 };

/**
 * Ajoute les statistiques à une liste de clients (objets simples ou documents).
 * totalPaye / totalRestant = réparations + ventes occasion (ce que le client a payé / doit
 * encore à l'atelier) ; le détail occasion est aussi renvoyé à part.
 */
const avecStats = async (clients) => {
  const plain = clients.map((c) => (typeof c.toObject === 'function' ? c.toObject() : c));
  const ids = plain.map((c) => c._id).filter(Boolean);
  const [map, occ] = await Promise.all([statsParClient(ids), occasionParClient(ids)]);
  return plain.map((c) => {
    const s = map.get(String(c._id)) || VIDE;
    const o = occ.get(String(c._id)) || VIDE_OCC;
    return {
      ...c,
      totalReparations: s.totalReparations,
      totalPaye: (s.totalPaye || 0) + o.occasionPaye,
      totalRestant: (s.totalRestant || 0) + o.occasionRestant,
      totalOccasion: o.nbOccasion,
      occasionPaye: o.occasionPaye,
      occasionRestant: o.occasionRestant,
      lastReparation: s.lastReparation || null,
    };
  });
};

module.exports = { statsParClient, occasionParClient, avecStats };
