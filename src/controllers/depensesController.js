const mongoose = require('mongoose');
const Famille = require('../models/Famille');
const Categorie = require('../models/Categorie');
const { categoriesOccasion, categorieOccasion } = require('../utils/categoriesOccasion');
const path = require('path');
const fs = require('fs');
const Depense = require('../models/Depense');
const Stock = require('../models/Stock');
const logger = require('../config/logger');
const { logAction } = require('../services/historyService');
const { withTransaction, so } = require('../services/transaction');
const { getParametres } = require('../services/atelierService');
const valorisation = require('../services/valorisationService');
const { AppError } = require('../utils/appError');
const achats = require('../services/achatService');
const { filtreAffectation, affectationDe, LIBELLES } = require('../utils/affectationDepense');

const TYPES = ['REPARATION', 'DIVERSE', 'ACHAT', 'OCCASION'];
// ✅ Dépenses créées par la vente occasion (achat / frais d'un appareil) : gérées là-bas
const assertPasOccasionAuto = (d) => {
  if (d?.type === 'OCCASION' && ['ACHAT_APPAREIL', 'FRAIS_APPAREIL'].includes(d.occasion?.categorie)) {
    throw new AppError("Dépense liée à un appareil d'occasion : modifiez-la depuis « Vente occasion » (appareil ou vente)", 409, 'DEPENSE_OCCASION');
  }
};
const UPLOAD_DIR = path.join(__dirname, '../../uploads/depenses');

// ============================================================
// HELPERS
// ============================================================
const buildDateFilter = (dateDebut, dateFin) => {
  if (!dateDebut && !dateFin) return null;
  const f = {};
  if (dateDebut) f.$gte = new Date(dateDebut);
  if (dateFin) {
    const end = new Date(dateFin);
    end.setHours(23, 59, 59, 999);
    f.$lte = end;
  }
  return f;
};

/** portee = 'administrative' (boutique null) | 'boutiques' (rattachées) | '' (toutes visibles) */
const porteeFilter = (portee) => {
  if (portee === 'administrative') return { boutique: null };
  if (portee === 'boutiques') return { boutique: { $ne: null } };
  return {};
};

// ✅ TVA d'une ligne d'achat (0 à 100 %) et mode de saisie des prix (HT / TTC)
const tauxTVA = (v) => {
  const t = Number(v ?? 0);
  if (!(t >= 0 && t <= 100)) throw new AppError('Taux de TVA invalide sur une ligne');
  return t;
};
const prixSaisis = (v) => {
  if (v === undefined || v === null || v === '') return 'HT';
  if (!['HT', 'TTC'].includes(v)) throw new AppError('Prix saisis : HT ou TTC');
  return v;
};

/** ✅ Comme une facture de vente : timbre fiscal, échéance, conditions de paiement (seulement les champs reçus). */
const champsFactureAchat = (body) => {
  const out = {};
  if (body.timbreFiscal !== undefined) {
    const t = body.timbreFiscal === '' || body.timbreFiscal === null ? 0 : Number(body.timbreFiscal);
    if (!(t >= 0) || t > 1000) throw new AppError('Timbre fiscal invalide');
    out.timbreFiscal = Math.round(t * 1000) / 1000;
  }
  if (body.dateEcheance !== undefined) out.dateEcheance = body.dateEcheance ? new Date(body.dateEcheance) : null;
  if (body.conditionsPaiement !== undefined) out.conditionsPaiement = String(body.conditionsPaiement || '').trim();
  // ✅ 2026-12-28 : destination de l'achat (produits de vente / pièces atelier / les deux)
  if (body.destination !== undefined) out.destination = require('../utils/destinationAchat').lireDestination(body.destination);
  // ✅ Acompte / traite / chèque saisi avec la facture (créé à la validation)
  if (body.reglementSaisi !== undefined) {
    const r = body.reglementSaisi;
    if (!r || !r.mode) out.reglementSaisi = { montant: null, mode: null };
    else {
      if (!['ESPECES', 'CHEQUE', 'TRAITE', 'VIREMENT', 'CARTE'].includes(r.mode)) throw new AppError("Mode de l'acompte invalide");
      const m = r.montant === null || r.montant === undefined || r.montant === '' ? null : Number(r.montant);
      if (m !== null && !(m > 0)) throw new AppError("Montant de l'acompte invalide");
      out.reglementSaisi = {
        montant: m === null ? null : Math.round(m * 1000) / 1000, mode: r.mode, reference: String(r.reference || '').trim(),
        banque: String(r.banque || '').trim(), compteBancaire: String(r.compteBancaire || '').trim(),
        dateEcheance: r.dateEcheance ? new Date(r.dateEcheance) : null, nonRemis: r.nonRemis === true,
      };
    }
  }
  return out;
};

/** Remise globale d'une facture d'achat : { remiseGlobaleType, remiseGlobaleValeur } reçus. */
const remiseGlobale = (body) => {
  const out = {};
  if (body.remiseGlobaleType !== undefined) out.remiseGlobaleType = body.remiseGlobaleType === 'montant' ? 'montant' : 'pct';
  if (body.remiseGlobaleValeur !== undefined) {
    const v = Number(body.remiseGlobaleValeur) || 0;
    const t = out.remiseGlobaleType || body.remiseGlobaleType;
    if (!(v >= 0) || (t !== 'montant' && v > 100)) throw new AppError('Remise globale invalide');
    out.remiseGlobaleValeur = v;
  }
  return out;
};

