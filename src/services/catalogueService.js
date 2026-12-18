const mongoose = require('mongoose');
const NoeudCatalogue = require('../models/NoeudCatalogue');
const Organisation = require('../models/Organisation');
const Stock = require('../models/Stock');
const { getTenant } = require('../config/tenantContext');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ CATALOGUE D'ARTICLES (§2.3) — arbre libre, facultatif, 4 niveaux au plus
// ============================================================
const SEP = NoeudCatalogue.SEPARATEUR;
const oid = (id, label = 'Identifiant') => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(`${label} invalide`);
  return new mongoose.Types.ObjectId(String(id));
};
const orgId = () => {
  const o = getTenant()?.organisation;
  if (!o) throw new AppError('Société inconnue', 400);
  return new mongoose.Types.ObjectId(String(o));
};

// ---------- Paramètres (par société) ----------
// ✅ Décembre 2026 (demande client) : 4 niveaux, mêmes noms pour toutes les sociétés :
//    Collection (famille centralisatrice) › Famille › Catégorie › Sous-catégorie.
//    Un article peut être rangé à N'IMPORTE QUEL niveau.
const NIVEAUX_DEFAUT = ['Collection', 'Famille', 'Catégorie', 'Sous-catégorie'];
const NIVEAUX_UTILISES = NIVEAUX_DEFAUT.length;
const parametres = async () => {
  const org = await Organisation.findById(orgId()).select('catalogue').lean();
  return { actif: !!org?.catalogue?.actif, niveaux: NIVEAUX_DEFAUT };
};

const majParametres = async (body) => {
  const $set = {};
  if (body.actif !== undefined) $set['catalogue.actif'] = body.actif === true || body.actif === 'true';
  // Noms des niveaux : fixes (Catégorie › Sous-catégorie), plus modifiables
  if (!Object.keys($set).length) return parametres();
  await Organisation.updateOne({ _id: orgId() }, { $set });
  return parametres();
};

// ---------- Arbre ----------
/** Tous les nœuds (triés par chemin) + nombre d'articles de la boutique courante par nœud. */
const arbre = async ({ inactifs = true } = {}) => {
  const noeuds = await NoeudCatalogue.find(inactifs ? {} : { isActive: true }).sort({ chemin: 1 }).lean();
  let comptes = new Map();
  try {
    const agg = await Stock.aggregate([{ $match: { catalogue: { $ne: null } } }, { $group: { _id: '$catalogue', n: { $sum: 1 } } }]);
    comptes = new Map(agg.map((x) => [String(x._id), x.n]));
  } catch { /* vue sans boutique : pas de comptage */ }
  // Articles du nœud ET de tout ce qui est en dessous
  const total = new Map();
  for (const n of noeuds) {
    const c = comptes.get(String(n._id)) || 0;
    if (!c) continue;
    for (const id of [...n.ancetres, n._id]) total.set(String(id), (total.get(String(id)) || 0) + c);
  }
  return noeuds.map((n) => ({ ...n, articles: comptes.get(String(n._id)) || 0, articlesTotal: total.get(String(n._id)) || 0 }));
};

/** Nœud + tout ce qui est en dessous (ids). */
const sousArbre = async (id) => {
  const _id = oid(id, 'Nœud du catalogue');
  const desc = await NoeudCatalogue.find({ ancetres: _id }).select('_id').lean();
  return [_id, ...desc.map((d) => d._id)];
};

const chargerParent = async (parent) => {
  if (!parent) return null;
  const p = await NoeudCatalogue.findById(oid(parent, 'Parent')).lean();
  if (!p) throw new AppError('Niveau parent introuvable', 404);
  return p;
};

const creer = async ({ nom, parent }, userId) => {
  const propre = String(nom || '').trim();
  if (!propre) throw new AppError('Le nom est obligatoire');
  const p = await chargerParent(parent);
  const niveau = p ? p.niveau + 1 : 1;
  if (niveau > NIVEAUX_UTILISES) throw new AppError('Quatre niveaux au plus : collection › famille › catégorie › sous-catégorie');
  try {
    return await NoeudCatalogue.create({
      nom: propre, parent: p?._id || null, niveau,
      ancetres: p ? [...p.ancetres, p._id] : [],
      chemin: p ? `${p.chemin}${SEP}${propre}` : propre,
      ordre: Number(Date.now() % 1e9), createdBy: userId,
    });
  } catch (e) {
    if (e.code === 11000) throw new AppError(`« ${propre} » existe déjà à cet endroit du catalogue`, 409);
    throw e;
  }
};

/** Recalcule niveau / ancêtres / chemin des descendants d'un nœud (après renommage ou déplacement). */
const recalculerDescendants = async (racine) => {
  const desc = await NoeudCatalogue.find({ ancetres: racine._id }).sort({ niveau: 1 }).lean();
  const parId = new Map([[String(racine._id), racine]]);
  for (const d of desc) {
    const p = parId.get(String(d.parent));
    if (!p) continue;
    const maj = { ancetres: [...p.ancetres, p._id], niveau: p.niveau + 1, chemin: `${p.chemin}${SEP}${d.nom}` };
    await NoeudCatalogue.updateOne({ _id: d._id }, { $set: maj });
    parId.set(String(d._id), { ...d, ...maj });
  }
};

