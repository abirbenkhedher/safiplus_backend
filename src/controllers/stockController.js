const Stock = require('../models/Stock');
const User = require('../models/User');
const MouvementStock = require('../models/MouvementStock');
const Reparation = require('../models/Reparation');
const Categorie = require('../models/Categorie');
const Objet = require('../models/Objet');
const Marque = require('../models/Marque');
const Modele = require('../models/Modele');
const TypeArticle = require('../models/TypeArticle');
const Qualite = require('../models/Qualite');
const logger = require('../config/logger');
const mongoose = require('mongoose');
const LotStock = require('../models/LotStock');
const valorisation = require('../services/valorisationService');
const commissionService = require('../services/commissionService');
const { withTransaction, so } = require('../services/transaction');
const { getParametres, assertPeriodeOuverte, requireBoutiqueId } = require('../services/atelierService');

/** TVA d'un produit figée dès qu'il a eu un mouvement autre que sa création. */
const tvaVerrouillee = async (stockId) => !!(await MouvementStock.exists({ stock: stockId, type: { $ne: 'CREATION' } }));
const { getTenant, runWithTenant } = require('../config/tenantContext');
const { logAction } = require('../services/historyService');
const { AppError } = require('../utils/appError');
const money = require('../utils/money');

// ============================================================
// ✅ HELPER : Parser une valeur CSV en tableau
// ============================================================
function parseMultiValue(val) {
  if (!val) return [];
  const str = String(val).trim();
  if (!str) return [];
  return str
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ============================================================
// ✅ HELPER : Construire la clause Mongo depuis une valeur CSV
// ============================================================
function buildInClause(val) {
  const arr = parseMultiValue(val);
  if (arr.length === 0) return null;
  if (arr.length === 1) return arr[0];
  return { $in: arr };
}

// ============================================================
// ✅ HELPER : Populate standard d'un stock
// ============================================================
function populateStock(query) {
  return query
    .populate('categorie', 'nom')
    .populate('objet', 'nom')
    .populate('typeArticle', 'nom')
    .populate('marque', 'nom')
    .populate('modele', 'nom')
    .populate('qualite', 'nom ordre')
    .populate('catalogue', 'nom chemin niveau'); // ✅ §2.3
}

/**
 * ✅ Qualité saisie sur la fiche : vide = sans qualité ; sinon elle doit exister et
 * appartenir au type d'article de l'article. undefined = non fournie.
 */
const lireQualite = async (v, typeArticle) => {
  if (v === undefined) return undefined;
  if (!v) return null;
  if (!mongoose.isValidObjectId(v)) throw new AppError('Qualité invalide');
  const q = await Qualite.findById(v).select('typeArticle').lean();
  if (!q) throw new AppError('Qualité introuvable');
  if (String(q.typeArticle) !== String(typeArticle)) throw new AppError("Cette qualité n'appartient pas à ce type d'article");
  return q._id;
};

// ✅ §2.4 Champs de la fiche suivis dans l'historique, et ceux recopiés vers les autres boutiques
const CHAMPS_FICHE = ['designation', 'reference', 'catalogue', 'code'];
const CHAMPS_PROPAGES = ['designation', 'catalogue', 'categorie', 'objet', 'typeArticle', 'marque', 'modele', 'qualite'];

/**
 * ✅ §2.4 Recopie le classement / la désignation sur les fiches de MÊME RÉFÉRENCE des autres
 * boutiques autorisées. Le stock de chaque boutique ne bouge pas ; chaque fiche a son historique.
 */
const propagerAutresBoutiques = async (req, stock, champs) => {
  const ctx = getTenant();
  const autres = (ctx.allowed || []).map(String).filter((b) => b !== String(stock.boutique));
  if (!stock.reference) return { modifies: 0, trouvees: 0, identiques: 0, erreurs: [], sansReference: true };
  if (!autres.length) return { modifies: 0, trouvees: 0, identiques: 0, erreurs: [], seuleBoutique: true };
  const wide = { ...ctx, boutiques: autres.map((b) => new mongoose.Types.ObjectId(b)) };
  return runWithTenant(wide, async () => {
    const list = await Stock.find({ reference: stock.reference, boutique: { $in: wide.boutiques } });
    let modifies = 0;
    let identiques = 0;
    const erreurs = [];
    for (const s of list) {
      const changes = {};
      for (const k of champs) {
        if (String(s[k] ?? '') === String(stock[k] ?? '')) continue;
        changes[k] = { old: s[k] ?? null, new: stock[k] ?? null };
        s[k] = stock[k] ?? null;
      }
      if (!Object.keys(changes).length) { identiques += 1; continue; }
      try {
        await s.save();
        modifies += 1;
        await logAction({ entityType: 'Stock', entityId: s._id, action: 'UPDATE', userId: req.user._id, changes, req, comment: 'Recopié depuis une autre boutique (même référence)' }).catch(() => {});
      } catch (e) {
        erreurs.push(e.code === 11000 ? 'un article identique existe déjà dans une boutique' : e.message);
      }
    }
    return { modifies, identiques, trouvees: list.length, erreurs };
  });
};

/** ✅ Message clair du résultat de « Appliquer aussi dans les autres boutiques ». */
const messagePropagation = (p, reference) => {
  if (p.sansReference) return "Stock modifié ; rien recopié dans les autres boutiques : l'article n'a pas de référence (c'est elle qui relie les boutiques)";
  if (p.seuleBoutique) return "Stock modifié ; rien recopié : vous n'avez accès à aucune autre boutique";
  if (!p.trouvees) return `Stock modifié ; aucune fiche avec la référence « ${reference} » dans les autres boutiques`;
  const parts = [`${p.modifies} fiche(s) mise(s) à jour dans les autres boutiques`];
  if (p.identiques) parts.push(`${p.identiques} déjà identique(s)`);
  if (p.erreurs.length) parts.push(`${p.erreurs.length} impossible(s) : ${p.erreurs.join(' ; ')}`);
  return `Stock modifié ; ${parts.join(', ')}`;
};

/** ✅ §2.3 Nœud du catalogue saisi sur la fiche (vide = non classé). */
const lireCatalogue = async (v) => {
  if (v === undefined) return undefined;
  if (!v) return null;
  if (!mongoose.isValidObjectId(v)) throw new AppError('Catalogue invalide');
  const NoeudCatalogue = require('../models/NoeudCatalogue');
  const n = await NoeudCatalogue.findById(v).select('_id isActive').lean();
  if (!n) throw new AppError('Niveau du catalogue introuvable');
  return n._id;
};

// ============================================================
// ✅ HELPER : Créer un snapshot d'une ligne de stock
// ============================================================
function buildStockSnapshot(stock) {
  return {
    categorie: stock.categorie?.nom || '',
    objet: stock.objet?.nom || '',
    typeArticle: stock.typeArticle?.nom || '',
    designation: stock.designation || '',
    marque: stock.marque?.nom || '',
    modele: stock.modele?.nom || '',
    qualite: stock.qualite?.nom || '',
  };
}

// ============================================================
// ✅ Catégorie par défaut des produits de vente simples (créée au besoin)
// ============================================================
async function categorieProduitsParDefaut() {
  const Famille = require('../models/Famille');
  const famille = await Famille.findOneAndUpdate(
    { nom: 'Produits' }, { $setOnInsert: { nom: 'Produits' } }, { upsert: true, new: true }
  );
  const cat = await Categorie.findOneAndUpdate(
    { nom: 'Produits', famille: famille._id }, { $setOnInsert: { nom: 'Produits', famille: famille._id } }, { upsert: true, new: true }
  );
  return cat._id;
}

// ✅ Valeurs par défaut du modèle Stock pour une lecture lean (champs absents des anciens articles)
let DEFAUTS_STOCK = null;
function avecDefautsStock(doc) {
  if (!DEFAUTS_STOCK) {
    DEFAUTS_STOCK = [];
    Stock.schema.eachPath((p, t) => {
      if (p.includes('.') || p === '_id' || p === '__v') return;
      if (t.instance === 'Array') { DEFAUTS_STOCK.push([p, () => []]); return; }
      const v = t.defaultValue;
      if (v !== undefined && typeof v !== 'function') DEFAUTS_STOCK.push([p, () => v]);
    });
  }
  for (const [p, v] of DEFAUTS_STOCK) if (doc[p] === undefined) doc[p] = v();
  return doc;
}

// ============================================================
// GET - Alertes de stock (bouton de l'en-tête) : nombres + 50 premiers articles, sans tout charger
// ============================================================
exports.getAlertes = async (req, res) => {
  const base = { $nor: [{ usage: 'occasion', quantite: { $lte: 0 } }] };
  const rupture = { quantite: 0 };
  const faible = { $expr: { $and: [{ $gt: ['$quantite', 0] }, { $lte: ['$quantite', '$seuilAlerte'] }] } };
  const limite = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const [ruptures, faibles, items] = await Promise.all([
    Stock.countDocuments({ ...base, ...rupture }),
    Stock.countDocuments({ ...base, ...faible }),
    Stock.find({ ...base, $or: [rupture, faible] })
      .select('code reference designation quantite seuilAlerte typeArticle categorie marque modele qualite boutique')
      .populate('typeArticle categorie marque modele qualite', 'nom')
      .sort({ quantite: 1, designation: 1 }).limit(limite).lean(),
  ]);
  res.json({
    success: true,
    data: {
      total: ruptures + faibles, ruptures, faibles,
      items: items.map((s) => ({ ...s, etat: s.quantite === 0 ? 'rupture' : 'faible' })),
    },
  });
};

// ============================================================
// GET - Liste du stock avec filtres MULTI-CRITÈRES (CSV supporté)
// ============================================================
exports.getAll = async (req, res) => {
  try {
    const {
      categorie, objet, typeArticle, marque, modele,
      search, etat,
    } = req.query;

    // ✅ usage=reparation | vente (inclut « les deux ») ; absent = tous
    const query = { ...Stock.filtreUsage(req.query.usage) };
    // ✅ Appareils d'occasion vendus ou achat annulé (quantité 0) : plus dans la liste du stock
    //    (ils restent visibles dans leur vente occasion)
    query.$nor = [{ usage: 'occasion', quantite: { $lte: 0 } }];

    const categorieClause = buildInClause(categorie);
    if (categorieClause) query.categorie = categorieClause;

    const objetClause = buildInClause(objet);
    if (objetClause) query.objet = objetClause;

    const typeClause = buildInClause(typeArticle);
    if (typeClause) query.typeArticle = typeClause;

    const marqueClause = buildInClause(marque);
    if (marqueClause) query.marque = marqueClause;

    const modeleClause = buildInClause(modele);
    if (modeleClause) query.modele = modeleClause;

    // ✅ Qualité : id(s), ou « aucune » = articles sans qualité
    if (req.query.qualite === 'aucune') query.qualite = null;
    else {
      const qualiteClause = buildInClause(req.query.qualite);
      if (qualiteClause) query.qualite = qualiteClause;
    }

    // ✅ §2.3 Catalogue : un nœud = ce nœud ET tout ce qui est en dessous ; « aucun » = non classés
    if (req.query.catalogue === 'aucun') query.catalogue = null;
    else if (req.query.catalogue) query.catalogue = { $in: await require('../services/catalogueService').sousArbre(req.query.catalogue) };

    const etatValues = parseMultiValue(etat);
    if (etatValues.length > 0) {
      const orClauses = [];
      if (etatValues.includes('rupture')) {
        orClauses.push({ quantite: 0 });
      }
      if (etatValues.includes('faible')) {
        orClauses.push({
          $expr: {
            $and: [
              { $gt: ['$quantite', 0] },
              { $lte: ['$quantite', '$seuilAlerte'] },
            ],
          },
        });
      }
      if (orClauses.length > 0) {
        query.$or = orClauses;
      }
    }

    // ✅ Lecture simple (lean) : 3 à 4 fois plus rapide sur des milliers d'articles ;
    //    les valeurs par défaut du modèle sont remises (comme toObject())
    const stocks = (await populateStock(
      Stock.find(query)
        .populate('createdBy', 'username firstName lastName')
        .sort({ quantite: 1, createdAt: -1 })
    ).lean()).map(avecDefautsStock);

    let filtered = stocks;
    const recherche = {}; // ✅ 2026-12-23 : correction de la recherche qui tolère les fautes
    if (search) {
      // ✅ §2.2 : référence / code exact en tête, puis tous les mots (ordre, accents, espaces ignorés)
      const { filtrerArticles } = require('../utils/rechercheArticle');
      filtered = filtrerArticles(stocks, search, (st) => ({
        code: st.code || '', reference: st.reference || '',
        texte: [st.designation, st.categorie?.nom, st.objet?.nom, st.typeArticle?.nom, st.marque?.nom, st.modele?.nom, st.qualite?.nom].filter(Boolean).join(' '),
      }), (st) => Stock.nomDe(st), recherche);
    }

    // ✅ TVA figée = au moins un mouvement autre que la création
    const figes = new Set((await MouvementStock.distinct('stock', {
      stock: { $in: filtered.map((s) => s._id) }, type: { $ne: 'CREATION' },
    })).map(String));
    // ✅ Cahier V1.9 §1 : quantités vendues sur la période (?vendusDu&vendusAu), portée ?vendusBoutique
    const vendus = (req.query.vendusDu || req.query.vendusAu || req.query.vendusBoutique)
      ? await require('../services/stockVendusService').quantitesVendues(filtered, req.query) : null;
    // ✅ 2026-12-28 : quantité commandée au fournisseur, pas encore reçue (ne pas commander deux fois)
    const enCommande = await require('../services/enCommandeService').parStock(filtered.map((s) => s._id));
    const data = filtered.map((s) => {
      const obj = { ...s, tvaVerrouillee: figes.has(String(s._id)), ...(enCommande.has(String(s._id)) ? { enCommande: enCommande.get(String(s._id)) } : {}), ...(vendus ? { vendus: vendus.get(String(s._id)) || { vendu: 0 } } : {}) };
      let etatCalc = 'ok';
      if (s.quantite === 0) etatCalc = 'rupture';
      else if (s.quantite <= s.seuilAlerte) etatCalc = 'faible';
      return { ...obj, etat: etatCalc };
    });

    // ✅ Prix promotionnel en cours (affiché dans la liste, proposé à la vente)
    res.json({ success: true, data: await require('../services/promotionService').enrichir(data), ...(recherche.correction ? { correction: recherche.correction, ignores: recherche.ignores } : {}) });
  } catch (error) {
    if (error instanceof AppError) return res.status(error.statusCode || error.status || 400).json({ success: false, message: error.message });
    logger.error('Erreur getAll stock:', error);
    res.status(500).json({ success: false, message: 'Erreur lors du chargement' });
  }
};

// ============================================================
// GET - Référentiels
// ============================================================
exports.getReferentiels = async (req, res) => {
  try {
    const Famille = require('../models/Famille');
    const [categories, objets, marques, modeles, typesArticle, familles, qualites] = await Promise.all([
      Categorie.find({}).select('nom famille').sort({ nom: 1 }),
      Objet.find({}).select('nom').sort({ nom: 1 }),
      Marque.find({}).select('nom objet ordre').sort({ nom: 1 }),
      Modele.find({}).select('nom marque ordre').sort({ nom: 1 }),
      TypeArticle.find({ isActive: true })
        .select('nom ordre')
        .sort({ ordre: 1, nom: 1 }),
      Famille.find({}).select('nom').sort({ nom: 1 }),
      Qualite.find({}).select('nom typeArticle ordre').sort({ ordre: 1, nom: 1 }),
    ]);

    res.json({
      success: true,
      data: {
        familles,
        typesArticle,
        categories,
        objets,
        marques,
        modeles,
        qualites,
      },
    });
  } catch (error) {
    logger.error('Erreur getReferentiels stock:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};

// ============================================================
// GET - Stats stock (KPI)
// ============================================================
exports.getStats = async (req, res) => {
  try {
    // ✅ 2026-12-28 : cartes de l'onglet affiché (?usage=reparation|vente|occasion) + valeur au coût (CMUP)
    const u = ['reparation', 'vente', 'occasion'].includes(req.query.usage) ? req.query.usage : null;
    const all = await Stock.find(u ? Stock.filtreUsage(u) : {}).select('quantite seuilAlerte cmp usage occasion.prixAchat').lean();
    const valeurStock = Math.round(all.reduce((s, x) => {
      const q = Number(x.quantite) || 0;
      if (q <= 0) return s;
      const cout = x.usage === 'occasion' ? Number(x.occasion?.prixAchat) || 0 : Number(x.cmp) || 0;
      return s + q * cout;
    }, 0) * 1000) / 1000;

    let enAlerte = 0;
    let rupture = 0;

    all.forEach((s) => {
      if (s.quantite === 0) rupture++;
      else if (s.quantite <= s.seuilAlerte) enAlerte++;
    });

    res.json({
      success: true,
      data: {
        total: all.length,
        enAlerte,
        rupture,
        valeurStock, // retiré des réponses pour les personnes sans le droit de voir les coûts
      },
    });
  } catch (error) {
    logger.error('Erreur getStats stock:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};

// ============================================================
// POST - Créer une entrée de stock
// ============================================================
/** ✅ §2.2 Article de la boutique au nom presque identique (casse, accents, espaces, ponctuation ignorés). */
const designationProche = async (designation, exclureId = null) => {
  const { compact } = require('../utils/rechercheArticle');
  const c = compact(designation);
  if (!c) return null;
  const q = { designation: { $ne: null } };
  if (exclureId) q._id = { $ne: exclureId };
  const list = await Stock.find(q).select('designation reference').lean();
  return list.find((x) => compact(x.designation) === c) || null;
};
const reponseProche = (p) => ({
  success: false, code: 'DESIGNATION_PROCHE', existingId: p._id,
  message: `Un article au nom très proche existe déjà : « ${p.designation} »${p.reference ? ` (${p.reference})` : ''}. Est-ce un autre produit ?`,
});

exports.create = async (req, res) => {
  try {
    const {
      categorie, objet, typeArticle,
      marque, modele,
      quantite, seuilAlerte, prixIndicatif, observation,
      code, unite, coutManuel, commissionActive, coutUnitaire, usage,
    } = req.body;
    const vide = (v) => v === undefined || v === null || v === '';
    // ✅ TVA propre au produit : à défaut, taux de la boutique (puis figée au 1er mouvement)
    let tauxTVA = vide(req.body.tauxTVA) ? null : Number(req.body.tauxTVA);
    if (tauxTVA !== null && !(tauxTVA >= 0 && tauxTVA <= 100)) {
      return res.status(400).json({ success: false, message: 'Taux de TVA invalide' });
    }
    // ✅ §2.8 Pas de taux saisi : l'article suit sa catégorie (0 % si elle n'a pas de taux) — résolu par le modèle
    const tvaSource = req.body.tvaSource === 'exonere' ? 'exonere' : tauxTVA === null ? 'categorie' : 'article';

    if (usage !== undefined && !Stock.USAGES.includes(usage)) {
      return res.status(400).json({ success: false, message: 'Usage invalide (reparation, vente ou mixte)' });
    }
    // ✅ Produit de vente simple : nom libre ; catégorie « Produits » par défaut
    const designation = String(req.body.designation || '').trim() || null;
    let categorieId = categorie;
    if (!categorieId && designation && ['vente', 'mixte'].includes(usage)) categorieId = await categorieProduitsParDefaut();
    if (!categorieId) {
      return res.status(400).json({
        success: false,
        message: ['vente', 'mixte'].includes(usage) ? 'Désignation du produit (ou catégorie) obligatoire' : 'Catégorie obligatoire',
      });
    }
    if (!typeArticle) {
      return res.status(400).json({ success: false, message: "Type d'article obligatoire" });
    }

    const typeExists = await TypeArticle.findById(typeArticle);
    if (!typeExists) {
      return res.status(400).json({ success: false, message: "Type d'article invalide" });
    }

    // ✅ Qualité (facultative) : doit appartenir au type d'article
    const qualite = (await lireQualite(req.body.qualite, typeArticle)) ?? null;

    const existing = await Stock.findOne({
      categorie: categorieId,
      objet: objet || null,
      typeArticle,
      marque: marque || null,
      modele: modele || null,
      qualite,
      designation,
    });

    if (existing) {
      return res.status(400).json({
        success: false,
        message: designation
          ? `Le produit « ${designation} » existe déjà. Modifiez sa quantité ou changez le nom.`
          : `Une ligne de stock existe déjà pour cette combinaison${qualite ? ' (même qualité)' : ''}. Modifiez la quantité existante.`,
        existingId: existing._id,
      });
    }
    // ✅ Un nom de produit = un seul article dans la boutique (casse ignorée)
    if (designation) {
      const { egalSansCasse } = require('../utils/regex');
      const homonyme = await Stock.findOne({ designation: egalSansCasse(designation) }).select('_id').lean();
      if (homonyme) {
        return res.status(400).json({ success: false, message: `Le produit « ${designation} » existe déjà. Modifiez sa quantité ou changez le nom.`, existingId: homonyme._id });
      }
    }
    if (code && await Stock.exists({ code: String(code).trim().toUpperCase() })) {
      return res.status(400).json({ success: false, message: `Le code « ${String(code).trim().toUpperCase()} » est déjà utilisé par un autre article.` });
    }
    // ✅ §2.2 : nom très proche d'un article existant (« Chargeur 45 W » / « chargeur-45W ») → confirmation
    const proche = designation && !req.body.confirmerDoublon ? await designationProche(designation) : null;
    if (proche) return res.status(409).json(reponseProche(proche));

    const stock = await Stock.create({
      designation,
      categorie: categorieId,
      objet: objet || null,
      typeArticle,
      marque: marque || null,
      modele: modele || null,
      qualite,
      quantite: Number(quantite) || 0,
      seuilAlerte: Number(seuilAlerte) || 2,
      prixIndicatif: Number(prixIndicatif) || 0,
      prixVente: vide(req.body.prixVente) ? null : Number(req.body.prixVente),
      prixGros: vide(req.body.prixGros) ? null : Number(req.body.prixGros), // ✅ clients revendeurs
      observation: observation || '',
      // ✅ Fiche article
      code: code ? String(code).trim().toUpperCase() : null,
      reference: String(req.body.reference || '').trim(),
      catalogue: (await lireCatalogue(req.body.catalogue)) ?? null,
      unite: unite || 'pièce',
      coutManuel: coutManuel !== undefined && coutManuel !== null && coutManuel !== '' ? Number(coutManuel) : null,
      commissionActive: commissionActive !== false,
      usage: usage === 'occasion' ? 'reparation' : (usage || 'reparation'), // occasion : achat par /stock/occasion (coût exact)
      tauxTVA, tvaSource,
      // Valorisation initiale (si un coût unitaire est fourni)
      cmp: coutUnitaire !== undefined && coutUnitaire !== null && coutUnitaire !== '' ? money.round3(coutUnitaire) : null,
      dernierCoutAchat: coutUnitaire !== undefined && coutUnitaire !== null && coutUnitaire !== '' ? money.round3(coutUnitaire) : null,
      cmpQuantiteBase: Number(quantite) || 0,
      createdBy: req.user.id,
    });

    if (stock.cmp !== null && stock.quantite > 0) {
      await LotStock.create({
        stock: stock._id, boutique: stock.boutique, quantiteInitiale: stock.quantite,
        quantiteRestante: stock.quantite, coutUnitaire: stock.cmp, source: 'CREATION',
      });
    }

    await MouvementStock.create({
      stock: stock._id,
      boutique: stock.boutique, // ✅ multi-tenant
      type: 'CREATION',
      quantite: stock.quantite,
      quantiteAvant: 0,
      quantiteApres: stock.quantite,
      motif: 'Création de la ligne de stock',
      createdBy: req.user.id,
    });

    const populated = await populateStock(Stock.findById(stock._id));

    logger.info(`Stock créé: ${stock._id} (qté: ${stock.quantite}) par ${req.user.username}`);

    res.status(201).json({ success: true, message: 'Stock créé', data: populated });
  } catch (error) {
    logger.error('Erreur create stock:', error);
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    if (error.code === 11000) {
      return res.status(400).json({ success: false, message: 'Cette combinaison existe déjà' });
    }
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// PUT - Modifier quantité / seuil / prix
// ============================================================
exports.update = async (req, res) => {
  try {
    const stock = await Stock.findById(req.params.id);
    if (!stock) {
      return res.status(404).json({ success: false, message: 'Stock non trouvé' });
    }
    // ✅ §2.4 Valeurs de la fiche avant modification (historique complet)
    const avantFiche = Object.fromEntries(CHAMPS_FICHE.map((k) => [k, stock[k]]));
    if (req.body.toutesBoutiques && !['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: "Seul l'administrateur peut modifier les autres boutiques" });
    }

    const { quantite, seuilAlerte, prixIndicatif, observation, motif } = req.body;
    // ✅ Champs fiche article
    const { code, unite, coutManuel, commissionActive, isActive } = req.body;
    if (code !== undefined) stock.code = code ? String(code).trim().toUpperCase() : null;
    // ✅ Référence interne : jamais vidée (vide = on garde la référence actuelle)
    if (req.body.reference !== undefined && String(req.body.reference || '').trim()) stock.reference = req.body.reference;
    if (req.body.designation !== undefined) stock.designation = req.body.designation;
    if (req.body.catalogue !== undefined) stock.catalogue = await lireCatalogue(req.body.catalogue); // ✅ §2.3
    if (stock.isModified('designation') && stock.designation && !req.body.confirmerDoublon) {
      const proche = await designationProche(stock.designation, stock._id);
      if (proche) return res.status(409).json(reponseProche(proche));
    }

    // ✅ « Modifier tous les champs » (ADMIN ou permission stock_modifier_tout) :
    //    classement, TVA même figée, CMP (historisé). Sinon ces champs sont ignorés / refusés comme avant.
    const peutTout = ['ADMIN', 'SUPER_ADMIN'].includes(req.user.role) || (req.user.permissions || []).includes('stock_modifier_tout');
    const avantTout = { categorie: stock.categorie, typeArticle: stock.typeArticle, objet: stock.objet, marque: stock.marque, modele: stock.modele, qualite: stock.qualite, cmp: stock.cmp, tauxTVA: stock.tauxTVA, prixVente: stock.prixVente, prixIndicatif: stock.prixIndicatif, prixGros: stock.prixGros }; // ✅ V1.9 §3 : prix suivis
    if (peutTout) {
      const refs = [['categorie', Categorie, true], ['typeArticle', TypeArticle, true], ['objet', Objet, false], ['marque', Marque, false], ['modele', Modele, false]];
      for (const [champ, Modele_, obligatoire] of refs) {
        if (req.body[champ] === undefined) continue;
        const v = req.body[champ] === '' ? null : req.body[champ];
        if (String(v ?? '') === String(stock[champ] ?? '')) continue;
        if (!v) {
          if (obligatoire) return res.status(400).json({ success: false, message: `${champ === 'categorie' ? 'Catégorie' : "Type d'article"} obligatoire` });
          stock[champ] = null;
          continue;
        }
        if (!mongoose.isValidObjectId(v) || !(await Modele_.exists({ _id: v }))) {
          return res.status(400).json({ success: false, message: `Valeur invalide pour « ${champ} »` });
        }
        stock[champ] = v;
      }
      if (req.body.cmp !== undefined) {
        const c = req.body.cmp === null || req.body.cmp === '' ? null : Number(req.body.cmp);
        if (c !== null && !(c >= 0)) return res.status(400).json({ success: false, message: 'CMP invalide' });
        stock.cmp = c;
      }
    }
    // ✅ Qualité : on peut la donner à un article qui n'en a pas ; la CHANGER est réservé
    //    à « Modifier tous les champs ». Type d'article changé → l'ancienne qualité tombe.
    if (req.body.qualite !== undefined && String(req.body.qualite || '') !== String(stock.qualite || '')) {
      if (stock.qualite && !peutTout) {
        return res.status(403).json({ success: false, message: "Changer la qualité d'un article est réservé à l'administrateur" });
      }
      stock.qualite = await lireQualite(req.body.qualite, stock.typeArticle);
    } else if (stock.qualite && stock.isModified('typeArticle')) {
      const q = await Qualite.findById(stock.qualite).select('typeArticle').lean();
      if (!q || String(q.typeArticle) !== String(stock.typeArticle)) stock.qualite = null;
    }
    if (unite !== undefined) stock.unite = unite;
    if (coutManuel !== undefined) stock.coutManuel = coutManuel === null || coutManuel === '' ? null : Number(coutManuel);
    if (commissionActive !== undefined) stock.commissionActive = !!commissionActive;
    if (req.body.usage !== undefined) {
      if (!Stock.USAGES.includes(req.body.usage)) {
        return res.status(400).json({ success: false, message: 'Usage invalide (reparation, vente ou mixte)' });
      }
      stock.usage = req.body.usage;
    }
    if (isActive !== undefined) stock.isActive = !!isActive;
    // ✅ §2.8 TVA : « suit sa catégorie » (tvaSource categorie ou taux vide), « exonéré », ou taux mis à la main
    if (req.body.tauxTVA !== undefined || req.body.tvaSource !== undefined) {
      const tva = require('../services/tvaArticle');
      const t = req.body.tauxTVA === null || req.body.tauxTVA === '' || req.body.tauxTVA === undefined ? null : Number(req.body.tauxTVA);
      if (t !== null && !(t >= 0 && t <= 100)) return res.status(400).json({ success: false, message: 'Taux de TVA invalide' });
      let source = stock.tvaSource || 'article';
      let taux = stock.tauxTVA;
      if (req.body.tvaSource === 'exonere') { source = 'exonere'; taux = 0; }
      else if (req.body.tvaSource === 'categorie' || (req.body.tauxTVA !== undefined && t === null)) {
        source = 'categorie';
        const r = tva.tauxCategorie(stock, await tva.chargerContexte(stock.organisation));
        taux = r ? r.taux : 0;
      } else if (t !== null && (t !== stock.tauxTVA || req.body.tvaSource === 'article')) { source = 'article'; taux = t; }
      // ✅ TVA figée dès le premier mouvement (hors création de la ligne) — sauf « modifier tous les champs »
      if (taux !== stock.tauxTVA && !peutTout && await tvaVerrouillee(stock._id)) {
        return res.status(409).json({ success: false, code: 'TVA_FIGEE', message: 'La TVA de ce produit est figée : il a déjà eu des mouvements de stock.' });
      }
      stock.tvaSource = source;
      stock.tauxTVA = taux;
    }

    const ancienneQuantite = stock.quantite;

    if (quantite !== undefined && Number(quantite) !== ancienneQuantite) {
      const nouvelle = Number(quantite);
      if (nouvelle < 0) {
        return res.status(400).json({ success: false, message: 'Quantité négative interdite' });
      }

      stock.quantite = nouvelle;

      await MouvementStock.create({
        stock: stock._id,
        boutique: stock.boutique, // ✅ multi-tenant
        type: 'AJUSTEMENT',
        quantite: nouvelle - ancienneQuantite,
        quantiteAvant: ancienneQuantite,
        quantiteApres: nouvelle,
        motif: motif || 'Modification manuelle',
        createdBy: req.user.id,
      });
    }

    if (seuilAlerte !== undefined) stock.seuilAlerte = Number(seuilAlerte);
    if (prixIndicatif !== undefined) stock.prixIndicatif = Number(prixIndicatif);
    if (req.body.prixVente !== undefined) {
      stock.prixVente = req.body.prixVente === null || req.body.prixVente === '' ? null : Number(req.body.prixVente);
    }
    if (req.body.prixGros !== undefined) {
      stock.prixGros = req.body.prixGros === null || req.body.prixGros === '' ? null : Number(req.body.prixGros);
    }
    if (observation !== undefined) stock.observation = observation;

    await stock.save();

    // Historique des changements « sensibles » (classement, TVA, CMP) + §2.4 désignation, référence, catalogue, code
    const changes = {};
    for (const [k, v] of Object.entries({ ...avantTout, ...avantFiche })) {
      if (String(v ?? '') !== String(stock[k] ?? '')) changes[k] = { old: v ?? null, new: stock[k] ?? null };
    }
    // ✅ §2.4 « Appliquer aussi dans les autres boutiques » (administrateur, même référence) :
    //    le nom et le classement ACTUELS sont recopiés, même s'ils n'ont pas changé cette fois-ci
    //    (ex. renommé hier sans la case, recopié aujourd'hui en cochant la case)
    let propagation = null;
    if (req.body.toutesBoutiques) {
      propagation = await propagerAutresBoutiques(req, stock, CHAMPS_PROPAGES);
    }
    if (Object.keys(changes).length) {
      try {
        await logAction({ entityType: 'Stock', entityId: stock._id, action: 'UPDATE', userId: req.user._id, changes, req });
      } catch (e) { logger.warn(`Historique stock non enregistré : ${e.message}`); }
    }

    const populated = await populateStock(Stock.findById(stock._id));

    logger.info(`Stock modifié: ${stock._id} (${ancienneQuantite} → ${stock.quantite}) par ${req.user.username}`);

    res.json({
      success: true,
      message: propagation ? messagePropagation(propagation, stock.reference) : 'Stock modifié',
      data: populated, propagation,
    });
  } catch (error) {
    logger.error('Erreur update stock:', error);
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    if (error.code === 11000) {
      return res.status(400).json({ success: false, message: 'Un autre article porte déjà ce nom ou ce code, ou existe déjà avec cette qualité' });
    }
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// POST - Incrément rapide (+1 / -1)
// ============================================================
exports.increment = async (req, res) => {
  try {
    const { delta } = req.body;
    const stockId = req.params.id;

    if (!delta || ![1, -1].includes(Number(delta))) {
      return res.status(400).json({ success: false, message: 'Delta invalide (1 ou -1)' });
    }

    const deltaNum = Number(delta);

    const filter = { _id: stockId };
    if (deltaNum < 0) filter.quantite = { $gte: 1 };

    const updated = await Stock.findOneAndUpdate(
      filter,
      { $inc: { quantite: deltaNum } },
      { new: true }
    );

    if (!updated) {
      return res.status(400).json({ success: false, message: 'Stock insuffisant ou introuvable' });
    }

    await MouvementStock.create({
      stock: updated._id,
      boutique: updated.boutique, // ✅ multi-tenant
      type: deltaNum > 0 ? 'AJOUT_MANUEL' : 'RETRAIT_MANUEL',
      quantite: deltaNum,
      quantiteAvant: updated.quantite - deltaNum,
      quantiteApres: updated.quantite,
      motif: deltaNum > 0 ? 'Ajout rapide' : 'Retrait rapide',
      createdBy: req.user.id,
    });

    const populated = await populateStock(Stock.findById(updated._id));

    logger.info(`Stock incrémenté: ${stockId} (${deltaNum > 0 ? '+' : ''}${deltaNum}) par ${req.user.username}`);

    res.json({ success: true, data: populated });
  } catch (error) {
    logger.error('Erreur increment stock:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// PATCH - Définir la quantité exacte (input direct)
// ============================================================
exports.setQuantite = async (req, res) => {
  try {
    const { quantite, motif } = req.body;
    const stockId = req.params.id;

    const qte = Number(quantite);
    if (isNaN(qte) || qte < 0) {
      return res.status(400).json({ success: false, message: 'Quantité invalide' });
    }

    const stock = await Stock.findById(stockId);
    if (!stock) {
      return res.status(404).json({ success: false, message: 'Stock introuvable' });
    }

    const ancienne = stock.quantite;
    if (ancienne === qte) {
      const populated = await populateStock(Stock.findById(stock._id));
      return res.json({ success: true, message: 'Aucune modification', data: populated });
    }

    stock.quantite = qte;
    await stock.save();

    await MouvementStock.create({
      stock: stock._id,
      boutique: stock.boutique, // ✅ multi-tenant
      type: 'AJUSTEMENT',
      quantite: qte - ancienne,
      quantiteAvant: ancienne,
      quantiteApres: qte,
      motif: motif || 'Modification manuelle (input direct)',
      createdBy: req.user.id,
    });

    const populated = await populateStock(Stock.findById(stock._id));

    logger.info(`Quantité définie: ${stockId} ${ancienne} → ${qte} par ${req.user.username}`);

    res.json({ success: true, message: 'Quantité mise à jour', data: populated });
  } catch (error) {
    logger.error('Erreur setQuantite:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// POST - Consommer du stock pour une réparation
// ✅ Valorisation figée (CMP / FIFO / manuel), mode de stock de la
//    boutique respecté, période clôturée refusée, transaction.
// ============================================================
exports.consommerPourReparation = async (req, res) => {
  const { reparationId, stockId, quantite = 1, coutManuel = null, reparateur = null } = req.body;

  if (!reparationId || !stockId) {
    return res.status(400).json({ success: false, message: 'reparationId et stockId requis' });
  }
  const qte = Number(quantite) || 1;
  if (qte < 1 || !Number.isInteger(qte)) {
    return res.status(400).json({ success: false, message: 'Quantité invalide' });
  }
  const userId = req.user._id;

  const result = await withTransaction(async (session) => {
    const reparation = await Reparation.findById(reparationId).session(session || null);
    if (!reparation || reparation.isDeleted) throw new AppError('Réparation non trouvée', 404);

    const params = await getParametres(reparation.boutique, session);
    await assertPeriodeOuverte(reparation.boutique, new Date(), session);

    const stockBefore = await populateStock(Stock.findById(stockId)).session(session || null);
    if (!stockBefore) throw new AppError('Stock introuvable', 404);
    // ✅ Multi-tenant : la pièce doit venir du stock de la boutique de la réparation
    if (String(stockBefore.boutique) !== String(reparation.boutique)) {
      throw new AppError("Cette pièce appartient au stock d'une autre boutique");
    }
    // ✅ Un produit de vente seul (coque, câble…) ne se monte pas en réparation
    if (!Stock.utilisablePour(stockBefore, 'reparation')) {
      throw new AppError('Cet article est un produit de vente : changez son usage en « Les deux » pour l\'utiliser en réparation', 400, 'USAGE_ARTICLE');
    }
    const out = await valorisation.sortie({
      stockId, quantite: qte, params, session, userId, type: 'RETRAIT_REPARATION',
      motif: `Consommation pour ${reparation.numero}`, reparationId: reparation._id,
      sourceType: 'Reparation', sourceId: reparation._id, coutManuel,
    });

    const tech = reparateur || reparation.reparateur || (User.ROLES_REPARATEUR.includes(req.user.role) ? userId : null) // ✅ réparateur ou commercial;
    reparation.piecesStock = reparation.piecesStock || [];
    reparation.piecesStock.push({
      stock: stockBefore._id,
      snapshot: buildStockSnapshot(stockBefore),
      quantite: qte,
      statut: 'consomme',
      dateConsommation: new Date(),
      consommePar: userId,
      mouvementStockId: out.mouvementId,
      coutUnitaire: out.coutUnitaire,
      coutTotal: out.coutTotal,
      sourceCout: out.sourceCout,
      prixVenteUnitaire: out.prixVenteUnitaire,
      stockPhysique: out.stockPhysique,
      reparateur: tech,
    });
    await reparation.save(so(session));
    return { reparation, out };
  });

  commissionService.syncReparationSafe(result.reparation._id, userId);
  const updated = await Stock.findById(stockId);
  logger.info(`Stock consommé: ${qte} × ${stockId} pour ${result.reparation.numero} (coût ${result.out.coutTotal})`);

  res.json({
    success: true,
    message: result.out.sourceCout === 'ESTIME' ? 'Pièce consommée (coût estimé)' : 'Pièce consommée',
    data: updated,
    mouvementId: result.out.mouvementId,
    cout: {
      unitaire: result.out.coutUnitaire, total: result.out.coutTotal,
      source: result.out.sourceCout, estime: result.out.sourceCout === 'ESTIME',
    },
  });
};

// ============================================================
// ✅ PATCH - Annuler une consommation (contre-mouvement au coût d'origine)
//     Route : PATCH /api/stock/pieces/:reparationId/:pieceId/annuler
// ============================================================
exports.annulerConsommation = async (req, res) => {
  const { reparationId, pieceId } = req.params;
  const { motif } = req.body;
  const userId = req.user._id;

  const result = await withTransaction(async (session) => {
    const reparation = await Reparation.findById(reparationId).session(session || null);
    if (!reparation || reparation.isDeleted) throw new AppError('Réparation non trouvée', 404);

    const piece = (reparation.piecesStock || []).find((p) => String(p._id) === String(pieceId));
    if (!piece) throw new AppError('Pièce introuvable', 404);
    if (piece.statut !== 'consomme') {
      throw new AppError(`Cette pièce est déjà "${piece.statut}". Impossible de l'annuler.`);
    }
    await assertPeriodeOuverte(reparation.boutique, new Date(), session);
    const params = await getParametres(reparation.boutique, session);

    const out = await valorisation.retour({
      stockId: piece.stock, quantite: piece.quantite, coutUnitaire: piece.coutUnitaire,
      stockPhysique: piece.stockPhysique !== false, params, session, userId,
      type: 'ANNULATION_CONSOMMATION', motif: motif || `Annulation de consommation (${reparation.numero})`,
      reparationId: reparation._id, sourceType: 'Reparation', sourceId: reparation._id,
    });

    piece.statut = 'annule';
    piece.dateAnnulation = new Date();
    piece.annulePar = userId;
    piece.motifAnnulation = motif || '';
    piece.mouvementAnnulationId = out.mouvementId;
    await reparation.save(so(session));
    return { reparation, piece, out };
  });

  commissionService.syncReparationSafe(result.reparation._id, userId);
  logger.info(`↩️ Consommation annulée: ${result.piece.quantite} × ${result.piece.stock} pour ${result.reparation.numero} par ${req.user.username}`);

  res.json({
    success: true,
    message: `Pièce annulée — ${result.piece.quantite} unité(s) remise(s) en stock`,
    data: { piece: result.piece, nouveauStock: result.out.quantiteApres },
    mouvementId: result.out.mouvementId,
  });
};

// ============================================================
// ✅ GET - Coût disponible d'un article (§16 GET /articles/{id}/cost)
// ============================================================
exports.getCout = async (req, res) => {
  const stock = await Stock.findById(req.params.id).lean();
  if (!stock) throw new AppError('Article introuvable', 404);
  const params = await getParametres(stock.boutique);
  const lots = await LotStock.find({ stock: stock._id, isAnnule: false, quantiteRestante: { $gt: 0 } })
    .sort({ dateEntree: 1 }).select('quantiteRestante coutUnitaire dateEntree source').lean();
  const ref = valorisation.coutReference(stock);
  res.json({
    success: true,
    data: {
      methode: params.methodeValorisation,
      modeStock: params.modeStock,
      cmp: stock.cmp,
      dernierCoutAchat: stock.dernierCoutAchat,
      coutManuel: stock.coutManuel,
      prixIndicatif: stock.prixIndicatif,
      prixVente: Stock.prixVenteDe(stock),
      tauxTVA: stock.tauxTVA,
      coutReference: ref.cout,
      sourceCout: ref.source,
      estime: ref.source === 'ESTIME',
      lots,
    },
  });
};

// ============================================================
// ✅ POST - BON DE TRANSFERT entre boutiques (stock détaillé)
//  body : { boutiqueSource?, boutiqueDestination, lignes: [{ stockId, quantite }], motif? }
//         (ancien format accepté : { stockId, quantite, boutiqueDestination })
//  - « De » et « Vers » au choix : depuis Lycée on peut ENVOYER (Lycée → Centre Ville) ou
//    RÉCUPÉRER (Centre Ville → Lycée), à condition d'avoir accès aux DEUX boutiques
//    (administrateur ou employé affecté aux deux).
//  - Plusieurs articles en une seule opération (tout ou rien), numéro TR-AAAA-0001 par société.
// ============================================================
exports.transfert = async (req, res) => {
  const { boutiqueDestination, motif = '' } = req.body;
  const ctx = getTenant();
  const boutiqueSource = req.body.boutiqueSource || ctx.boutique || null;
  const brutes = Array.isArray(req.body.lignes) ? req.body.lignes : [{ stockId: req.body.stockId, quantite: req.body.quantite }];
  if (!boutiqueSource || !boutiqueDestination) throw new AppError('Choisissez la boutique de départ et la boutique d\'arrivée');
  if (String(boutiqueSource) === String(boutiqueDestination)) throw new AppError('Boutique de destination identique');
  const allowed = (ctx.allowed || []).map(String);
  for (const [b, role] of [[boutiqueSource, 'de départ'], [boutiqueDestination, 'de destination']]) {
    if (!mongoose.isValidObjectId(b) || !allowed.includes(String(b))) throw new AppError(`Boutique ${role} non autorisée : vous devez avoir accès aux deux boutiques`, 403);
  }
  // Lignes : même article saisi deux fois → quantités additionnées
  const parArticle = new Map();
  for (const l of brutes) {
    const q = Number(l?.quantite);
    if (!l?.stockId || !mongoose.isValidObjectId(l.stockId) || !(q >= 1) || !Number.isInteger(q)) {
      throw new AppError('Chaque ligne demande un article et une quantité entière (≥ 1)');
    }
    parArticle.set(String(l.stockId), (parArticle.get(String(l.stockId)) || 0) + q);
  }
  if (!parArticle.size) throw new AppError('Ajoutez au moins un article');
  if (parArticle.size > 300) throw new AppError('300 articles au maximum par bon de transfert');
  const userId = req.user._id;

  const Boutique = require('../models/Boutique');
  const noms = await Boutique.find({ _id: { $in: [boutiqueSource, boutiqueDestination] } }).select('nom').lean();
  const nomDe = (id) => noms.find((b) => String(b._id) === String(id))?.nom || 'autre boutique';

  // Contexte élargi aux deux boutiques pour la durée de l'opération
  const wide = { ...ctx, boutiques: [boutiqueSource, boutiqueDestination].map((b) => new mongoose.Types.ObjectId(String(b))) };
  const result = await runWithTenant(wide, async () => {
    const sources = await Stock.find({ _id: { $in: [...parArticle.keys()] } }).lean();
    for (const id of parArticle.keys()) {
      const src = sources.find((x) => String(x._id) === id);
      if (!src) throw new AppError('Article introuvable', 404);
      if (String(src.boutique) !== String(boutiqueSource)) throw new AppError(`« ${Stock.nomDe(src)} » n'est pas dans la boutique ${nomDe(boutiqueSource)}`);
      // ✅ Appareil d'occasion : sa fiche (n° de série, vendeur, frais) ne suit pas le transfert
      if (src.usage === 'occasion') throw new AppError("Les appareils d'occasion ne se transfèrent pas entre boutiques", 409);
      if ((Number(src.quantite) || 0) < parArticle.get(id)) {
        throw new AppError(`Stock insuffisant à ${nomDe(boutiqueSource)} pour « ${Stock.nomDe(src)} » : ${src.quantite} disponible(s), ${parArticle.get(id)} demandé(s)`, 409);
      }
    }
    const Counter = require('../models/Counter');
    const annee = new Date().getFullYear();
    const numero = `TR-${annee}-${String(await Counter.next(`transfert:${ctx.organisation}:${annee}`)).padStart(4, '0')}`;
    const suffixe = [numero, String(motif || '').trim()].filter(Boolean).join(' · ');

    return withTransaction(async (session) => {
      // ⚠️ Lectures l'une après l'autre : deux opérations en parallèle sur la même session
      //    de transaction font échouer MongoDB (« Only servers in a sharded cluster… »)
      const pSrc = await getParametres(boutiqueSource, session);
      const pDst = await getParametres(boutiqueDestination, session);
      if (pSrc.modeStock !== 'detaille') throw new AppError(`Les transferts nécessitent le mode de stock détaillé (boutique ${nomDe(boutiqueSource)})`, 409);
      // ✅ Destination en stock désactivé : la quantité n'y serait pas ajoutée (stock perdu)
      if (pDst.modeStock === 'desactive') throw new AppError(`La boutique « ${nomDe(boutiqueDestination)} » a le stock désactivé : transfert impossible`, 409);
      await assertPeriodeOuverte(boutiqueSource, new Date(), session);
      await assertPeriodeOuverte(boutiqueDestination, new Date(), session);

      const lignes = [];
      for (const [id, qte] of parArticle) {
        const src = sources.find((x) => String(x._id) === id);
        const combo = { categorie: src.categorie, objet: src.objet || null, typeArticle: src.typeArticle, marque: src.marque || null, modele: src.modele || null, qualite: src.qualite || null };
        // ✅ Même produit dans l'autre boutique : même référence (sinon même combinaison + désignation)
        let dst = src.reference
          ? await Stock.findOne({ reference: src.reference, boutique: boutiqueDestination }).session(session || null)
          : null;
        if (!dst) dst = await Stock.findOne({ ...combo, designation: src.designation || null, boutique: boutiqueDestination }).session(session || null);
        if (!dst) {
          [dst] = await Stock.create([{
            ...combo, designation: src.designation || null, reference: src.reference || '', code: src.code || null,
            boutique: boutiqueDestination, quantite: 0, seuilAlerte: src.seuilAlerte,
            prixIndicatif: src.prixIndicatif, prixVente: src.prixVente, prixGros: src.prixGros ?? null, tauxTVA: src.tauxTVA, unite: src.unite,
            catalogue: src.catalogue || null, tvaSource: src.tvaSource || null, // ✅ §2.8 la copie suit la même catégorie TVA
            commissionActive: src.commissionActive, usage: src.usage || 'reparation', createdBy: userId,
          }], so(session));
        }
        const out = await valorisation.sortie({
          stockId: src._id, quantite: qte, params: pSrc, session, userId, type: 'TRANSFERT_SORTIE',
          motif: `Transfert vers ${nomDe(boutiqueDestination)} · ${suffixe}`, sourceType: 'Transfert', sourceId: dst._id,
        });
        await valorisation.entree({
          stockId: dst._id, quantite: qte, coutUnitaire: out.coutUnitaire, params: pDst, session, userId,
          type: 'TRANSFERT_ENTREE', motif: `Transfert depuis ${nomDe(boutiqueSource)} · ${suffixe}`,
          sourceType: 'Transfert', sourceId: src._id, lotSource: `TRANSFERT:${src._id}:${Date.now()}`,
        });
        lignes.push({ stockId: src._id, destinationStock: dst._id, nom: Stock.nomDe(src), reference: src.reference || '', quantite: qte, coutUnitaire: out.coutUnitaire });
      }
      return { numero, lignes };
    });
  });

  const total = result.lignes.reduce((t, l) => t + l.quantite, 0);
  const sens = `${nomDe(boutiqueSource)} → ${nomDe(boutiqueDestination)}`;
  for (const l of result.lignes) {
    await logAction({ entityType: 'Stock', entityId: l.stockId, action: 'TRANSFER', userId, req, comment: `${result.numero} : ${l.quantite} ${sens}`, newValue: { coutUnitaire: l.coutUnitaire } });
  }
  const premiere = result.lignes[0];
  res.json({
    success: true,
    message: `Transfert ${result.numero} effectué : ${total} unité(s), ${result.lignes.length} article(s), ${sens}`,
    data: {
      numero: result.numero, de: { _id: boutiqueSource, nom: nomDe(boutiqueSource) }, vers: { _id: boutiqueDestination, nom: nomDe(boutiqueDestination) },
      lignes: result.lignes,
      // ancien format (un seul article)
      destinationStock: premiere.destinationStock, coutUnitaire: premiere.coutUnitaire,
    },
  });
};

// ============================================================
// ✅ GET - Articles d'une boutique accessible (« De » d'un transfert fait depuis une autre boutique)
// ============================================================
exports.articlesPourTransfert = async (req, res) => {
  const ctx = getTenant();
  const b = String(req.query.boutique || '');
  if (!mongoose.isValidObjectId(b) || !(ctx.allowed || []).map(String).includes(b)) {
    throw new AppError('Boutique non autorisée : vous devez y avoir accès', 403);
  }
  const wide = { ...ctx, boutiques: [new mongoose.Types.ObjectId(b)] };
  // ⚠️ La requête doit s'exécuter DANS le contexte élargi (await à l'intérieur)
  const data = await runWithTenant(wide, async () => await Stock.find({ boutique: b, usage: { $ne: 'occasion' }, isActive: { $ne: false } })
    .select('code reference designation quantite typeArticle marque modele objet usage isActive')
    .populate('typeArticle', 'nom').populate('marque', 'nom').populate('modele', 'nom').populate('objet', 'nom')
    .sort({ designation: 1 }).limit(5000).lean());
  res.json({ success: true, data });
};

// ============================================================
// ✅ POST - Entrée en stock d'un produit existant (bouton « + »)
//    { quantite, coutUnitaireHT, motif }  → CMUP recalculé, dernier prix d'achat mis à jour
//    Le coût est HT (TVA récupérable) ; la TVA du produit ne change pas.
// ============================================================
exports.entreeStock = async (req, res) => {
  const quantite = Number(req.body.quantite);
  if (!Number.isInteger(quantite) || quantite <= 0) throw new AppError('Quantité invalide (entier > 0)');
  const brut = req.body.coutUnitaireHT;
  if (brut === undefined || brut === null || brut === '' || !(Number(brut) >= 0)) {
    throw new AppError("Prix d'achat HT obligatoire");
  }
  const coutHT = money.round3(Number(brut));
  const motif = String(req.body.motif || '').trim() || 'Entrée en stock';
  const userId = req.user._id;

  const result = await withTransaction(async (session) => {
    const st = await Stock.findById(req.params.id).session(session || null);
    if (!st) throw new AppError('Article introuvable', 404);
    const params = await getParametres(st.boutique, session);
    await assertPeriodeOuverte(st.boutique, new Date(), session);
    const cmpAvant = st.cmp ?? null;
    const qteAvant = st.quantite;
    const inn = await valorisation.entree({
      stockId: st._id, quantite, coutUnitaire: coutHT, params, session, userId,
      type: 'ENTREE_ACHAT', motif, sourceType: 'EntreeStock',
      lotSource: `ENTREE:${Date.now()}`, majDernierCout: true,
    });
    return { stockId: st._id, cmpAvant, cmpApres: inn.cmp, qteAvant, qteApres: inn.quantiteApres };
  });

  await logAction({
    entityType: 'Stock', entityId: result.stockId, action: 'UPDATE', userId, req,
    oldValue: { quantite: result.qteAvant, cmp: result.cmpAvant },
    newValue: { quantite: result.qteApres, cmp: result.cmpApres },
    comment: `Entrée en stock : +${quantite} à ${coutHT} HT`,
  });
  const data = await populateStock(Stock.findById(result.stockId));
  res.json({ success: true, message: `Entrée en stock : +${quantite}`, data, cmpAvant: result.cmpAvant, cmpApres: result.cmpApres });
};

// ============================================================
// ✅ POST - Inventaire (stock détaillé) : écarts valorisés au coût courant
// ============================================================
exports.inventaire = async (req, res) => {
  const { lignes, motif = 'Inventaire' } = req.body;
  if (!Array.isArray(lignes) || lignes.length === 0) throw new AppError('Aucune ligne d\'inventaire');
  const userId = req.user._id;

  const ecarts = await withTransaction(async (session) => {
    const out = [];
    // ✅ Historique : un inventaire enregistré par boutique (toutes les lignes comptées)
    const invIds = new Map(); // boutique → id de l'inventaire
    const invDe = (b) => { if (!invIds.has(String(b))) invIds.set(String(b), new mongoose.Types.ObjectId()); return invIds.get(String(b)); };
    for (const l of lignes) {
      const counted = Number(l.quantiteComptee);
      if (!Number.isInteger(counted) || counted < 0) throw new AppError('Quantité comptée invalide');
      const st = await Stock.findById(l.stockId).session(session || null);
      if (!st) throw new AppError('Article introuvable', 404);
      const params = await getParametres(st.boutique, session);
      if (params.modeStock !== 'detaille') throw new AppError("L'inventaire nécessite le mode de stock détaillé", 409);
      await assertPeriodeOuverte(st.boutique, new Date(), session);
      const diff = counted - st.quantite;
      const invId = invDe(st.boutique);
      const infos = { boutique: st.boutique, designation: Stock.nomDe(await Stock.findById(st._id).populate('typeArticle marque modele qualite', 'nom').session(session || null).lean()), reference: st.reference || st.code || '' };
      if (diff === 0) { out.push({ stock: st._id, avant: st.quantite, apres: counted, ecart: 0, valeur: 0, coutUnitaire: 0, ...infos }); continue; }
      const ref = valorisation.coutReference(st);
      if (diff > 0) {
        await valorisation.entree({
          stockId: st._id, quantite: diff, coutUnitaire: ref.cout, params, session, userId, type: 'INVENTAIRE',
          motif, sourceType: 'Inventaire', sourceId: invId, lotSource: `INVENTAIRE:${Date.now()}`, majCmp: ref.source !== 'ESTIME',
        });
      } else {
        await valorisation.sortie({ stockId: st._id, quantite: -diff, params, session, userId, type: 'INVENTAIRE', motif, sourceType: 'Inventaire', sourceId: invId });
      }
      out.push({ stock: st._id, avant: st.quantite, apres: counted, ecart: diff, valeur: money.mul(ref.cout, diff), coutUnitaire: ref.cout, estime: ref.source === 'ESTIME', ...infos });
    }
    const InventaireStock = require('../models/InventaireStock');
    for (const [b, id] of invIds) {
      const ls = out.filter((x) => String(x.boutique) === b);
      await InventaireStock.create([{
        _id: id, boutique: b, motif, createdBy: userId,
        lignes: ls.map((x) => ({ stock: x.stock, designation: x.designation, reference: x.reference, avant: x.avant, compte: x.apres, ecart: x.ecart, coutUnitaire: x.coutUnitaire, valeur: x.valeur })),
        nbArticles: ls.length, nbEcarts: ls.filter((x) => x.ecart !== 0).length, valeurEcarts: money.sum(ls.map((x) => x.valeur)),
      }], so(session));
    }
    return out.map(({ boutique, designation, reference, coutUnitaire, ...x }) => x); // eslint-disable-line no-unused-vars
  });

  for (const e of ecarts.filter((x) => x.ecart !== 0)) {
    await logAction({ entityType: 'Stock', entityId: e.stock, action: 'INVENTORY', userId, req, oldValue: e.avant, newValue: e.apres, comment: motif });
  }
  res.json({ success: true, message: 'Inventaire enregistré', data: { ecarts, valeurEcarts: money.sum(ecarts.map((e) => e.valeur)) } });
};

// ============================================================
// ✅ GET - Liste des pièces d'une réparation
//     Route : GET /api/stock/pieces/:reparationId
// ============================================================
exports.getPiecesReparation = async (req, res) => {
  try {
    const { reparationId } = req.params;

    const reparation = await Reparation.findById(reparationId)
      .populate({
        path: 'piecesStock.stock',
        populate: [
          { path: 'categorie', select: 'nom' },
          { path: 'objet', select: 'nom' },
          { path: 'typeArticle', select: 'nom' },
          { path: 'marque', select: 'nom' },
          { path: 'modele', select: 'nom' },
          { path: 'qualite', select: 'nom' },
        ],
      })
      .populate('piecesStock.consommePar', 'username firstName lastName')
      .populate('piecesStock.restaurePar', 'username firstName lastName')
      .populate('piecesStock.annulePar', 'username firstName lastName');

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }

    // ✅ Filtrer uniquement les pièces actives (consomme)
    const piecesActives = (reparation.piecesStock || []).filter(
      (p) => p.statut === 'consomme'
    );

    res.json({
      success: true,
      data: {
        numero: reparation.numero,
        pieces: reparation.piecesStock || [],
        piecesActives,
        totalActif: piecesActives.reduce((sum, p) => sum + (p.quantite || 0), 0),
      },
    });
  } catch (error) {
    logger.error('Erreur getPiecesReparation:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================================
// DELETE - Retirer la ligne de stock
// ============================================================
exports.delete = async (req, res) => {
  try {
    const stock = await Stock.findById(req.params.id);
    if (!stock) return res.status(404).json({ success: false, message: 'Introuvable' });

    await Stock.deleteOne({ _id: stock._id });
    logger.info(`Stock supprimé: ${stock._id} par ${req.user.username}`);
    res.json({ success: true, message: 'Ligne supprimée' });
  } catch (error) {
    logger.error('Erreur delete stock:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};

// ============================================================
// GET - Historique des mouvements d'un stock
// ============================================================
exports.getMouvements = async (req, res) => {
  try {
    const mouvements = await MouvementStock.find({ stock: req.params.id })
      .populate('createdBy', 'username firstName lastName')
      .populate('reparationId', 'numero')
      .sort({ createdAt: -1 })
      .limit(100);

    res.json({ success: true, data: mouvements });
  } catch (error) {
    logger.error('Erreur getMouvements:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};
// ============================================================
// ✅ GET /stock/reference/apercu?typeArticle=  → prochaine référence automatique (sans la réserver)
// ============================================================
exports.apercuReference = async (req, res) => {
  if (!req.query.typeArticle || !mongoose.isValidObjectId(req.query.typeArticle)) {
    return res.json({ success: true, data: { reference: null } });
  }
  // ✅ Plus grande référence de la société (toutes boutiques) + 1, au format de la société (1122 → 1123, ou CHA-0045)
  const organisation = new mongoose.Types.ObjectId(String(getTenant()?.organisation));
  const data = await require('../services/referenceArticle').apercuReference(Stock, { organisation, typeArticle: req.query.typeArticle });
  res.json({ success: true, data });
};

// ============================================================
// ✅ §2.2 lot 3 — Code-barres généré (EAN-13 interne 200…) et étiquettes
// ============================================================
// POST /stock/code-barres/generer → un nouveau code libre (pour remplir le formulaire)
exports.genererCodeBarre = async (req, res) => {
  const { genererCodeBarre } = require('../services/codeBarreArticle');
  const organisation = new mongoose.Types.ObjectId(String(getTenant()?.organisation));
  res.json({ success: true, data: { code: await genererCodeBarre(Stock, organisation) } });
};

// POST /stock/code-barres/completer { ids } → code généré pour les articles qui n'en ont pas (avant impression d'étiquettes)
exports.completerCodesBarres = async (req, res) => {
  const { genererCodeBarre } = require('../services/codeBarreArticle');
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((id) => mongoose.isValidObjectId(id)).slice(0, 500);
  if (!ids.length) throw new AppError('Aucun article');
  const stocks = await Stock.find({ _id: { $in: ids } });
  let generes = 0;
  for (const st of stocks) {
    if (st.code) continue;
    st.code = await genererCodeBarre(Stock, st.organisation);
    await st.save();
    generes += 1;
    await logAction({ entityType: 'Stock', entityId: st._id, action: 'UPDATE', userId: req.user._id, req, comment: `Code-barres généré : ${st.code}` }).catch(() => {});
  }
  const data = await populateStock(Stock.find({ _id: { $in: ids } }));
  res.json({ success: true, message: generes ? `${generes} code(s)-barres généré(s)` : 'Tous les articles avaient déjà un code-barres', generes, data });
};

// ============================================================
// ✅ §2.8 GET /stock/tva/categorie?catalogue=&typeArticle=  → taux de la catégorie (ou null : non renseigné)
// ============================================================
exports.tvaCategorie = async (req, res) => {
  const tva = require('../services/tvaArticle');
  const ctx = await tva.chargerContexte(getTenant()?.organisation);
  const ok = (v) => (v && mongoose.isValidObjectId(v) ? v : null);
  const r = tva.tauxCategorie({ catalogue: ok(req.query.catalogue), typeArticle: ok(req.query.typeArticle) }, ctx);
  res.json({ success: true, data: r });
};

// ============================================================
// ✅ 2026-12-28 : changer l'usage de plusieurs articles d'un coup (pièce atelier, produit de
//   vente, les deux). Les appareils d'occasion ne changent jamais d'usage. Historique par article.
// ============================================================
exports.changerUsageMasse = async (req, res) => {
  const usage = String(req.body?.usage || '');
  if (!['reparation', 'vente', 'mixte'].includes(usage)) throw new AppError('Usage invalide : pièce atelier, produit de vente ou les deux');
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) throw new AppError('Aucun article choisi');
  if (ids.length > 2000) throw new AppError('2000 articles au plus à la fois');
  const articles = await Stock.find({ _id: { $in: ids } }).select('usage designation').lean();
  let modifies = 0; let occasion = 0; let deja = 0;
  for (const a of articles) {
    if (a.usage === 'occasion') { occasion += 1; continue; }
    const avant = a.usage || 'reparation';
    if (avant === usage) { deja += 1; continue; }
    await Stock.updateOne({ _id: a._id }, { $set: { usage } });
    modifies += 1;
    await logAction({ entityType: 'Stock', entityId: a._id, action: 'UPDATE', userId: req.user._id, req, changes: { usage: { old: avant, new: usage } }, comment: 'Usage changé (plusieurs articles à la fois)' }).catch(() => {});
  }
  const libelle = { reparation: 'pièce atelier', vente: 'produit de vente', mixte: 'les deux' }[usage];
  res.json({
    success: true,
    message: `${modifies} article(s) passé(s) en « ${libelle} »${deja ? ` · ${deja} l'étai(en)t déjà` : ''}${occasion ? ` · ${occasion} appareil(s) d'occasion laissé(s) tels quels` : ''}`,
    data: { modifies, deja, occasion, introuvables: ids.length - articles.length },
  });
};
