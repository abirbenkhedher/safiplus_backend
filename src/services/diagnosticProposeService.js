const mongoose = require('mongoose');
const Reparation = require('../models/Reparation');
const Stock = require('../models/Stock');
const Modele = require('../models/Modele');
const Marque = require('../models/Marque');
const Objet = require('../models/Objet');
const { getTenant, runWithTenant } = require('../config/tenantContext');
const { isStatutNonRepare } = require('../utils/statutReparation');

// ============================================================
// ✅ DIAGNOSTIC ET PRIX PROPOSÉS À LA RÉCEPTION
// ------------------------------------------------------------
// Aucune IA externe : statistiques sur l'historique des réparations
// terminées de la boutique (puis de toutes les boutiques de l'utilisateur
// si la boutique n'a pas assez de cas). Gratuit, illimité, rien ne sort.
//
// Cas semblables, du plus précis au plus large :
//   1. même modèle + mêmes pannes
//   2. même marque + même objet + mêmes pannes
//   3. même objet + mêmes pannes (toutes marques)
// On garde le niveau le plus précis qui a au moins MIN_CAS cas.
// ============================================================
const MIN_CAS = 3;
const MAX_DOSSIERS = 3000;
const MOIS_HISTORIQUE = 24;
const MAX_PIECES = 3;

const OID = (x) => new mongoose.Types.ObjectId(String(x));
const idDe = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '');
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const arrondi = (n, pas = 1) => Math.round(n / pas) * pas;

/** Quantile (0..1) d'une liste triée. */
const quantile = (tri, q) => {
  if (!tri.length) return null;
  const pos = (tri.length - 1) * q;
  const bas = Math.floor(pos);
  const haut = Math.ceil(pos);
  return tri[bas] + (tri[haut] - tri[bas]) * (pos - bas);
};

/** Prix total d'un dossier : prix de base + imprévus acceptés. */
const prixTotal = (r) => (Number(r.prix) || 0)
  + (r.diagnosticImprevus?.imprevus || []).filter((i) => i.accepte === true)
    .reduce((s, i) => s + (Number(i.prixSupplementaire) || 0), 0);

/** Prix arrondi « lisible » : 5 DT au-dessus de 50 DT, 1 DT en dessous. */
const prixLisible = (v) => (v == null ? null : v >= 50 ? arrondi(v, 5) : arrondi(v, 1));

/** Même ensemble de pannes (ordre et casse ignorés). */
const clePannes = (liste) => [...new Set((liste || []).map(norm).filter(Boolean))].sort().join('|');

const chargerDossiers = async ({ objet, exclure }) => {
  const depuis = new Date();
  depuis.setMonth(depuis.getMonth() - MOIS_HISTORIQUE);
  const query = {
    isDeleted: { $ne: true },
    isSAV: { $ne: true },
    transfereeVers: null,
    objet: OID(objet),
    dateFinReelle: { $ne: null },
    dateReception: { $gte: depuis },
  };
  if (exclure && mongoose.isValidObjectId(exclure)) query._id = { $ne: OID(exclure) };
  return Reparation.find(query)
    .select('boutique marque modele panneType prix diagnosticImprevus.imprevus isReparable status dateReception dateFinReelle piecesStock.stock piecesStock.statut piecesStock.quantite piecesStock.snapshot')
    .populate('status', 'label')
    .sort({ dateReception: -1 })
    .limit(MAX_DOSSIERS)
    .lean();
};

/** Choisit le niveau le plus précis qui a assez de cas. */
const choisirNiveau = (dossiers, { marque, modele }) => {
  const niveaux = [];
  if (modele) niveaux.push({ niveau: 'modele', cas: dossiers.filter((d) => idDe(d.modele) === String(modele)) });
  if (marque) niveaux.push({ niveau: 'marque', cas: dossiers.filter((d) => idDe(d.marque) === String(marque)) });
  niveaux.push({ niveau: 'objet', cas: dossiers });
  return niveaux.find((n) => n.cas.length >= MIN_CAS) || niveaux.find((n) => n.cas.length > 0) || null;
};

