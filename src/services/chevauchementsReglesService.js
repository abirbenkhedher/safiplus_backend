const RegleCommission = require('../models/RegleCommission');
const Categorie = require('../models/Categorie');
const NoeudCatalogue = require('../models/NoeudCatalogue');
const Stock = require('../models/Stock');

// ============================================================
// ✅ CHEVAUCHEMENT DES RÈGLES DE COMMISSION (cahier « primes et commissions », §10)
// Deux règles se chevauchent si elles peuvent récompenser la MÊME personne pour la MÊME
// opération (activité, boutique, période de validité, bénéficiaires et périmètre communs).
//   - même moteur, non cumulables : en concurrence, la plus précise s'applique → avertissement ;
//   - moteurs différents (règle Atelier classique / règle générale) ou cumul : les deux
//     s'appliqueraient → interdit sauf si l'une des deux est « cumulable » (cumul prévu).
// ============================================================
const sid = (v) => (v ? String(v._id || v) : null);
const ids = (a) => new Set((a || []).filter(Boolean).map(sid));
const inter = (a, b) => [...a].some((x) => b.has(x));

const debut = (r) => new Date(r.validFrom).getTime();
const fin = (r) => (r.validTo ? new Date(r.validTo).getTime() : Infinity);
const periodesCommunes = (a, b) => debut(a) <= fin(b) && debut(b) <= fin(a);

const activitesDe = (r) => new Set(r.activites && r.activites.length ? r.activites : ['ATELIER']);
const beneficiairesDe = (r) => ids([r.reparateur, ...(r.beneficiaires || [])]);

/** Contexte de comparaison (familles des catégories, ancêtres des nœuds, rayon des articles). */
const chargerRefs = async (regles) => {
  const cats = await Categorie.find().select('famille').lean();
  const familleDe = new Map(cats.map((c) => [sid(c._id), sid(c.famille)]));
  const noeudIds = [...new Set(regles.flatMap((r) => (r.noeuds || []).map(sid)))];
  const articleIds = [...new Set(regles.flatMap((r) => (r.articles || []).map(sid)))];
  const [noeuds, stocks] = await Promise.all([
    noeudIds.length ? NoeudCatalogue.find({ _id: { $in: noeudIds } }).select('ancetres').lean() : [],
    articleIds.length ? Stock.find({ _id: { $in: articleIds } }).select('catalogue').lean() : [],
  ]);
  const chaineNoeud = new Map(noeuds.map((n) => [sid(n._id), new Set([sid(n._id), ...(n.ancetres || []).map(sid)])]));
  const catalogueArticle = new Map(stocks.map((s) => [sid(s._id), sid(s.catalogue)]));
  // Chaîne (nœud + ancêtres) du rayon d'un article
  const chaineArticles = new Map();
  const noeudsArticles = [...new Set([...catalogueArticle.values()].filter(Boolean))];
  if (noeudsArticles.length) {
    const ns = await NoeudCatalogue.find({ _id: { $in: noeudsArticles } }).select('ancetres').lean();
    const ch = new Map(ns.map((n) => [sid(n._id), new Set([sid(n._id), ...(n.ancetres || []).map(sid)])]));
    for (const [a, n] of catalogueArticle) chaineArticles.set(a, ch.get(n) || new Set());
  }
  return { familleDe, chaineNoeud, chaineArticles };
};

/** Périmètre Atelier commun ? (règle générale = tout) */
const atelierCommun = (a, b, refs) => {
  const cible = (r) => {
    const fams = ids([r.famille, ...(r.familles || [])]);
    const cats = ids([r.categorie, ...(r.categories || [])]);
    if (r.article) return { type: 'article', v: sid(r.article) };
    if (r.typeArticle) return { type: 'typeArticle', v: sid(r.typeArticle) };
    if (r.panne) return { type: 'panne', v: String(r.panne).trim().toLowerCase() };
    if (fams.size || cats.size) return { type: 'liste', fams, cats };
    return { type: 'generale' };
  };
  const x = cible(a); const y = cible(b);
  if (x.type === 'generale' || y.type === 'generale') return true;
  if (x.type === 'liste' && y.type === 'liste') {
    // famille de l'une ⊇ catégorie de l'autre, ou élément commun
    const famsDe = (c) => new Set([...c.fams, ...[...c.cats].map((k) => refs.familleDe.get(k)).filter(Boolean)]);
    return inter(x.cats, y.cats) || inter(x.fams, famsDe(y)) || inter(y.fams, famsDe(x));
  }
  if (x.type === y.type) return x.v === y.v;
  return true; // article / type / liste / panne de natures différentes : peuvent viser la même opération
};