/** Normalise les lignes d'une facture d'achat (montants recalculés par le modèle). */
const parseLignes = async (lignes) => {
  if (!Array.isArray(lignes) || lignes.length === 0) {
    throw new AppError("Une facture d'achat doit contenir au moins une ligne");
  }
  const out = [];
  for (const l of lignes) {
    const quantite = Number(l.quantite);
    const prixUnitaire = Number(l.prixUnitaire);
    if (!(quantite > 0)) throw new AppError('Quantité invalide sur une ligne');
    if (!(prixUnitaire >= 0)) throw new AppError('Prix unitaire invalide sur une ligne');
    let designation = String(l.designation || '').trim();
    if (l.stock) {
      const st = await Stock.findById(l.stock).populate('typeArticle marque modele qualite', 'nom').lean();
      if (!st) throw new AppError('Article introuvable sur une ligne');
      if (!designation) designation = Stock.nomDe(st);
    } else if (!designation) {
      throw new AppError('Désignation obligatoire pour une ligne libre');
    }
    out.push({
      stock: l.stock || null, designation, quantite, prixUnitaire,
      remise: l.remiseType === 'pct' ? 0 : Number(l.remise) || 0, fraisImputables: Number(l.fraisImputables) || 0,
      remiseType: l.remiseType === 'pct' ? 'pct' : 'montant',
      remisePct: l.remiseType === 'pct' ? Math.min(100, Math.max(0, Number(l.remisePct) || 0)) : 0,
      tauxTVA: tauxTVA(l.tauxTVA),
      prixSaisis: l.prixSaisis ? prixSaisis(l.prixSaisis) : null,
    });
  }
  return out;
};

/** "achats" donne accès aux factures d'achat ; les autres dépenses exigent "depenses". */
const assertTypePermission = (req, type) => {
  const u = req.user;
  if (['ADMIN', 'SUPER_ADMIN'].includes(u.role)) return;
  const perms = u.permissions || [];
  const ok = type === 'ACHAT' ? perms.includes('achats') || perms.includes('depenses') : perms.includes('depenses');
  if (!ok) throw new AppError('Accès refusé pour ce type de dépense', 403);
};

const populateDepense = (q) => q
  .populate('createdBy', 'username firstName lastName')
  .populate('valideePar', 'username firstName lastName')
  .populate('annuleePar', 'username firstName lastName')
  .populate('fournisseurRef', 'nom telephone adresse matriculeFiscal email') // ✅ impression de la facture d'achat
  .populate('famille', 'nom')
  .populate('categorie', 'nom')
  .populate('reparation', 'numero dateLivraison dateCloture')
  .populate('occasion.categorieVente', 'nom');

// ============================================================
// GET - Liste des dépenses avec filtres
// ============================================================
// ✅ Famille de la dépense : doit appartenir à la société (référentiel filtré par le tenant)
/** ✅ Catégorie de vente occasion (VENTE GSM OCCASION, VENTE PC OCCASION…) d'une dépense occasion. */
const checkCategorieOccasion = async (id) => {
  if (!id) throw new AppError('Choisissez la catégorie : vente GSM occasion ou vente PC occasion');
  if (!mongoose.isValidObjectId(id)) throw new AppError('Catégorie occasion invalide');
  const c = await categorieOccasion(id);
  if (!c) throw new AppError('Catégorie occasion invalide');
  return c._id;
};

/**
 * ✅ Dépense directe : dossier de réparation concerné (de la boutique courante, filtrée
 * par le tenant). Renvoie { reparation, categorie, famille, boutique } repris du dossier.
 */
const checkReparation = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Dossier de réparation invalide');
  const Reparation = require('../models/Reparation');
  const r = await Reparation.findOne({ _id: id, isDeleted: { $ne: true } })
    .select('numero categorie boutique')
    .populate('categorie', 'famille')
    .lean();
  if (!r) throw new AppError('Dossier de réparation introuvable dans cette boutique', 404);
  return { reparation: r._id, categorie: r.categorie?._id || null, famille: r.categorie?.famille || null, boutique: r.boutique };
};

/** Applique (ou retire) le rattachement d'une dépense REPARATION à un dossier. */
const appliquerReparation = async (cible, id) => {
  if (!id) { cible.reparation = null; cible.categorie = null; return; }
  const l = await checkReparation(id);
  // La dépense reste dans sa boutique (caisse) : le dossier doit être de la même boutique
  if (cible.boutique && l.boutique && String(cible.boutique) !== String(l.boutique)) {
    throw new AppError("Ce dossier appartient à une autre boutique que la dépense", 409);
  }
  cible.reparation = l.reparation;
  cible.categorie = l.categorie;
  cible.famille = l.famille;
  cible.boutique = l.boutique;
};

const checkFamille = async (id) => {
  if (!id) return null;
  if (!mongoose.isValidObjectId(id)) throw new AppError('Famille invalide');
  const f = await Famille.findById(id).select('_id').lean();
  if (!f) throw new AppError('Famille introuvable');
  return f._id;
};

