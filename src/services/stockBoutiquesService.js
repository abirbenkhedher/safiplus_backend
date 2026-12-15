const mongoose = require('mongoose');
const Stock = require('../models/Stock');
const Boutique = require('../models/Boutique');
const { getTenant, runWithTenant } = require('../config/tenantContext');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ STOCK DES AUTRES BOUTIQUES (consultation seule)
// Un employé (droit « voir_stock_boutiques ») voit, sans quitter sa boutique,
// la quantité et le prix de vente des articles dans TOUTES les boutiques de
// l'organisation. Même article = même référence interne (comme la recopie §2.4).
// Jamais de coût d'achat, de ventes ni de caisse : seulement ces champs.
// Lecture seule : contexte élargi le temps d'une requête find, sans écriture.
// ============================================================
const CHAMPS = 'code reference designation quantite prixIndicatif prixVente unite typeArticle marque modele qualite categorie boutique';
const REF = 'typeArticle marque modele qualite categorie';

/**
 * Boutiques actives de L'ORGANISATION de l'utilisateur seulement (nom, code).
 * ⚠️ Le modèle Boutique n'a pas le filtre automatique par organisation : le filtre est obligatoire ici.
 */
const boutiquesOrganisation = (organisation) => {
  if (!organisation) throw new AppError('Organisation inconnue', 403);
  return Boutique.find({ organisation, isActive: { $ne: false } }).select('nom code').sort({ nom: 1 }).lean();
};

/** Exécute fn avec la lecture élargie aux boutiques de l'organisation (jamais d'une autre). */
const enLecture = async (fn) => {
  const ctx = getTenant() || {};
  const bouts = await boutiquesOrganisation(ctx.organisation);
  const wide = { ...ctx, boutiques: bouts.map((b) => new mongoose.Types.ObjectId(String(b._id))), globalView: false };
  return runWithTenant(wide, () => fn(bouts));
};

const ligne = (a) => ({ quantite: a.quantite, prix: Stock.prixVenteDe(a), unite: a.unite || '' });

/**
 * Recherche (nom, référence, code-barres) dans toutes les boutiques : un résultat par article
 * (même référence), avec la quantité et le prix dans chaque boutique.
 */
const rechercher = async (search) => {
  const terme = String(search || '').trim();
  if (terme.length < 2) throw new AppError('Tapez au moins 2 caractères (nom, référence ou code-barres)');
  return enLecture(async (bouts) => {
    const list = await Stock.find({ isActive: { $ne: false } }).select(CHAMPS).populate(REF, 'nom').lean();
    const { filtrerArticles } = require('../utils/rechercheArticle');
    const tous = list.map((a) => ({ a, designation: Stock.nomDe(a) || a.code || 'Article' }));
    const trouves = filtrerArticles(tous, terme, (x) => ({ code: x.a.code, reference: x.a.reference, texte: `${x.designation} ${x.a.categorie?.nom || ''}` }), (x) => x.designation);
    // Regroupement par référence (même article dans plusieurs boutiques) ; sans référence : la fiche seule
    const groupes = new Map();
    for (const { a, designation } of trouves) {
      const cle = a.reference ? `ref:${String(a.reference).toLowerCase()}` : `id:${a._id}`;
      const g = groupes.get(cle) || { reference: a.reference || '', code: a.code || '', designation, categorie: a.categorie?.nom || '', parBoutique: {} };
      g.parBoutique[String(a.boutique)] = ligne(a);
      if (!g.code && a.code) g.code = a.code;
      groupes.set(cle, g);
    }
    // Les articles connus dans les autres boutiques par la même référence, même si le nom diffère
    const refs = [...groupes.values()].map((g) => g.reference).filter(Boolean);
    if (refs.length) {
      const memes = await Stock.find({ reference: { $in: refs }, isActive: { $ne: false } }).select(CHAMPS).lean();
      memes.forEach((a) => {
        const g = groupes.get(`ref:${String(a.reference).toLowerCase()}`);
        if (g && !g.parBoutique[String(a.boutique)]) g.parBoutique[String(a.boutique)] = ligne(a);
      });
    }
    return { boutiques: bouts, articles: [...groupes.values()].slice(0, 50) };
  });
};

/** Un article de la boutique courante : sa quantité dans les autres boutiques (même référence). */
const parArticle = async (stockId) => {
  if (!mongoose.isValidObjectId(stockId)) throw new AppError('Article invalide');
  const art = await Stock.findById(stockId).select('reference boutique').lean(); // boutique courante (contexte normal)
  if (!art) throw new AppError('Article introuvable', 404);
  if (!art.reference) return { reference: '', autres: [], sansReference: true };
  return enLecture(async (bouts) => {
    const memes = await Stock.find({ reference: art.reference, isActive: { $ne: false }, boutique: { $ne: art.boutique } }).select(CHAMPS).lean();
    const nom = new Map(bouts.map((b) => [String(b._id), b]));
    const autres = memes.map((a) => ({ boutique: nom.get(String(a.boutique)) || { _id: a.boutique, nom: '?' }, ...ligne(a) }))
      .sort((x, y) => (y.quantite || 0) - (x.quantite || 0));
    return { reference: art.reference, autres };
  });
};

module.exports = { rechercher, parArticle, boutiquesOrganisation };