/** Pièces habituelles : type d'article (+ qualité) consommé, en % des dossiers réparés. */
const piecesHabituelles = (repares) => {
  const groupes = new Map();
  for (const d of repares) {
    const vues = new Set();
    for (const p of d.piecesStock || []) {
      if (p.statut !== 'consomme') continue;
      const type = String(p.snapshot?.typeArticle || '').trim();
      if (!type) continue;
      const qualite = String(p.snapshot?.qualite || '').trim();
      const cle = `${norm(type)}|${norm(qualite)}`;
      if (!groupes.has(cle)) groupes.set(cle, { typeArticle: type, qualite, nb: 0, stocks: new Set() });
      const g = groupes.get(cle);
      if (p.stock) g.stocks.add(String(p.stock));
      if (!vues.has(cle)) { g.nb += 1; vues.add(cle); }
    }
  }
  return [...groupes.values()]
    .sort((a, b) => b.nb - a.nb)
    .slice(0, MAX_PIECES)
    .map((g) => ({ ...g, pourcentage: Math.round((g.nb / repares.length) * 100) }));
};

/** Quantité disponible maintenant, dans la boutique courante, pour ce type de pièce. */
const stockDisponible = async (pieces, { marque, modele }, ctxCourant, ctxLarge) => {
  if (!pieces.length || (!modele && !marque)) return;
  const ids = [...new Set(pieces.flatMap((p) => [...p.stocks]))].filter(mongoose.isValidObjectId).map(OID);
  const fiches = ids.length
    // (await DANS le contexte : une requête renvoyée sans être attendue s'exécuterait hors du contexte élargi)
    ? await runWithTenant(ctxLarge, async () => await Stock.find({ _id: { $in: ids } }).select('typeArticle qualite').lean())
    : [];
  const parId = new Map(fiches.map((f) => [String(f._id), f]));
  await runWithTenant(ctxCourant, async () => {
    for (const p of pieces) {
      const types = [...new Set([...p.stocks].map((s) => idDe(parId.get(s)?.typeArticle)).filter(Boolean))];
      if (!types.length) { p.enStock = null; continue; }
      const qualites = [...new Set([...p.stocks].map((s) => idDe(parId.get(s)?.qualite)).filter(Boolean))];
      const q = {
        typeArticle: { $in: types.map(OID) },
        quantite: { $gt: 0 },
        isActive: { $ne: false },
        usage: { $ne: 'occasion' },
        ...(modele ? { modele: OID(modele) } : { marque: OID(marque) }),
      };
      if (p.qualite && qualites.length) q.qualite = { $in: qualites.map(OID) };
      const lignes = await Stock.find(q).select('quantite').lean();
      p.enStock = lignes.reduce((s, l) => s + (Number(l.quantite) || 0), 0);
    }
  });
};

const nomDe = async (Model, id) => (id && mongoose.isValidObjectId(id) ? (await Model.findById(id).select('nom').lean())?.nom || '' : '');

