const Counter = require('../models/Counter');
const TypeArticle = require('../models/TypeArticle');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ RÉFÉRENCE INTERNE DES ARTICLES (cahier « Améliorations Commerce » §2.2)
//   - obligatoire, automatique si vide : préfixe du type d'article + numéro (CHA-0045)
//   - compteur commun à la société : deux boutiques ne créent jamais la même
//     référence pour deux produits différents
//   - unique dans la boutique ; dans une autre boutique, la même référence
//     ne peut désigner que le même produit (transfert)
//   - ne change jamais toute seule (reclassement : l'article garde sa référence)
// ============================================================
const PREFIXE_RE = /^[A-Z0-9]{2,6}$/;

/** « Chargeur » → CHA ; « Câble USB » → CAB ; vide → ART. */
const prefixeDeNom = (nom) => {
  const s = String(nom || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length >= 2 ? s.slice(0, 3) : 'ART';
};

/** Référence saisie : majuscules, espaces → tirets. */
const normaliser = (v) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, '-');

const validerPrefixe = (p) => {
  const x = normaliser(p);
  if (!PREFIXE_RE.test(x)) throw new AppError('Préfixe de référence : 2 à 6 lettres ou chiffres (ex. : CHA)');
  return x;
};

/** Préfixe du type d'article (créé à partir de son nom la première fois). */
const prefixeDuType = async (typeArticleId) => {
  const t = await TypeArticle.findById(typeArticleId).select('nom prefixeReference').lean();
  if (!t) return 'ART';
  if (t.prefixeReference) return t.prefixeReference;
  const p = prefixeDeNom(t.nom);
  await TypeArticle.updateOne({ _id: t._id, prefixeReference: { $in: [null, ''] } }, { $set: { prefixeReference: p } });
  return p;
};

const echapper = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Référence « numérotée » : nombre seul (1122) ou PREFIXE-numéro (CAB-0050) ; groupe 2 = le numéro
const RE_REF = /^(?:([A-Z0-9]+)-)?(\d+)$/;

/**
 * ✅ Format de la prochaine référence : celui de la PLUS GRANDE référence existante de la
 *    société (tous types d'article, toutes boutiques) → 1122 donne 1123, CAB-0050 donne CAB-0051.
 *    Aucune référence encore : préfixe du type d'article (CHA-0001).
 */
const formatDeLaSociete = async (Stock, { organisation, typeArticle }) => {
  const refs = await Stock.collection.distinct('reference', { organisation, reference: { $regex: RE_REF } });
  let best = null;
  for (const r of refs) {
    const m = RE_REF.exec(r);
    const n = Number(m[2]);
    if (!best || n > best.n) best = { n, prefixe: m[1] || null, chiffres: m[2] };
  }
  if (!best) {
    const prefixe = await prefixeDuType(typeArticle);
    return { cle: `reference:${organisation}:${prefixe}`, prefixe, largeur: 4, max: 0 };
  }
  // Largeur : celle de la plus grande (zéros devant gardés : 0045 → 0046 ; 1122 → 1123)
  return { cle: `reference:${organisation}:DERNIERE`, prefixe: best.prefixe, largeur: best.chiffres.length, max: best.n };
};
const ecrire = (fmt, n) => (fmt.prefixe ? `${fmt.prefixe}-${String(n).padStart(fmt.largeur, '0')}` : String(n).padStart(fmt.largeur, '0'));
const libre = async (Stock, organisation, ref) => !(await Stock.collection.findOne({ organisation, reference: ref }, { projection: { _id: 1 } }));

/**
 * Prochaine référence libre de la société : PLUS GRANDE référence existante (toutes
 * boutiques, même saisie à la main ou importée) + 1. Réserve le numéro (compteur).
 */
