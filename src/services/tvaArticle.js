const mongoose = require('mongoose');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ §2.8 TVA AUTOMATIQUE PAR CATÉGORIE ET PAR ARTICLE
//   Priorité : taux explicite de l'article (y compris 0 %) → taux de la catégorie → 0 %.
//   « Catégorie » = niveau du catalogue (§2.3, hérité vers le bas : une sous-catégorie
//   sans taux prend celui du niveau au-dessus) ; à défaut (catalogue non utilisé ou
//   article non classé), le type d'article. Aucun taux : 0 % par défaut, « non renseigné ».
//   Stock.tvaSource : 'categorie' (suit sa catégorie) | 'article' (taux mis à la main,
//   exception conservée) | 'exonere' (0 %, exonération) | null (anciens articles = 'article').
//   Stock.tauxTVA garde toujours le taux effectif ; les lignes validées gardent leur taux.
// ============================================================
const SOURCES = ['categorie', 'article', 'exonere'];
const oid = (x) => (x ? new mongoose.Types.ObjectId(String(x)) : null);

/**
 * Contexte de résolution d'une société : catalogue actif, nœuds (taux, ancêtres), types (taux).
 * overrides : { noeud: { id, taux } } ou { type: { id, taux } } pour simuler un changement.
 */
const chargerContexte = async (organisation, overrides = {}) => {
  const org = oid(organisation);
  // Modèles chargés même hors serveur (scripts, migrations)
  require('../models/Organisation'); require('../models/NoeudCatalogue'); require('../models/TypeArticle');
  const [o, noeuds, types] = await Promise.all([
    mongoose.model('Organisation').collection.findOne({ _id: org }, { projection: { catalogue: 1 } }),
    mongoose.model('NoeudCatalogue').collection.find({ organisation: org }, { projection: { tauxTVA: 1, ancetres: 1, chemin: 1, nom: 1 } }).toArray(),
    mongoose.model('TypeArticle').collection.find({ organisation: org }, { projection: { tauxTVA: 1, nom: 1 } }).toArray(),
  ]);
  const mapN = new Map(noeuds.map((n) => [String(n._id), { ...n }]));
  const mapT = new Map(types.map((t) => [String(t._id), { ...t }]));
  if (overrides.noeud && mapN.has(String(overrides.noeud.id))) mapN.get(String(overrides.noeud.id)).tauxTVA = overrides.noeud.taux;
  if (overrides.type && mapT.has(String(overrides.type.id))) mapT.get(String(overrides.type.id)).tauxTVA = overrides.type.taux;
  return { catalogueActif: !!o?.catalogue?.actif, noeuds: mapN, types: mapT };
};

const aTaux = (v) => v !== null && v !== undefined;

/** Taux de la catégorie d'un article ({ catalogue, typeArticle }) : { taux, origine, nom } ou null (non renseigné). */
const tauxCategorie = (article, ctx, { catalogue = article.catalogue, typeArticle = article.typeArticle } = {}) => {
  if (ctx.catalogueActif && catalogue) {
    const n = ctx.noeuds.get(String(catalogue));
    if (n) {
      const chaine = [n, ...[...(n.ancetres || [])].reverse().map((a) => ctx.noeuds.get(String(a))).filter(Boolean)];
      const avec = chaine.find((x) => aTaux(x.tauxTVA));
      if (avec) return { taux: Number(avec.tauxTVA), origine: 'catalogue', nom: avec.chemin || avec.nom };
    }
  }
  const t = typeArticle ? ctx.types.get(String(typeArticle)) : null;
  if (t && aTaux(t.tauxTVA)) return { taux: Number(t.tauxTVA), origine: 'type', nom: t.nom };
  return null;
};

/** L'article suit-il sa catégorie ? (anciens articles sans source : taux explicite) */
const suitCategorie = (a) => a.tvaSource === 'categorie';

/** TVA « qualifiée » : explicite, exonérée, ou héritée d'une catégorie qui a un taux. */
const estQualifiee = (a, ctx) => !suitCategorie(a) || !!tauxCategorie(a, ctx);

const validerTaux = (t) => {
  const n = Number(t);
  if (!(n >= 0 && n <= 100)) throw new AppError('Taux de TVA invalide (0 à 100)');
  return n;
};
const lireTauxCategorie = (v) => (v === null || v === undefined || v === '' ? null : validerTaux(v));

/**
 * Articles de la société qui suivent leur catégorie et dont le taux changerait avec ce contexte.
 * filtre : requête brute supplémentaire (ex. { _id: { $in } }) ; nouveau : (article) → { catalogue?, typeArticle? }
 */
const changementsHerites = async (organisation, ctx, { filtre = {}, nouveau = null } = {}) => {
  const arts = await mongoose.model('Stock').collection.find(
    { organisation: oid(organisation), tvaSource: 'categorie', ...filtre },
    { projection: { tauxTVA: 1, catalogue: 1, typeArticle: 1, designation: 1, reference: 1 } }
  ).toArray();
  const out = [];
  for (const a of arts) {
    const r = tauxCategorie(a, ctx, nouveau ? nouveau(a) : {});
    const taux = r ? r.taux : 0;
    if (Number(a.tauxTVA ?? 0) !== taux) out.push({ _id: a._id, designation: a.designation || a.reference || '', ancien: a.tauxTVA ?? 0, nouveau: taux });
  }
  return out;
};

/** Applique les nouveaux taux (écriture brute : seul tauxTVA change ; stock, prix et historique intacts). */
const appliquerChangements = async (changes) => {
  if (!changes.length) return 0;
  const r = await mongoose.model('Stock').collection.bulkWrite(
    changes.map((c) => ({ updateOne: { filter: { _id: c._id }, update: { $set: { tauxTVA: c.nouveau, updatedAt: new Date() } } } }))
  );
  return r.modifiedCount;
};

/** Message de confirmation des mises à jour groupées (409 TVA_CONFIRMATION). */
const erreurConfirmation = (changes) => {
  const e = new AppError(
    `${changes.length} article(s) qui suivent leur catégorie changeront de taux de TVA (ex. ${changes.slice(0, 3).map((c) => `« ${c.designation} » ${c.ancien} % → ${c.nouveau} %`).join(', ')}). Les exceptions mises à la main ne changent pas ; les factures déjà validées non plus. Confirmer ?`,
    409, 'TVA_CONFIRMATION'
  );
  e.details = { nombre: changes.length };
  return e;
};

module.exports = {
  SOURCES, chargerContexte, tauxCategorie, suitCategorie, estQualifiee, validerTaux, lireTauxCategorie,
  changementsHerites, appliquerChangements, erreurConfirmation,
};