/** Périmètre Commerce commun ? (aucun rayon ni article = toutes les ventes) */
const commerceCommun = (a, b, refs) => {
  const na = ids(a.noeuds); const nb = ids(b.noeuds);
  const aa = ids(a.articles); const ab = ids(b.articles);
  if ((!na.size && !aa.size) || (!nb.size && !ab.size)) return true;
  if (inter(aa, ab)) return true;
  // nœud ancêtre / descendant de l'autre
  for (const x of na) for (const y of nb) {
    if (x === y || refs.chaineNoeud.get(x)?.has(y) || refs.chaineNoeud.get(y)?.has(x)) return true;
  }
  // article d'une règle rangé sous un rayon de l'autre
  const sous = (articles, noeuds) => [...articles].some((art) => [...noeuds].some((n) => refs.chaineArticles.get(art)?.has(n)));
  return sous(aa, nb) || sous(ab, na);
};

const memeMoteur = (a, b) => RegleCommission.estClassique(a) === RegleCommission.estClassique(b);

/** Analyse d'une paire ; null si aucun chevauchement. */
const comparer = (a, b, refs) => {
  if (sid(a._id) === sid(b._id) || sid(a.remplace) === sid(b._id) || sid(b.remplace) === sid(a._id)) return null;
  if (a.actif === false || b.actif === false || !periodesCommunes(a, b)) return null;
  if (a.boutiqueCible && b.boutiqueCible && sid(a.boutiqueCible) !== sid(b.boutiqueCible)) return null;
  const acts = [...activitesDe(a)].filter((x) => activitesDe(b).has(x));
  if (!acts.length) return null;
  const ba = beneficiairesDe(a); const bb = beneficiairesDe(b);
  if (ba.size && bb.size && !inter(ba, bb)) return null;
  const communs = acts.filter((act) => (act === 'ATELIER' ? atelierCommun(a, b, refs) : commerceCommun(a, b, refs)));
  if (!communs.length) return null;
  const cumul = a.cumulable || b.cumulable;
  let niveau; let message;
  if (cumul) {
    niveau = 'cumul';
    message = 'Cumul prévu : les deux commissions s\'ajoutent.';
  } else if (RegleCommission.estClassique(a) && RegleCommission.estClassique(b)
    && require('./commissionService').niveauRegle(a) !== require('./commissionService').niveauRegle(b)) {
    niveau = 'complement';
    message = 'Les deux s\'appliquent : pièces, interventions et bénéfice mensuel sont calculés séparément.';
  } else if (memeMoteur(a, b)) {
    niveau = 'concurrence';
    message = 'En concurrence : seule la règle la plus précise s\'applique (à précision égale : la priorité, puis la plus récente).';
  } else {
    niveau = 'double';
    message = 'Double commission sur les mêmes opérations : cochez « Cumulable » si c\'est voulu, sinon réduisez le périmètre ou les bénéficiaires.';
  }
  return { regle: sid(b._id), nom: b.nom || '', activites: communs, niveau, message };
};

/** Chevauchements d'une règle (non enregistrée ou existante) avec les règles actives de la société. */
const chevauchementsDe = async (regle) => {
  const autres = await RegleCommission.find({ actif: true }).lean();
  const refs = await chargerRefs([regle, ...autres]);
  return autres.map((b) => comparer(regle, b, refs)).filter(Boolean);
};

/** Toutes les paires qui se chevauchent (liste des règles). */
const tousChevauchements = async () => {
  const regles = await RegleCommission.find({ actif: true }).lean();
  const refs = await chargerRefs(regles);
  const out = [];
  for (let i = 0; i < regles.length; i++) {
    for (let j = i + 1; j < regles.length; j++) {
      const c = comparer(regles[i], regles[j], refs);
      if (c) out.push({ ...c, regleA: sid(regles[i]._id), nomA: regles[i].nom || '', regleB: c.regle, nomB: c.nom });
    }
  }
  return out;
};

module.exports = { chevauchementsDe, tousChevauchements, comparer, chargerRefs };
