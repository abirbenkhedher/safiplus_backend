const mongoose = require('mongoose');

// ============================================================
// ✅ CATÉGORIES DE LA VENTE OCCASION
// Une catégorie est « occasion » si :
//  - elle appartient à une famille dont le nom contient « occasion » (famille VENTE OCCASION :
//    l'utilisateur y ajoute ses catégories comme pour les autres familles : PlayStation, Autres…),
//  - ou son nom contient « occasion » (anciennes « VENTE GSM OCCASION » rangées sous GSM…).
// ============================================================
const OCCASION_RE = /occasion/i;

const famillesOccasionIds = async () => {
  const Famille = require('../models/Famille');
  return (await Famille.find({ nom: OCCASION_RE }).select('_id').lean()).map((f) => f._id);
};

/** Filtre Mongo des catégories occasion. */
const filtreCategoriesOccasion = async () => ({
  $or: [{ nom: OCCASION_RE }, { famille: { $in: await famillesOccasionIds() } }],
});

/** Catégories occasion (triées), champs choisis. */
const categoriesOccasion = async (select = 'nom famille ordre') => {
  const Categorie = require('../models/Categorie');
  return Categorie.find(await filtreCategoriesOccasion()).sort({ ordre: 1, nom: 1 }).select(select).lean();
};

/** La catégorie (id) est-elle une catégorie occasion ? Renvoie la catégorie ou null. */
const categorieOccasion = async (id) => {
  if (!id || !mongoose.isValidObjectId(id)) return null;
  const Categorie = require('../models/Categorie');
  const c = await Categorie.findById(id).populate('famille', 'nom').select('nom famille').lean();
  if (!c) return null;
  return OCCASION_RE.test(c.nom) || OCCASION_RE.test(c.famille?.nom || '') ? c : null;
};

module.exports = { OCCASION_RE, filtreCategoriesOccasion, categoriesOccasion, categorieOccasion, famillesOccasionIds };
