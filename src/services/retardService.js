const Status = require('../models/Status');

// ============================================================
// ✅ Définition UNIQUE d'une réparation « en retard »
//    (cloche, liste « Réparations en retard », popup et notifications push) :
//    statut contenant « cours » et reçue (ou créée, sans date de réception) depuis plus de N heures.
// ============================================================
const RETARD_HEURES_DEFAUT = 48;

const heuresRetard = (v) => Math.min(Math.max(parseInt(v, 10) || RETARD_HEURES_DEFAUT, 1), 24 * 365);

const critereRetard = async (heures = RETARD_HEURES_DEFAUT) => {
  const limite = new Date(Date.now() - heures * 3600 * 1000);
  const statuts = await Status.find({ label: /cours/i }).select('_id').lean();
  if (statuts.length === 0) return null; // aucun statut « en cours » : aucune réparation en retard
  return {
    status: { $in: statuts.map((s) => s._id) },
    $or: [
      { dateReception: { $lte: limite } },
      { dateReception: null, createdAt: { $lte: limite } },
    ],
  };
};

module.exports = { RETARD_HEURES_DEFAUT, heuresRetard, critereRetard };
