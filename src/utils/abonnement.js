// ============================================================
// ✅ État de l'abonnement d'une organisation
//
//   illimite : pas de date de fin
//   actif    : plus de 7 jours restants
//   bientot  : fin dans 7 jours ou moins (bandeau d'avertissement)
//   grace    : date de fin dépassée depuis 7 jours ou moins (tout fonctionne, bandeau)
//   suspendu : au-delà : LECTURE SEULE (consultation et exports possibles, aucune écriture)
//
// La date de fin est le dernier jour inclus (fin de journée).
// ============================================================
const JOUR = 24 * 3600 * 1000;
const ALERTE_JOURS = 7;
const GRACE_JOURS = 7;

const OFFRES = {
  essai: 'Essai',
  atelier: 'Atelier',
  atelier_commerce: 'Atelier + Commerce',
  commerce: 'Boutique (sans atelier)',
  sur_mesure: 'Sur mesure',
};

/** Fin de la journée donnée (23:59:59.999, heure locale du serveur). */
const finDeJournee = (d) => {
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return null;
  x.setHours(23, 59, 59, 999);
  return x;
};

const etatAbonnement = (org, now = new Date()) => {
  const a = org?.abonnement || {};
  const offre = a.offre || 'atelier_commerce';
  const base = { offre, offreLibelle: OFFRES[offre] || offre, dateFin: a.dateFin || null };
  if (!a.dateFin) return { ...base, statut: 'illimite', joursRestants: null };
  const fin = new Date(a.dateFin).getTime();
  const reste = fin - now.getTime();
  const joursRestants = Math.ceil(reste / JOUR);
  const finGrace = new Date(fin + GRACE_JOURS * JOUR);
  if (reste >= 0) return { ...base, statut: joursRestants <= ALERTE_JOURS ? 'bientot' : 'actif', joursRestants };
  if (now <= finGrace) return { ...base, statut: 'grace', joursRestants, finGrace };
  return { ...base, statut: 'suspendu', joursRestants, finGrace };
};

module.exports = { etatAbonnement, finDeJournee, OFFRES, ALERTE_JOURS, GRACE_JOURS };
