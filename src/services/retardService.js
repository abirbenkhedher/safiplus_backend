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

// ============================================================
// ✅ RAPPEL DES RETARDS : qui le reçoit, et à quel rythme (réglé par boutique)
//   tous = true  → tous les commerciaux et réparateurs
//   tous = false → uniquement les employés choisis (n'importe quel rôle)
// ============================================================
const ROLES_PAR_DEFAUT = ['COMMERCIAL', 'REPARATEUR'];
const RAPPEL_DEFAUT = { actif: true, intervalleMinutes: 5, tous: true, utilisateurs: [] };

const configRappel = (params) => ({ ...RAPPEL_DEFAUT, ...(params?.rappelRetard || {}) });

/** L'utilisateur reçoit-il le rappel avec cette configuration ? */
const estConcerne = (user, cfg) => {
  if (!user || !cfg.actif) return false;
  if (cfg.tous) return ROLES_PAR_DEFAUT.includes(user.role);
  return (cfg.utilisateurs || []).some((u) => String(u?._id || u) === String(user._id));
};

/**
 * Rappel pour un utilisateur sur un ensemble de boutiques :
 * concerné si au moins une boutique le désigne ; délai = le plus court de ces boutiques.
 */
const rappelPour = async (user, boutiques) => {
  const { getParametres } = require('./atelierService');
  let concerne = false;
  let intervalle = null;
  const boutiquesConcernees = [];
  for (const b of boutiques || []) {
    // eslint-disable-next-line no-await-in-loop
    const cfg = configRappel(await getParametres(b));
    if (estConcerne(user, cfg)) {
      concerne = true;
      boutiquesConcernees.push(b);
      intervalle = intervalle === null ? cfg.intervalleMinutes : Math.min(intervalle, cfg.intervalleMinutes);
    }
  }
  return { concerne, intervalleMinutes: Math.max(5, intervalle ?? RAPPEL_DEFAUT.intervalleMinutes), boutiques: boutiquesConcernees };
};

// ============================================================
// ✅ Retard « justifié » : une observation d'au moins 10 caractères écrite APRÈS le passage
//    en retard (réception + N heures). Ces réparations ne déclenchent plus la popup ni les
//    notifications ; une nouvelle réparation en retard relance le rappel jusqu'à son observation.
// ============================================================
const OBSERVATION_MIN = 10;
const sansObservationApresRetard = (heures = RETARD_HEURES_DEFAUT) => ({
  $expr: {
    $not: [{
      $anyElementTrue: [{
        $map: {
          input: { $ifNull: ['$observations', []] },
          as: 'o',
          in: {
            $and: [
              { $gte: [{ $strLenCP: { $trim: { input: { $ifNull: ['$$o.text', ''] } } } }, OBSERVATION_MIN] },
              { $gte: ['$$o.date', { $add: [{ $ifNull: ['$dateReception', '$createdAt'] }, heures * 3600 * 1000] }] },
            ],
          },
        },
      }],
    }],
  },
});

module.exports = {
  RETARD_HEURES_DEFAUT, heuresRetard, critereRetard, sansObservationApresRetard,
  ROLES_PAR_DEFAUT, configRappel, estConcerne, rappelPour,
};