// ✅ Catégories de la vente occasion (vente GSM occasion, vente PC occasion…) : choix d'une dépense / prime
exports.categoriesOccasion = async (req, res) => {
  const cats = await categoriesOccasion('nom');
  res.json({ success: true, data: cats });
};

exports.getAll = async (req, res) => {
  try {
    const { type, statut, fournisseurRef, dateDebut, dateFin, search, page = 1 } = req.query;

    const query = { isDeleted: false, ...porteeFilter(req.query.portee) };
    if (type) query.type = type;
    if (statut) query.statut = statut;
    if (fournisseurRef) query.fournisseurRef = fournisseurRef;
    if (req.query.famille === 'generale') query.famille = null;
    else if (req.query.famille && mongoose.isValidObjectId(req.query.famille)) query.famille = req.query.famille;
    // ✅ Directes / générales, ou les dépenses d'un dossier
    if (req.query.reparation && mongoose.isValidObjectId(req.query.reparation)) query.reparation = req.query.reparation;
    else if (req.query.nature === 'directe') query.reparation = { $ne: null };
    else if (req.query.nature === 'generale') query.reparation = null;

    // ✅ Activité (Atelier / Commerce / Charges communes), catégorie, boutique
    if (['ATELIER', 'COMMERCE', 'COMMUNE'].includes(req.query.affectation)) {
      const fa = filtreAffectation(req.query.affectation);
      query.affectation = fa.affectation;
      if (fa.type && !query.type) query.type = fa.type;
      else if (fa.type && query.type === 'OCCASION') query.type = '__aucun__';
    }
    if (req.query.categorieDiverse) query.categorieDiverse = String(req.query.categorieDiverse);
    if (req.query.boutique && mongoose.isValidObjectId(req.query.boutique)) query.boutique = new mongoose.Types.ObjectId(String(req.query.boutique));

    const dates = buildDateFilter(dateDebut, dateFin);
    if (dates) query.dateDepense = dates;
    // ✅ Vente occasion : une catégorie (GSM / PC occasion)
    if (req.query.categorieVente && mongoose.isValidObjectId(req.query.categorieVente)) {
      query['occasion.categorieVente'] = new mongoose.Types.ObjectId(String(req.query.categorieVente));
    }

    if (search) {
      const s = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [
        { numero: { $regex: s, $options: 'i' } },
        { fournisseur: { $regex: s, $options: 'i' } },
        { factureNumero: { $regex: s, $options: 'i' } },
        { designation: { $regex: s, $options: 'i' } },
        { motifDiverse: { $regex: s, $options: 'i' } },
        { 'lignes.designation': { $regex: s, $options: 'i' } },
      ];
      // ✅ Référence / code-barres de l'article (retrouver la facture d'achat d'un article)
      const parRef = await require('../models/Stock').find({ $or: [{ reference: { $regex: s, $options: 'i' } }, { code: { $regex: s, $options: 'i' } }] })
        .select('_id').limit(200).lean();
      if (parRef.length) query.$or.push({ 'lignes.stock': { $in: parRef.map((x) => x._id) } });
    }

    // limit=all (ou 0) → toutes les dépenses
    const all = String(req.query.limit) === 'all' || String(req.query.limit) === '0';
    const limit = all ? 0 : Math.max(1, parseInt(req.query.limit, 10) || 100);
    const skip = all ? 0 : (Math.max(1, parseInt(page, 10) || 1) - 1) * limit;

    const [depenses, total] = await Promise.all([
      populateDepense(Depense.find(query))
        .sort({ dateDepense: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Depense.countDocuments(query),
    ]);

    // ✅ Factures d'achat : articles avec référence + désignation (colonne de la liste)
    let data = depenses;
    if (query.type === 'ACHAT' && depenses.length) {
      const Stock = require('../models/Stock');
      const ids = depenses.flatMap((d) => (d.lignes || []).map((l) => l.stock?._id || l.stock).filter(Boolean));
      const refs = await Stock.find({ _id: { $in: ids } }).select('reference code').lean();
      const refDe = new Map(refs.map((x) => [String(x._id), x.reference || x.code || '']));
      data = depenses.map((d) => {
        const o = d.toObject ? d.toObject() : d;
        return { ...o, articles: (o.lignes || []).map((l) => ({ reference: (l.stock && refDe.get(String(l.stock?._id || l.stock))) || '', designation: l.designation, quantite: l.quantite })) };
      });
    }
    res.json({
      success: true,
      data,
      pagination: { total, page: all ? 1 : parseInt(page, 10) || 1, pages: all ? 1 : Math.ceil(total / limit) },
    });
  } catch (error) {
    logger.error('Erreur getAll depenses:', error);
    res.status(500).json({ success: false, message: 'Erreur lors du chargement' });
  }
};

exports.getOne = async (req, res) => {
  const d = await populateDepense(Depense.findById(req.params.id)).populate('lignes.stock', 'code reference quantite cmp');
  if (!d || d.isDeleted) throw new AppError('Dépense non trouvée', 404);
  res.json({ success: true, data: d });
};

// ============================================================
// GET - Stats dépenses (KPI) — hors brouillons et annulées
// ============================================================
exports.getStats = async (req, res) => {
  try {
    const { dateDebut, dateFin } = req.query;
    const match = { isDeleted: false, statut: { $nin: ['annulee', 'brouillon'] }, ...porteeFilter(req.query.portee) };
    const dates = buildDateFilter(dateDebut, dateFin);
    if (dates) match.dateDepense = dates;

    const agg = await Depense.aggregate([
      { $match: match },
      { $group: { _id: '$type', total: { $sum: '$montant' }, count: { $sum: 1 } } },
    ]);
    const pick = (t) => {
      const x = agg.find((a) => a._id === t) || { total: 0, count: 0 };
      return { total: Math.round(x.total * 1000) / 1000, count: x.count };
    };
    const reparation = pick('REPARATION');
    const diverse = pick('DIVERSE');
    const achat = pick('ACHAT');
    const occasion = pick('OCCASION');
    // ✅ Vente occasion : détail par catégorie (vente GSM occasion / vente PC occasion)
    const parCat = await Depense.aggregate([
      { $match: { ...match, type: 'OCCASION' } },
      { $group: { _id: '$occasion.categorieVente', total: { $sum: '$montant' }, count: { $sum: 1 } } },
    ]);
    const noms = new Map((await Categorie.find({ _id: { $in: parCat.map((x) => x._id).filter(Boolean) } }).select('nom').lean())
      .map((c) => [String(c._id), c.nom]));
    occasion.categories = parCat
      .map((x) => ({ categorie: x._id || null, nom: x._id ? noms.get(String(x._id)) || 'Catégorie supprimée' : 'Non précisée', total: Math.round(x.total * 1000) / 1000, count: x.count }))
      .sort((a, b) => b.total - a.total);

    // ✅ Par activité : dépenses d'exploitation seulement. Factures d'achat : lignes HORS stock
    //    (les marchandises entrent en stock et comptent au coût des articles vendus).
    const r3 = (n) => Math.round(n * 1000) / 1000;
    const [simples, achatsHS] = await Promise.all([
      Depense.aggregate([
        { $match: { ...match, type: { $in: ['REPARATION', 'DIVERSE'] } } },
        { $group: { _id: { $ifNull: ['$affectation', 'ATELIER'] }, total: { $sum: '$montant' }, count: { $sum: 1 } } },
      ]),
      Depense.aggregate([
        { $match: { ...match, type: 'ACHAT', statut: 'validee' } },
        { $unwind: '$lignes' },
        { $match: { 'lignes.stock': null } },
        { $group: { _id: { a: { $ifNull: ['$affectation', 'ATELIER'] }, d: '$_id' }, total: { $sum: { $ifNull: ['$lignes.coutHT', { $ifNull: ['$lignes.montant', 0] }] } } } },
        { $group: { _id: '$_id.a', total: { $sum: '$total' }, count: { $sum: 1 } } },
      ]),
    ]);
    const parAffectation = {};
    for (const a of ['ATELIER', 'COMMERCE', 'COMMUNE']) {
      const x = simples.find((y) => y._id === a) || { total: 0, count: 0 };
      const y = achatsHS.find((z) => z._id === a) || { total: 0, count: 0 };
      parAffectation[a] = { libelle: LIBELLES[a], total: r3(x.total + y.total), count: x.count + y.count };
    }

    res.json({
      success: true,
      data: {
        parAffectation,
        total: Math.round((reparation.total + diverse.total + achat.total + occasion.total) * 1000) / 1000,
        count: reparation.count + diverse.count + achat.count + occasion.count,
        reparation,
        diverse,
        achat,
        occasion,
      },
    });
  } catch (error) {
    logger.error('Erreur getStats depenses:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};

// ============================================================
// POST - Créer une dépense (ou une facture d'achat en brouillon)
// ============================================================
exports.create = async (req, res) => {
  const {
    type, montant, categorieDiverse, motifDiverse, fournisseur, fournisseurRef,
    factureNumero, dateDepense, modePaiement, observation, lignes, famille,
  } = req.body;

  if (!type || !TYPES.includes(type)) throw new AppError('Type invalide');
  assertTypePermission(req, type);
  if (type !== 'ACHAT' && (montant === undefined || montant === null || Number(montant) < 0)) {
    throw new AppError('Montant invalide');
  }

  // ✅ Dépense administrative (globale) : admin, en vue « Toutes les boutiques »
  const administrative = req.body.administrative === true || req.body.administrative === 'true';
  if (administrative) {
    if (type === 'ACHAT') throw new AppError("Une facture d'achat doit être rattachée à une boutique (stock)");
    if (req.user.role !== 'ADMIN') throw new AppError('Dépense administrative réservée à l\'administrateur', 403);
  }

  const doc = {
    type,
    montant: type === 'ACHAT' ? 0 : Number(montant),
    categorieDiverse: type === 'DIVERSE' ? (categorieDiverse || '') : '',
    motifDiverse: type === 'DIVERSE' ? (motifDiverse || '') : '',
    fournisseur: fournisseur || '',
    fournisseurRef: fournisseurRef || null,
    factureNumero: factureNumero || '',
    designation: String(req.body.designation || '').trim(),
    dateDepense: dateDepense ? new Date(dateDepense) : new Date(),
    modePaiement: modePaiement || 'ESPECES',
    observation: observation || '',
    famille: await checkFamille(famille),
    // ✅ Activité ; règles et défaut appliqués par le modèle (une dépense Réparation = Atelier)
    affectation: req.body.affectation || null,
    createdBy: req.user.id,
  };
  if (type === 'OCCASION') {
    doc.occasion = { categorie: 'GENERALE', categorieVente: await checkCategorieOccasion(req.body.categorieVente) };
    doc.famille = null; // hors bénéfice des réparations
    if (!doc.designation) throw new AppError('Indiquez la dépense (ex. publicité, transport)');
  }
  if (type === 'ACHAT') {
    doc.lignes = await parseLignes(lignes);
    doc.prixSaisis = prixSaisis(req.body.prixSaisis);
    Object.assign(doc, remiseGlobale(req.body));
    // ✅ À crédit : payée plus tard par des règlements fournisseur (dette)
    doc.paiementDiffere = req.body.paiementDiffere === true || req.body.paiementDiffere === 'true';
    Object.assign(doc, champsFactureAchat(req.body));
  }
  // Boutique choisie dans le formulaire (vue globale) — contrôlée par le plugin tenant
  if (!administrative && req.body.boutique) doc.boutique = req.body.boutique;
  // ✅ Dépense directe : rattachée à un dossier (famille, catégorie et boutique du dossier)
  if (req.body.reparation) {
    if (type !== 'REPARATION') throw new AppError('Seule une dépense « Réparation » se rattache à un dossier');
    if (administrative) throw new AppError("Une dépense directe se saisit dans la boutique du dossier, pas en dépense administrative");
    await appliquerReparation(doc, req.body.reparation);
  }

  const depense = new Depense(doc);
  if (administrative) depense.$locals.tenantGlobal = true;
  await depense.save();
  await logAction({ entityType: 'Depense', entityId: depense._id, action: 'CREATE', userId: req.user._id, req });
  logger.info(`Dépense créée: ${depense.numero} (${type}, ${depense.montant} DT) par ${req.user.username}`);

  res.status(201).json({ success: true, message: 'Dépense créée avec succès', data: depense });
};

// ============================================================
// PUT - Modifier une dépense (facture d'achat : brouillon uniquement)
// ============================================================
exports.update = async (req, res) => {
  const depense = await Depense.findById(req.params.id);
  if (!depense || depense.isDeleted) throw new AppError('Dépense non trouvée', 404);
  assertTypePermission(req, depense.type);
  assertPasOccasionAuto(depense);
  if (depense.statut === 'annulee') throw new AppError('Dépense annulée : modification impossible', 409);
  if (depense.type === 'ACHAT' && depense.statut !== 'brouillon') {
    throw new AppError("Facture d'achat validée : utilisez l'annulation (contre-écriture)", 409);
  }

  const affectationAvant = affectationDe(depense);
  const familleAvant = depense.famille || null;
  const allowed = [
    'categorieDiverse', 'motifDiverse', 'fournisseur', 'fournisseurRef',
    'factureNumero', 'designation', 'dateDepense', 'modePaiement', 'observation',
  ];
  if (req.body.famille !== undefined) depense.famille = await checkFamille(req.body.famille);
  // ✅ Rattachement à un dossier (dépense directe) : la famille suit le dossier
  if (req.body.reparation !== undefined) {
    if (req.body.reparation && depense.type !== 'REPARATION') throw new AppError('Seule une dépense « Réparation » se rattache à un dossier');
    if (req.body.reparation && !depense.boutique) throw new AppError('Dépense administrative : elle ne se rattache pas à un dossier');
    await appliquerReparation(depense, req.body.reparation || null);
  } else if (depense.reparation && req.body.famille !== undefined) {
    await appliquerReparation(depense, depense.reparation);
  }
  if (depense.type !== 'ACHAT') allowed.push('montant');
  if (req.body.affectation !== undefined) depense.affectation = req.body.affectation || null;
  if (depense.type === 'OCCASION' && req.body.categorieVente !== undefined) {
    depense.set('occasion.categorieVente', await checkCategorieOccasion(req.body.categorieVente));
  }
  const before = { ...depense.toObject(), affectation: affectationAvant, famille: familleAvant };
  allowed.forEach((k) => { if (req.body[k] !== undefined) depense[k] = req.body[k]; });
  if (depense.type === 'ACHAT' && req.body.lignes !== undefined) {
    // ✅ Lignes d'un bon de réception : lien et quantité conservés (stock déjà entré)
    depense.lignes = achats.preserverLignesReception(depense.lignes, await parseLignes(req.body.lignes), req.body.lignes);
  }
  if (depense.type === 'ACHAT' && req.body.paiementDiffere !== undefined) {
    depense.paiementDiffere = req.body.paiementDiffere === true || req.body.paiementDiffere === 'true';
    // ✅ Avances déjà payées sur les bons de livraison repris : la facture reste « à crédit »
    if (!depense.paiementDiffere && Number(depense.montantRegle) > 0) {
      throw new AppError(`Des avances (${depense.montantRegle} DT) sont déjà payées sur cette facture : gardez le mode « À crédit », le reste se paie avec « Marquer payée »`, 409);
    }
  }
  if (depense.type === 'ACHAT' && req.body.prixSaisis !== undefined) depense.prixSaisis = prixSaisis(req.body.prixSaisis);
  if (depense.type === 'ACHAT') depense.set(champsFactureAchat(req.body));
  if (depense.type === 'ACHAT') depense.set(remiseGlobale(req.body));

  await depense.save();
  await logAction({
    entityType: 'Depense', entityId: depense._id, action: 'UPDATE', userId: req.user._id, req,
    oldValue: { montant: before.montant }, newValue: { montant: depense.montant },
    changes: changementsDepense(before, depense),
    comment: commentaireAffectation(before.affectation, affectationDe(depense)),
  });
  res.json({ success: true, message: 'Dépense modifiée', data: depense });
};

// ✅ Champs suivis dans l'historique d'une dépense (qui a changé quoi, ancien → nouveau)
const CHAMPS_SUIVIS = ['montant', 'affectation', 'famille', 'reparation', 'dateDepense', 'categorieDiverse', 'designation', 'modePaiement'];
const changementsDepense = (avant, apres) => {
  const out = {};
  for (const k of CHAMPS_SUIVIS) {
    const a = k === 'affectation' ? avant.affectation : avant[k];
    const b = k === 'affectation' ? affectationDe(apres) : apres[k];
    const sa = a instanceof Date ? a.toISOString() : a == null || a === '' ? null : String(a);
    const sb = b instanceof Date ? b.toISOString() : b == null || b === '' ? null : String(b);
    if (sa !== sb) out[k] = { old: a ?? null, new: b ?? null };
  }
  return Object.keys(out).length ? out : null;
};
const commentaireAffectation = (a, b) => (a !== b
  ? `Affectation : ${LIBELLES[a] || 'aucune'} → ${LIBELLES[b] || 'aucune'}`
  : null);

// ============================================================
// PUT - Changer seulement l'affectation (Atelier / Commerce / Charges communes)
// Possible aussi sur une facture d'achat validée : rien ne change dans le stock ni
// dans la caisse, seulement l'activité qui supporte la dépense. Tracé à l'historique.
// ============================================================
exports.changerAffectation = async (req, res) => {
  const depense = await Depense.findById(req.params.id);
  if (!depense || depense.isDeleted) throw new AppError('Dépense non trouvée', 404);
  assertTypePermission(req, depense.type);
  if (depense.type === 'OCCASION') throw new AppError('Les dépenses de la vente occasion n\'ont pas d\'affectation', 409);
  if (depense.statut === 'annulee') throw new AppError('Dépense annulée : modification impossible', 409);
  const before = { ...depense.toObject(), affectation: affectationDe(depense), famille: depense.famille || null };
  depense.affectation = req.body.affectation || null;
  if (req.body.famille !== undefined) depense.famille = await checkFamille(req.body.famille);
  await depense.save();
  const changes = changementsDepense(before, depense);
  if (changes) {
    await logAction({
      entityType: 'Depense', entityId: depense._id, action: 'UPDATE', userId: req.user._id, req,
      changes, comment: commentaireAffectation(before.affectation, affectationDe(depense)) || 'Famille modifiée',
    });
  }
  res.json({ success: true, message: 'Affectation modifiée', data: depense });
};

// ============================================================
// POST - Valider une facture d'achat → entrées de stock + CMP/lots
// ============================================================
/**
 * ✅ §3.4 Doublon de facture d'achat : même fournisseur ET (même n° de facture, ou même jour et même montant)
 * parmi les factures déjà validées. Retourne la facture existante ou null.
 */
const doublonAchat = async (dep) => {
  const quiFournisseur = dep.fournisseurRef ? { fournisseurRef: dep.fournisseurRef } : dep.fournisseur ? { fournisseur: dep.fournisseur } : null;
  if (!quiFournisseur) return null;
  const autres = await Depense.find({ ...quiFournisseur, type: 'ACHAT', statut: 'validee', isDeleted: false, _id: { $ne: dep._id } })
    .select('numero factureNumero dateDepense montant').sort({ dateDepense: -1 }).limit(500).lean();
  const num = String(dep.factureNumero || '').trim().toLowerCase();
  const jour = (d) => new Date(d).toISOString().slice(0, 10);
  return autres.find((x) => (num && String(x.factureNumero || '').trim().toLowerCase() === num)
    || (jour(x.dateDepense) === jour(dep.dateDepense) && Math.abs(Number(x.montant) - Number(dep.montant)) < 0.0005)) || null;
};

exports.validate = async (req, res) => {
  const userId = req.user._id;
  // ✅ §3.4 Alerte doublon (bon déjà saisi) : confirmation explicite pour valider quand même
  if (!req.body?.confirmerDoublon) {
    const dep0 = await Depense.findById(req.params.id).select('type fournisseurRef fournisseur factureNumero dateDepense montant statut').lean();
    if (dep0 && dep0.type === 'ACHAT' && dep0.statut === 'brouillon') {
      const d = await doublonAchat(dep0);
      if (d) {
        return res.status(409).json({
          success: false, code: 'FACTURE_DOUBLON', details: { existante: d._id, numero: d.numero },
          message: `Cette facture ressemble à ${d.numero}${d.factureNumero ? ` (n° fournisseur ${d.factureNumero})` : ''} du ${new Date(d.dateDepense).toLocaleDateString('fr-FR')}, ${d.montant} DT, déjà validée. Est-ce bien une autre facture ?`,
        });
      }
    }
  }
  const result = await withTransaction(async (session) => {
    // ✅ Avances déjà payées : une facture « comptant » les compterait deux fois
    const pre = await Depense.findById(req.params.id).select('type paiementDiffere montantRegle').session(session || null).lean();
    if (pre?.type === 'ACHAT' && !pre.paiementDiffere && Number(pre.montantRegle) > 0) {
      throw new AppError(`Des avances (${pre.montantRegle} DT) sont déjà payées sur cette facture : choisissez le mode « À crédit »`, 409);
    }
    const dep = await Depense.findOneAndUpdate(
      { _id: req.params.id, isDeleted: false, statut: 'brouillon' },
      { $set: { statut: 'validee', valideeLe: new Date(), valideePar: userId } },
      so(session, { new: true })
    );
    if (!dep) {
      const exists = await Depense.findById(req.params.id).select('statut').lean();
      if (!exists) throw new AppError('Dépense non trouvée', 404);
      throw new AppError(`Dépense déjà ${exists.statut}`, 409, 'DEJA_TRAITEE');
    }
    if (dep.paiementDiffere && !dep.fournisseurRef) {
      throw new AppError('Facture à crédit : choisissez le fournisseur dans la liste (sa dette est suivie sur sa fiche)');
    }
    if (dep.reglementSaisi?.mode && !dep.paiementDiffere) throw new AppError('Acompte saisi : la facture doit être « À crédit »');
    if (dep.reglementSaisi?.mode && dep.reglementSaisi.montant !== null && Math.round(dep.reglementSaisi.montant * 1000) > Math.round((Number(dep.montant) - Number(dep.montantRegle || 0)) * 1000)) {
      throw new AppError(`Acompte (${dep.reglementSaisi.montant}) supérieur au reste à payer de la facture (${Math.round((Number(dep.montant) - Number(dep.montantRegle || 0)) * 1000) / 1000})`);
    }
    const params = await getParametres(dep.boutique, session);
    for (const l of dep.lignes || []) {
      if (!l.stock) continue;
      // ✅ Déjà entré par un bon de réception : seulement la correction du coût
      if (l.stockEntre) {
        await valorisation.ajusterCout({
          stockId: l.stock, quantite: l.quantite, ancienCout: l.coutEntre ?? l.coutUnitaireRevient,
          nouveauCout: l.coutUnitaireRevient, params, session,
        });
        continue;
      }
      const st = await Stock.findById(l.stock).select('boutique').session(session || null).lean();
      if (!st || String(st.boutique) !== String(dep.boutique)) {
        throw new AppError(`Ligne "${l.designation}" : article d'une autre boutique ou introuvable`);
      }
      await valorisation.entree({
        stockId: l.stock, quantite: l.quantite, coutUnitaire: l.coutUnitaireRevient, params, session, userId,
        type: 'ENTREE_ACHAT', motif: `Achat ${dep.numero}`, sourceType: 'Depense', sourceId: dep._id,
        lotSource: `ACHAT:${dep._id}:${l._id}`, majDernierCout: true,
      });
    }
    dep.modeStockApplique = params.modeStock;
    await dep.save(so(session));
    return dep;
  });

  await logAction({ entityType: 'Depense', entityId: result._id, action: 'VALIDATE', userId, req, comment: `Facture ${result.numero} validée` });
  // ✅ Acompte / traite / chèque saisi avec la facture → règlement fournisseur affecté à la facture
  const rs = result.reglementSaisi;
  if (result.type === 'ACHAT' && rs?.mode && !rs.reglement) {
    const resteM = Math.round((Number(result.montant) - Number(result.montantRegle || 0)) * 1000);
    const montant = rs.montant === null ? resteM / 1000 : rs.montant;
    if (montant > 0) {
      try {
        const reg = await achats.creerReglement({
          fournisseurRef: result.fournisseurRef, sens: 'PAIEMENT', mode: rs.mode, montant, date: result.dateDepense,
          reference: rs.reference, banque: rs.banque, compteBancaire: rs.compteBancaire, dateEcheance: rs.dateEcheance, nonRemis: rs.nonRemis,
          observation: rs.montant === null ? `Paiement de la facture ${result.numero}` : `Acompte sur la facture ${result.numero}`,
          affectations: [{ depense: result._id, montant }],
        }, userId);
        await Depense.updateOne({ _id: result._id }, { $set: { 'reglementSaisi.reglement': reg._id } });
        await logAction({ entityType: 'Depense', entityId: reg._id, action: 'CREATE', userId, req, comment: `Règlement fournisseur ${reg.numero} (${reg.mode}) : ${reg.montant} DT, avec la facture ${result.numero}` });
        return res.json({ success: true, message: `Facture validée : stock et coûts mis à jour ; ${rs.montant === null ? 'paiement' : 'acompte'} ${reg.numero} de ${reg.montant} DT enregistré`, data: result, reglement: reg });
      } catch (e) {
        return res.json({ success: true, message: `Facture validée, mais le règlement n'a pas pu être enregistré (${e.message}) : payez-la depuis « Ce que je dois »`, data: result, avertissement: true });
      }
    }
  }
  res.json({ success: true, message: 'Facture validée : stock et coûts mis à jour', data: result });
};

// ============================================================
// POST - Annuler une dépense validée (contre-écriture, jamais supprimée)
// ============================================================
exports.annuler = async (req, res) => {
  const userId = req.user._id;
  const motif = String(req.body.motif || '').trim();
  if (!motif) throw new AppError("Le motif d'annulation est obligatoire");
  assertPasOccasionAuto(await Depense.findById(req.params.id).select('type occasion').lean());

  const result = await withTransaction(async (session) => {
    const dep = await Depense.findOneAndUpdate(
      { _id: req.params.id, isDeleted: false, statut: 'validee' },
      { $set: { statut: 'annulee', annuleeLe: new Date(), annuleePar: userId, motifAnnulation: motif } },
      so(session, { new: true })
    );
    if (!dep) throw new AppError('Seule une dépense validée peut être annulée', 409);
    if (dep.type === 'ACHAT') await achats.assertFactureAnnulable(dep);
    if (dep.type === 'ACHAT') {
      const params = await getParametres(dep.boutique, session);
      const physique = (dep.modeStockApplique || params.modeStock) !== 'desactive';
      for (const l of dep.lignes || []) {
        if (!l.stock) continue;
        // ✅ Ligne d'un bon de réception : la marchandise reste (réception valide), seul le coût revient
        if (l.stockEntre) {
          await valorisation.ajusterCout({
            stockId: l.stock, quantite: l.quantite, ancienCout: l.coutUnitaireRevient,
            nouveauCout: l.coutEntre ?? l.coutUnitaireRevient, params, session, majDernierCout: false,
          });
          continue;
        }
        await valorisation.annulerEntree({
          stockId: l.stock, quantite: l.quantite, coutUnitaire: l.coutUnitaireRevient, params, physique,
          session, userId, motif: `Annulation achat ${dep.numero} : ${motif}`, sourceType: 'Depense',
          sourceId: dep._id, lotSource: `ACHAT:${dep._id}:${l._id}`,
        });
      }
      // ✅ Ses bons de réception redeviennent « à facturer »
      await achats.libererReceptions(dep._id, session);
    }
    return dep;
  });

  await logAction({ entityType: 'Depense', entityId: result._id, action: 'CANCEL', userId, req, comment: motif });
  res.json({ success: true, message: 'Dépense annulée (contre-écriture enregistrée)', data: result });
};

// ============================================================
// DELETE - Soft delete (factures d'achat : brouillon uniquement)
// ============================================================
exports.delete = async (req, res) => {
  const depense = await Depense.findById(req.params.id);
  if (!depense || depense.isDeleted) throw new AppError('Dépense non trouvée', 404);
  assertTypePermission(req, depense.type);
  assertPasOccasionAuto(depense);
  if (depense.type === 'ACHAT' && depense.statut === 'validee') {
    throw new AppError("Facture d'achat validée : utilisez l'annulation", 409);
  }
  depense.isDeleted = true;
  await depense.save();
  if (depense.type === 'ACHAT') await achats.libererReceptions(depense._id); // ✅ réceptions de nouveau à facturer
  await logAction({ entityType: 'Depense', entityId: depense._id, action: 'DELETE', userId: req.user._id, req });
  logger.info(`Dépense supprimée: ${depense.numero} par ${req.user.username}`);
  res.json({ success: true, message: 'Dépense supprimée' });
};

// ============================================================
// ✅ PIÈCES JOINTES
// ============================================================
exports.UPLOAD_DIR = UPLOAD_DIR;

exports.addPieceJointe = async (req, res) => {
  if (!req.file) throw new AppError('Fichier manquant');
  const depense = await Depense.findById(req.params.id);
  if (!depense || depense.isDeleted) {
    fs.unlink(req.file.path, () => {});
    throw new AppError('Dépense non trouvée', 404);
  }
  depense.piecesJointes.push({
    nom: req.file.originalname, fichier: req.file.filename, mimetype: req.file.mimetype, taille: req.file.size,
  });
  await depense.save();
  res.status(201).json({ success: true, data: depense.piecesJointes });
};

exports.getPieceJointe = async (req, res) => {
  const depense = await Depense.findById(req.params.id).lean();
  const pj = depense?.piecesJointes?.find((p) => String(p._id) === req.params.pjId);
  if (!pj) throw new AppError('Pièce jointe introuvable', 404);
  const file = path.join(UPLOAD_DIR, path.basename(pj.fichier));
  if (!fs.existsSync(file)) throw new AppError('Fichier introuvable', 404);
  res.setHeader('Content-Type', pj.mimetype || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(pj.nom)}"`);
  fs.createReadStream(file).pipe(res);
};

// ============================================================
// ✅ Réparation abandonnée : constater (ou annuler) la perte des dépenses directes du dossier
// ============================================================
const perteDossier = require('../services/perteDossierService');
exports.constaterPerte = async (req, res) => {
  const r = await perteDossier.constater(req.params.id, req.body, req);
  res.json({ success: true, message: `Perte constatée : ${r.total} DT (${r.nb} dépense(s)) comptés dans le bénéfice de ce mois`, data: r });
};
exports.annulerPerte = async (req, res) => {
  const r = await perteDossier.annuler(req.params.id, req.body, req);
  res.json({ success: true, message: `Perte annulée : ${r.total} DT suivent à nouveau le dossier ${r.numero}`, data: r });
};
