// ============================================================
// ✅ Recherche texte sûre : le texte saisi est cherché tel quel
//    (pas d'expression régulière piégée qui bloquerait la base).
// ============================================================

/** Échappe les caractères spéciaux d'une expression régulière. */
const escapeRegex = (v) => String(v ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Texte de recherche nettoyé (une seule valeur, 100 caractères max). */
const texteRecherche = (v) => String(Array.isArray(v) ? v[0] ?? '' : v ?? '').trim().slice(0, 100);

/** Filtre « contient », insensible à la casse. */
const contient = (v) => ({ $regex: escapeRegex(texteRecherche(v)), $options: 'i' });

/** Filtre « égal », insensible à la casse. */
const egalSansCasse = (v) => ({ $regex: `^${escapeRegex(String(v ?? '').trim())}$`, $options: 'i' });

module.exports = { escapeRegex, texteRecherche, contient, egalSansCasse };