const modifier = async (id, body) => {
  const n = await NoeudCatalogue.findById(oid(id, 'Nœud du catalogue'));
  if (!n) throw new AppError('Nœud introuvable', 404);
  let restructurer = false;
  if (body.nom !== undefined) {
    const propre = String(body.nom || '').trim();
    if (!propre) throw new AppError('Le nom est obligatoire');
    if (propre !== n.nom) { n.nom = propre; restructurer = true; }
  }
  if (body.parent !== undefined && String(body.parent || '') !== String(n.parent || '')) {
    const p = await chargerParent(body.parent || null);
    if (p && (String(p._id) === String(n._id) || p.ancetres.some((a) => String(a) === String(n._id)))) {
      throw new AppError('Impossible de déplacer un niveau à l\'intérieur de lui-même');
    }
    // Profondeur du sous-arbre déplacé : le plus bas ne doit pas dépasser le niveau 4
    const plusBas = await NoeudCatalogue.findOne({ ancetres: n._id }).sort({ niveau: -1 }).select('niveau').lean();
    const profondeur = (plusBas ? plusBas.niveau : n.niveau) - n.niveau;
    if ((p ? p.niveau + 1 : 1) + profondeur > NIVEAUX_UTILISES) throw new AppError('Déplacement impossible : quatre niveaux au plus (collection › famille › catégorie › sous-catégorie)');
    n.parent = p?._id || null;
    restructurer = true;
  }
  if (body.isActive !== undefined) n.isActive = body.isActive === true || body.isActive === 'true';
  if (body.ordre !== undefined) n.ordre = Number(body.ordre) || 0;
  // ✅ §2.8 Taux de TVA du niveau : les articles qui suivent leur catégorie sont mis à jour
  //    (confirmation s'il y en a) ; exceptions et factures validées inchangées
  let changesTva = [];
  if (body.tauxTVA !== undefined) {
    const tva = require('./tvaArticle');
    const taux = tva.lireTauxCategorie(body.tauxTVA);
    if (String(taux) !== String(n.tauxTVA ?? null)) {
      const sous = [n._id, ...(await NoeudCatalogue.find({ ancetres: n._id }).select('_id').lean()).map((x) => x._id)];
      const ctx = await tva.chargerContexte(orgId(), { noeud: { id: n._id, taux } });
      changesTva = await tva.changementsHerites(orgId(), ctx, { filtre: { catalogue: { $in: sous } } });
      if (changesTva.length && !body.confirmerTva) throw tva.erreurConfirmation(changesTva);
      n.tauxTVA = taux;
    }
  }
  if (restructurer) {
    const p = n.parent ? await NoeudCatalogue.findById(n.parent).lean() : null;
    n.niveau = p ? p.niveau + 1 : 1;
    n.ancetres = p ? [...p.ancetres, p._id] : [];
    n.chemin = p ? `${p.chemin}${SEP}${n.nom}` : n.nom;
  }
  try { await n.save(); } catch (e) {
    if (e.code === 11000) throw new AppError(`« ${n.nom} » existe déjà à cet endroit du catalogue`, 409);
    throw e;
  }
  if (restructurer) await recalculerDescendants(n.toObject());
  if (changesTva.length) n.$locals.articlesTva = await require('./tvaArticle').appliquerChangements(changesTva);
  // Déplacement : l'héritage du taux peut changer pour tout ce qui est en dessous
  if (restructurer) await recalculerTvaSousArbre(n._id);
  return n;
};

/** ✅ §2.8 Recalcule le taux des articles qui suivent leur catégorie dans un sous-arbre (sans confirmation). */
const recalculerTvaSousArbre = async (id) => {
  const tva = require('./tvaArticle');
  const sous = [id, ...(await NoeudCatalogue.find({ ancetres: id }).select('_id').lean()).map((x) => x._id)];
  const ch = await tva.changementsHerites(orgId(), await tva.chargerContexte(orgId()), { filtre: { catalogue: { $in: sous } } });
  return tva.appliquerChangements(ch);
};

/** Suppression : seulement un nœud vide (sans sous-niveau ni article dans aucune boutique). */
const supprimer = async (id) => {
  const _id = oid(id, 'Nœud du catalogue');
  const n = await NoeudCatalogue.findById(_id).lean();
  if (!n) throw new AppError('Nœud introuvable', 404);
  if (await NoeudCatalogue.exists({ parent: _id })) throw new AppError('Ce niveau contient des sous-niveaux : supprimez-les ou déplacez-les d\'abord', 409);
  const nb = await Stock.collection.countDocuments({ organisation: orgId(), catalogue: _id });
  if (nb) throw new AppError(`${nb} article(s) sont classés ici : reclassez-les d'abord, ou archivez ce niveau`, 409);
  await NoeudCatalogue.deleteOne({ _id });
  return n;
};

