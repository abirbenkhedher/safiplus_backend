// ============================================================
// ✅ État de l'abonnement d'une organisation
//
//   illimite      : pas de date de fin
//   actif         : plus de 7 jours restants
//   bientot       : fin dans 7 jours ou moins (bandeau d'avertissement)
//   essai_termine : ESSAI GRATUIT terminé → tout est bloqué (écran « Passer à un abonnement »)
//   grace         : abonnement payant dépassé depuis ABONNEMENT_GRACE_JOURS jours ou moins (0 par défaut)
//   suspendu      : abonnement payant terminé : LECTURE SEULE (consultation et exports, aucune écriture)
//
// La date de fin est le dernier jour inclus (fin de journée).
// ============================================================
const JOUR = 24 * 3600 * 1000;
const ALERTE_JOURS = 7;
// Délai de grâce des abonnements payants (jamais pour l'essai). 0 = lecture seule dès le lendemain de la fin.
const graceJours = () => Math.max(0, Number(process.env.ABONNEMENT_GRACE_JOURS ?? 0) || 0);
const GRACE_JOURS = graceJours();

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
  if (reste >= 0) return { ...base, statut: joursRestants <= ALERTE_JOURS ? 'bientot' : 'actif', joursRestants };
  // ✅ Essai gratuit terminé : aucun accès (ni consultation) tant qu'un abonnement n'est pas pris
  if (offre === 'essai') return { ...base, statut: 'essai_termine', joursRestants };
  const grace = graceJours();
  const finGrace = new Date(fin + grace * JOUR);
  if (grace > 0 && now <= finGrace) return { ...base, statut: 'grace', joursRestants, finGrace };
  return { ...base, statut: 'suspendu', joursRestants, finGrace };
};

module.exports = { etatAbonnement, finDeJournee, OFFRES, ALERTE_JOURS, GRACE_JOURS };