/** Calcule la proposition à partir d'une liste de dossiers. */
const analyser = (dossiers, { marque, modele, pannes }) => {
  const cle = clePannes(pannes);
  // Mêmes pannes exactement (un dossier « écran + batterie » ne fausse pas le prix d'un écran seul) ;
  // aucun cas exact → dossiers qui contiennent toutes les pannes demandées
  let semblables = dossiers.filter((d) => clePannes(d.panneType) === cle);
  let pannesExactes = true;
  if (!semblables.length) {
    const voulues = cle.split('|');
    const larges = dossiers.filter((d) => {
      const s = new Set((d.panneType || []).map(norm));
      return voulues.every((p) => s.has(p));
    });
    if (larges.length > semblables.length) { semblables = larges; pannesExactes = false; }
  }
  const choix = choisirNiveau(semblables, { marque, modele });
  if (!choix) return null;

  const cas = choix.cas;
  const nonRepares = cas.filter((d) => d.isReparable === false || isStatutNonRepare(d.status?.label));
  const repares = cas.filter((d) => !nonRepares.includes(d));
  const prix = repares.map(prixTotal).filter((p) => p > 0).sort((a, b) => a - b);
  const jours = repares
    .map((d) => (new Date(d.dateFinReelle) - new Date(d.dateReception)) / 86400000)
    .filter((j) => Number.isFinite(j) && j >= 0)
    .sort((a, b) => a - b);
  const delai = quantile(jours, 0.5);

  return {
    niveau: choix.niveau,
    pannesExactes,
    nbCas: cas.length,
    nbRepares: repares.length,
    tauxReussite: cas.length ? Math.round((repares.length / cas.length) * 100) : null,
    prix: prix.length ? {
      habituel: prixLisible(quantile(prix, 0.5)),
      min: prixLisible(quantile(prix, 0.25)),
      max: prixLisible(quantile(prix, 0.75)),
      nb: prix.length,
    } : null,
    delaiJours: delai == null ? null : Math.max(0, Math.round(delai * 10) / 10),
    pieces: repares.length ? piecesHabituelles(repares) : [],
  };
};

/**
 * Proposition pour un nouvel appareil.
 * @param {{objet, marque?, modele?, pannes: string[], exclure?}} params
 * @returns {Promise<object|null>} null = aucun cas semblable
 */
const proposer = async ({ objet, marque, modele, pannes, exclure }) => {
  if (!objet || !mongoose.isValidObjectId(objet)) return null;
  const listePannes = (Array.isArray(pannes) ? pannes : String(pannes || '').split('|')).map((p) => String(p).trim()).filter(Boolean);
  if (!listePannes.length) return null;
  const crit = {
    marque: marque && mongoose.isValidObjectId(marque) ? String(marque) : null,
    modele: modele && mongoose.isValidObjectId(modele) ? String(modele) : null,
    pannes: listePannes,
  };

  const ctx = getTenant() || {};
  const autorisees = (ctx.allowed || ctx.boutiques || []).map(OID);
  const ctxLarge = { ...ctx, boutiques: autorisees, globalView: false };

  // 1. Boutique courante (ou vue globale) ; 2. toutes les boutiques de l'utilisateur
  let portee = 'boutique';
  let resultat = analyser(await chargerDossiers({ objet, exclure }), crit);
  const plusPrecis = (r) => (r ? { modele: 3, marque: 2, objet: 1 }[r.niveau] * 1000 + r.nbCas : 0);
  if ((!resultat || resultat.nbCas < MIN_CAS || (crit.modele && resultat.niveau !== 'modele')) && autorisees.length > 1) {
    const large = analyser(await runWithTenant(ctxLarge, async () => await chargerDossiers({ objet, exclure })), crit);
    const assezLarge = large && large.nbCas >= MIN_CAS;
    if (large && (plusPrecis(large) > plusPrecis(resultat)) && (assezLarge || !resultat)) {
      resultat = large;
      portee = 'organisation';
    }
  }
  if (!resultat) return null;

  await stockDisponible(resultat.pieces, crit, ctx, ctxLarge);
  const libelle = resultat.niveau === 'modele'
    ? [await nomDe(Marque, crit.marque), await nomDe(Modele, crit.modele)].filter(Boolean).join(' ')
    : resultat.niveau === 'marque'
      ? [await nomDe(Objet, objet), await nomDe(Marque, crit.marque)].filter(Boolean).join(' ')
      : await nomDe(Objet, objet);

  return {
    ...resultat,
    portee,
    libelle,
    fiable: resultat.nbCas >= MIN_CAS,
    pieces: resultat.pieces.map(({ typeArticle, qualite, pourcentage, enStock }) => ({
      typeArticle, qualite, pourcentage, enStock: enStock === undefined ? null : enStock,
    })),
  };
};

module.exports = { proposer, analyser, MIN_CAS };
