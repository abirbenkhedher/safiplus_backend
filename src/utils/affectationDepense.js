// ============================================================
// ✅ AFFECTATION D'UNE DÉPENSE (cahier Commerce déc. 2026, Partie II)
// Une dépense n'existe qu'une fois ; son affectation dit quelle activité la supporte :
//   ATELIER  : réparation (statistiques Atelier + Global)
//   COMMERCE : vente d'articles (statistiques Commerce + Global)
//   COMMUNE  : les deux (loyer, électricité…) — répartie ou non selon le réglage de la société
// Les anciennes dépenses (sans champ) sont des dépenses ATELIER : leurs statistiques ne
// changent pas. Les dépenses de la vente occasion (type OCCASION) n'ont pas d'affectation.
// ============================================================
const { AppError } = require('./appError');

const AFFECTATIONS = ['ATELIER', 'COMMERCE', 'COMMUNE'];
const LIBELLES = { ATELIER: 'Atelier', COMMERCE: 'Commerce', COMMUNE: 'Charges communes' };

/** Affectation lue sur une dépense (null pour la vente occasion). */
const affectationDe = (d) => (d?.type === 'OCCASION' ? null : AFFECTATIONS.includes(d?.affectation) ? d.affectation : 'ATELIER');

/** Filtre Mongo des dépenses d'une affectation (ATELIER inclut les anciennes sans champ). */
const filtreAffectation = (a) => {
  if (a === 'ATELIER') return { affectation: { $in: ['ATELIER', null] }, type: { $ne: 'OCCASION' } };
  if (a === 'COMMERCE' || a === 'COMMUNE') return { affectation: a };
  return {};
};

/**
 * Statistiques ATELIER : tout sauf les dépenses du Commerce.
 * (Les charges communes y restent tant que la société n'a pas choisi de les répartir.)
 */
const HORS_COMMERCE = { affectation: { $ne: 'COMMERCE' } };

/** Affectation par défaut d'une nouvelle dépense selon les modules de la société. */
const parDefaut = (modules = {}) => (modules.atelier === false ? 'COMMERCE' : 'ATELIER');

/**
 * Affectation à enregistrer. Règles :
 *  - OCCASION → aucune ; REPARATION → toujours ATELIER ;
 *  - une société avec un seul module (atelier OU commerce) → ce module ;
 *  - sinon la valeur choisie, ou le défaut.
 */
const normaliser = (type, valeur, modules = {}) => {
  if (type === 'OCCASION') return null;
  const v = valeur === undefined || valeur === null || valeur === '' ? null : String(valeur).toUpperCase();
  if (v && !AFFECTATIONS.includes(v)) {
    throw new AppError('Affectation invalide : Atelier, Commerce ou Charges communes');
  }
  if (type === 'REPARATION') {
    if (v && v !== 'ATELIER') throw new AppError('Une dépense « Réparation » est toujours affectée à l\'Atelier');
    return 'ATELIER';
  }
  const atelier = modules.atelier !== false;
  const commerce = modules.commercial !== false;
  if (atelier && !commerce) return 'ATELIER';
  if (commerce && !atelier) return 'COMMERCE';
  return v || parDefaut(modules);
};

module.exports = { AFFECTATIONS, LIBELLES, affectationDe, filtreAffectation, HORS_COMMERCE, parDefaut, normaliser };