/**
 * Classe des articles de la boutique (null = « non classés »). Stock, coûts et documents inchangés.
 * toutesBoutiques (administrateur) : aussi les fiches de MÊME RÉFÉRENCE des autres boutiques autorisées.
 * Retourne aussi le détail (ancien → nouveau) pour l'historique de chaque article.
 */
const classer = async ({ ids, noeud, toutesBoutiques = false, confirmerTva = false }) => {
  const liste = (Array.isArray(ids) ? ids : []).filter((x) => mongoose.isValidObjectId(x)).slice(0, 1000);
  if (!liste.length) throw new AppError('Aucun article sélectionné');
  let cible = null;
  if (noeud) {
    const n = await NoeudCatalogue.findById(oid(noeud, 'Nœud du catalogue')).lean();
    if (!n) throw new AppError('Nœud introuvable', 404);
    if (!n.isActive) throw new AppError('Ce niveau est archivé : réactivez-le pour y classer des articles');
    cible = n;
  }
  const nouveau = cible?._id || null;
  // ✅ §2.8 Les articles qui suivent leur catégorie changeront-ils de taux ? (confirmation)
  const tva = require('./tvaArticle');
  const ctxTva = await tva.chargerContexte(orgId());
  const changesTva = await tva.changementsHerites(orgId(), ctxTva, { filtre: { _id: { $in: liste.map((x) => new mongoose.Types.ObjectId(String(x))) } }, nouveau: () => ({ catalogue: nouveau }) });
  if (changesTva.length && !confirmerTva) throw tva.erreurConfirmation(changesTva);
  const detail = [];
  const appliquer = async (filtre) => {
    const avant = await Stock.find(filtre).select('catalogue reference boutique').lean();
    const aChanger = avant.filter((a) => String(a.catalogue || '') !== String(nouveau || ''));
    if (aChanger.length) await Stock.updateMany({ _id: { $in: aChanger.map((a) => a._id) } }, { $set: { catalogue: nouveau } });
    aChanger.forEach((a) => detail.push({ _id: a._id, ancien: a.catalogue || null, boutique: a.boutique }));
    return avant;
  };
  const ici = await appliquer({ _id: { $in: liste } });
  let autres = 0;
  if (toutesBoutiques) {
    const { runWithTenant } = require('../config/tenantContext');
    const ctx = getTenant();
    const refs = [...new Set(ici.map((a) => a.reference).filter(Boolean))];
    const bouts = (ctx.allowed || []).map(String).filter((b) => !(ctx.boutiques || []).map(String).includes(b));
    if (refs.length && bouts.length) {
      const avantAutres = detail.length;
      const wide = { ...ctx, boutiques: bouts.map((b) => new mongoose.Types.ObjectId(b)) };
      await runWithTenant(wide, () => appliquer({ reference: { $in: refs }, boutique: { $in: wide.boutiques } }));
      autres = detail.length - avantAutres;
    }
  }
  // Taux recalculés pour tous les articles reclassés qui suivent leur catégorie (ici et autres boutiques)
  const apres = await tva.changementsHerites(orgId(), ctxTva, { filtre: { _id: { $in: detail.map((d) => d._id) } } });
  const tvaModifies = await tva.appliquerChangements(apres);
  return { modifies: detail.length - autres, autresBoutiques: autres, cible, detail, tvaModifies };
};

/**
 * ✅ Rattacher plusieurs niveaux d'un coup sous un même parent (null = premier niveau) :
 * ex. cocher Silicone Samsung, iPhone, Huawei, Xiaomi → les mettre sous le rayon « SILICONE ».
 * Chaque niveau garde ses sous-niveaux et ses articles. Les refus (profondeur, doublon…) sont
 * listés sans bloquer les autres.
 */
const rattacher = async ({ ids, parent }) => {
  const liste = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((x) => mongoose.isValidObjectId(x)).slice(0, 500);
  if (!liste.length) throw new AppError('Cochez au moins un niveau à rattacher');
  const cible = parent ? await chargerParent(parent) : null;
  if (cible && cible.isActive === false) throw new AppError("Ce niveau est archivé : réactivez-le d'abord");
  let deplaces = 0; let deja = 0;
  const refus = [];
  for (const id of liste) {
    const n = await NoeudCatalogue.findById(id).select('nom chemin parent').lean();
    if (!n) { refus.push({ _id: id, nom: '?', message: 'Introuvable' }); continue; }
    if (String(n.parent || '') === String(cible?._id || '')) { deja += 1; continue; }
    try { await modifier(id, { parent: cible?._id || null }); deplaces += 1; } catch (e) { refus.push({ _id: id, nom: n.chemin, message: e.message }); }
  }
  return { deplaces, deja, refus, cible: cible ? { _id: cible._id, chemin: cible.chemin } : null };
};

module.exports = { parametres, majParametres, arbre, sousArbre, creer, modifier, supprimer, classer, rattacher, NIVEAUX_DEFAUT };