const genererReference = async (Stock, { organisation, typeArticle }) => {
  const fmt = await formatDeLaSociete(Stock, { organisation, typeArticle });
  await Counter.updateOne({ _id: fmt.cle }, { $max: { seq: fmt.max } }, { upsert: true });
  for (let i = 0; i < 50; i++) {
    const ref = ecrire(fmt, await Counter.next(fmt.cle));
    // Une référence saisie à la main peut déjà occuper ce numéro : on passe au suivant
    if (await libre(Stock, organisation, ref)) return ref;
  }
  throw new AppError('Impossible de générer une référence libre : réessayez', 409);
};

/** Aperçu (sans réserver) : la référence que recevra le prochain article. */
const apercuReference = async (Stock, { organisation, typeArticle }) => {
  const fmt = await formatDeLaSociete(Stock, { organisation, typeArticle });
  const c = await Counter.findById(fmt.cle).lean();
  let n = Math.max(c?.seq || 0, fmt.max);
  let ref;
  do { n += 1; ref = ecrire(fmt, n); } while (!(await libre(Stock, organisation, ref)));
  return { reference: ref, prefixe: fmt.prefixe };
};

const memeProduit = (a, b) => String(a.categorie || '') === String(b.categorie || '')
  && String(a.objet || '') === String(b.objet || '')
  && String(a.typeArticle || '') === String(b.typeArticle || '')
  && String(a.marque || '') === String(b.marque || '')
  && String(a.modele || '') === String(b.modele || '')
  && String(a.qualite || '') === String(b.qualite || '')
  && String(a.designation || '').toLowerCase() === String(b.designation || '').toLowerCase();

/**
 * Contrôle d'une référence : unique dans la boutique ; dans une autre boutique de la
 * société, elle doit désigner le même produit.
 */
const verifierReference = async (Stock, stock) => {
  const reference = stock.reference;
  if (!reference) return;
  const autres = await Stock.collection.find(
    { organisation: stock.organisation, reference, _id: { $ne: stock._id } },
    { projection: { boutique: 1, designation: 1, categorie: 1, objet: 1, typeArticle: 1, marque: 1, modele: 1, qualite: 1 } }
  ).limit(20).toArray();
  for (const a of autres) {
    if (String(a.boutique) === String(stock.boutique)) {
      throw new AppError(`La référence « ${reference} » est déjà utilisée par un autre article${a.designation ? ` (« ${a.designation} »)` : ''}.`, 400, 'REFERENCE_DEJA_UTILISEE');
    }
    if (!memeProduit(a, stock)) {
      throw new AppError(`La référence « ${reference} » désigne déjà un autre produit${a.designation ? ` (« ${a.designation} »)` : ''} dans une autre boutique de la société.`, 400, 'REFERENCE_DEJA_UTILISEE');
    }
  }
};

/**
 * ✅ Un scan ne doit jamais tomber sur deux articles : dans la boutique, le code-barres
 * d'un article ne peut pas être la référence d'un autre, et inversement.
 */
const verifierCodeReference = async (Stock, stock, { code, reference }) => {
  const base = { organisation: stock.organisation, boutique: stock.boutique, _id: { $ne: stock._id } };
  const nom = (a) => (a.designation ? ` « ${a.designation} »` : '');
  if (code) {
    const a = await Stock.collection.findOne({ ...base, reference: code }, { projection: { designation: 1 } });
    if (a) throw new AppError(`Le code-barres « ${code} » est déjà la référence d'un autre article${nom(a)}.`, 400, 'CODE_REFERENCE_CONFLIT');
  }
  if (reference) {
    const a = await Stock.collection.findOne({ ...base, code: reference }, { projection: { designation: 1 } });
    if (a) throw new AppError(`La référence « ${reference} » est déjà le code-barres d'un autre article${nom(a)}.`, 400, 'CODE_REFERENCE_CONFLIT');
  }
};

module.exports = {
  prefixeDeNom, normaliser, validerPrefixe, prefixeDuType, genererReference, apercuReference, verifierReference, verifierCodeReference, PREFIXE_RE,
};
