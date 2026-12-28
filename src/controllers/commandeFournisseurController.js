const mongoose = require('mongoose');
const CommandeFournisseur = require('../models/CommandeFournisseur');
const Depense = require('../models/Depense');
const Stock = require('../models/Stock');
const Counter = require('../models/Counter');
const { requireBoutiqueId } = require('../services/atelierService');
const { withTransaction, so } = require('../services/transaction');
const { logAction } = require('../services/historyService');
const { AppError } = require('../utils/appError');
const ReceptionFournisseur = require('../models/ReceptionFournisseur');
const achats = require('../services/achatService');

// ============================================================
// ✅ BONS DE COMMANDE FOURNISSEUR (/api/commandes-fournisseurs)
// ============================================================
const oid = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Identifiant invalide');
  return id;
};
const populate = (q) => q
  .populate('fournisseurRef', 'nom telephone email')
  .populate('createdBy', 'username firstName lastName')
  .populate('validePar', 'username firstName lastName')
  .populate('depense', 'numero statut montant');

const nomStock = (st) => require('../models/Stock').nomDe(st);

/** Lignes : article du stock (désignation, TVA et dernier prix d'achat par défaut) ou ligne libre. */
const parseLignes = async (lignes, boutique) => {
  if (!Array.isArray(lignes) || lignes.length === 0) throw new AppError('Le bon de commande doit contenir au moins une ligne');
  const out = [];
  for (const l of lignes) {
    const quantite = Number(l.quantite);
    if (!(quantite > 0)) throw new AppError('Quantité invalide sur une ligne');
    let designation = String(l.designation || '').trim();
    let { prixUnitaire, tauxTVA } = l;
    let stock = null;
    if (l.stock) {
      const st = await Stock.findById(oid(l.stock)).populate('typeArticle marque modele qualite', 'nom').lean();
      if (!st) throw new AppError('Article introuvable sur une ligne');
      if (String(st.boutique) !== String(boutique)) throw new AppError("Article d'une autre boutique");
      stock = st._id;
      if (!designation) designation = nomStock(st);
      if (prixUnitaire === undefined || prixUnitaire === null || prixUnitaire === '') prixUnitaire = st.dernierCoutAchat ?? st.cmp ?? 0;
      if (tauxTVA === undefined || tauxTVA === null || tauxTVA === '') tauxTVA = st.tauxTVA ?? 19;
    } else if (!designation) {
      throw new AppError('Désignation obligatoire pour une ligne libre');
    }
    const pu = Number(prixUnitaire);
    const t = Number(tauxTVA ?? 0);
    if (!(pu >= 0)) throw new AppError('Prix unitaire invalide sur une ligne');
    if (!(t >= 0 && t <= 100)) throw new AppError('Taux de TVA invalide sur une ligne');
    // ✅ 2026-12-28 : pièce commandée pour une réparation (n° du dossier, dans cette boutique)
    let reparation = null;
    let reparationNumero = String(l.reparationNumero || '').trim();
    if (reparationNumero) {
      const Reparation = require('../models/Reparation');
      const rx = new RegExp(`^${reparationNumero.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
      const rep = await Reparation.findOne({ numero: rx, boutique, isDeleted: { $ne: true } }).select('_id numero').lean();
      if (!rep) throw new AppError(`Réparation « ${reparationNumero} » introuvable dans cette boutique (ligne « ${designation} »)`);
      reparation = rep._id;
      reparationNumero = rep.numero;
    }
    out.push({ stock, designation, quantite, prixUnitaire: pu, tauxTVA: t, reparation, reparationNumero });
  }
  return out;
};

const appliquer = async (doc, body) => {
  if (body.fournisseurRef !== undefined) doc.fournisseurRef = body.fournisseurRef || null;
  if (body.fournisseur !== undefined) doc.fournisseur = String(body.fournisseur || '').trim();
  if (body.date !== undefined) doc.date = body.date ? new Date(body.date) : new Date();
  if (body.dateLivraisonPrevue !== undefined) doc.dateLivraisonPrevue = body.dateLivraisonPrevue ? new Date(body.dateLivraisonPrevue) : null;
  if (body.observation !== undefined) doc.observation = String(body.observation || '');
  if (body.destination !== undefined) doc.destination = require('../utils/destinationAchat').lireDestination(body.destination);
  if (body.lignes !== undefined) doc.lignes = await parseLignes(body.lignes, doc.boutique);
};

const charger = async (id) => {
  const doc = await CommandeFournisseur.findOne({ _id: oid(id), isDeleted: false });
  if (!doc) throw new AppError('Bon de commande introuvable', 404);
  return doc;
};
const log = (req, doc, action, comment) => logAction({
  entityType: 'Depense', entityId: doc.depense || doc._id, action, userId: req.user._id, req,
  comment: comment || `Bon de commande fournisseur ${doc.numero || '(brouillon)'}`,
}).catch(() => {});

// GET /
exports.list = async (req, res) => {
  const q = { isDeleted: false };
  if (req.query.statut) q.statut = req.query.statut;
  if (req.query.from || req.query.to) {
    q.date = {};
    if (req.query.from) q.date.$gte = new Date(req.query.from);
    if (req.query.to) { const t = new Date(req.query.to); t.setHours(23, 59, 59, 999); q.date.$lte = t; }
  }
  const data = await populate(CommandeFournisseur.find(q).sort({ date: -1, createdAt: -1 }).limit(500)).lean();
  // ✅ Réceptions : nombre de bons de réception et ceux à facturer
  const recs = await ReceptionFournisseur.find({ commande: { $in: data.map((d) => d._id) }, statut: { $in: ['valide', 'facture'] } })
    .select('commande statut').lean();
  const parCmd = new Map();
  recs.forEach((r) => {
    const x = parCmd.get(String(r.commande)) || { receptions: 0, aFacturer: 0 };
    x.receptions += 1;
    if (r.statut === 'valide') x.aFacturer += 1;
    parCmd.set(String(r.commande), x);
  });
  res.json({ success: true, data: data.map((d) => ({ ...d, ...(parCmd.get(String(d._id)) || { receptions: 0, aFacturer: 0 }) })) });
};

// GET /:id
exports.getOne = async (req, res) => {
  const data = await populate(CommandeFournisseur.findOne({ _id: oid(req.params.id), isDeleted: false })).lean();
  if (!data) throw new AppError('Bon de commande introuvable', 404);
  // ✅ Réceptions : reçu / reste par ligne + bons de réception
  const [{ recu, restes }, receptions] = await Promise.all([
    achats.restesCommande(data),
    ReceptionFournisseur.find({ commande: data._id }).populate('facture', 'numero statut').sort({ date: 1 }).lean(),
  ]);
  const avancement = Object.fromEntries(data.lignes.map((l) => [String(l._id), {
    recu: (recu.get(String(l._id)) || 0) / 1000, reste: (restes.get(String(l._id)) || 0) / 1000,
  }]));
  res.json({ success: true, data: { ...data, avancement, receptions } });
};

// POST /:id/receptionner { lignes: [{ ligne, quantite }], observation }  → bon de réception (entrée en stock)
exports.receptionner = async (req, res) => {
  const rec = await achats.receptionner(req.params.id, req.body || {}, req.user._id);
  await log(req, { _id: rec.commande }, 'CREATE', `Bon de réception ${rec.numero} : ${rec.lignes.length} ligne(s), entrée en stock`);
  res.status(201).json({ success: true, message: `${rec.numero} : marchandise entrée en stock`, data: rec });
};

// POST /
exports.create = async (req, res) => {
  const doc = new CommandeFournisseur({ boutique: requireBoutiqueId(), createdBy: req.user._id });
  await appliquer(doc, req.body);
  await doc.save();
  res.status(201).json({ success: true, message: 'Bon de commande créé (brouillon)', data: doc });
};

// PUT /:id  (brouillon seulement)
exports.update = async (req, res) => {
  const doc = await charger(req.params.id);
  if (doc.statut !== 'brouillon') throw new AppError('Bon de commande validé : modification impossible', 409);
  await appliquer(doc, req.body);
  await doc.save();
  res.json({ success: true, message: 'Bon de commande enregistré', data: doc });
};

// DELETE /:id  (brouillon seulement)
exports.remove = async (req, res) => {
  const doc = await charger(req.params.id);
  if (doc.statut !== 'brouillon') throw new AppError('Seul un brouillon se supprime (sinon : annuler)', 409);
  doc.isDeleted = true;
  await doc.save();
  res.json({ success: true, message: 'Brouillon supprimé' });
};

// POST /:id/valider  → numéro BCF-AAAA-0001
exports.valider = async (req, res) => {
  const pre = await charger(req.params.id);
  if (pre.statut !== 'brouillon') throw new AppError(`Bon de commande déjà ${pre.statut}`, 409);
  if (!pre.lignes.length) throw new AppError('Le bon de commande ne contient aucune ligne');
  if (!pre.fournisseurRef && !pre.fournisseur) throw new AppError('Indiquez le fournisseur');
  const doc = await withTransaction(async (session) => {
    const d = await CommandeFournisseur.findOne({ _id: pre._id, statut: 'brouillon' }).session(session || null);
    if (!d) throw new AppError('Bon de commande déjà traité', 409);
    const year = new Date().getFullYear();
    const c = await Counter.findOneAndUpdate(
      { _id: `commandeFournisseur:${d.boutique}:${year}` }, { $inc: { seq: 1 } }, so(session, { new: true, upsert: true })
    );
    d.numero = `BCF-${year}-${String(c.seq).padStart(4, '0')}`;
    d.statut = 'valide';
    d.valideLe = new Date();
    d.validePar = req.user._id;
    await d.save(so(session));
    return d;
  });
  await log(req, doc, 'VALIDATE', `Bon de commande fournisseur ${doc.numero} validé`);
  res.json({ success: true, message: `${doc.numero} validé`, data: doc });
};

// POST /:id/annuler { motif }
exports.annuler = async (req, res) => {
  const motif = String(req.body.motif || '').trim();
  if (!motif) throw new AppError("Le motif d'annulation est obligatoire");
  if (await ReceptionFournisseur.exists({ commande: oid(req.params.id), statut: { $in: ['valide', 'facture'] } })) {
    throw new AppError("Une partie est déjà reçue : annulez d'abord les bons de réception", 409);
  }
  const doc = await CommandeFournisseur.findOneAndUpdate(
    { _id: oid(req.params.id), isDeleted: false, statut: { $in: ['brouillon', 'valide'] } },
    { $set: { statut: 'annulee', motifAnnulation: motif } }, { new: true }
  );
  if (!doc) throw new AppError('Bon de commande introuvable, déjà reçu ou annulé', 409);
  res.json({ success: true, message: 'Bon de commande annulé', data: doc });
};

// POST /:id/facturer  → facture d'achat BROUILLON (l'entrée en stock se fait à sa validation)
exports.facturer = async (req, res) => {
  const pre = await charger(req.params.id);
  // ✅ Bons de réception existants : la facture reprend ce qui est reçu et pas encore facturé
  if (await ReceptionFournisseur.exists({ commande: pre._id, statut: { $in: ['valide', 'facture'] } })) {
    const { depense, receptions } = await achats.facturerReceptions(pre, req.user._id);
    await log(req, pre, 'CREATE', `Facture d'achat ${depense.numero} créée depuis ${receptions.map((r) => r.numero).join(', ')}`);
    return res.status(201).json({
      success: true, message: `Facture d'achat ${depense.numero || ''} créée en brouillon (marchandise déjà en stock : seul le prix peut changer)`,
      data: pre, depense,
    });
  }
  if (pre.statut !== 'valide') throw new AppError('Seul un bon de commande validé (non reçu) se transforme en facture d\'achat', 409);
  const result = await withTransaction(async (session) => {
    const d = await CommandeFournisseur.findOneAndUpdate(
      { _id: pre._id, statut: 'valide' }, { $set: { statut: 'recue' } }, so(session, { new: true })
    );
    if (!d) throw new AppError('Bon de commande déjà traité', 409);
    const dep = new Depense({
      type: 'ACHAT', montant: 0, boutique: d.boutique, prixSaisis: 'HT',
      fournisseurRef: d.fournisseurRef, fournisseur: d.fournisseur, destination: d.destination || '',
      dateDepense: new Date(), observation: `Depuis le bon de commande ${d.numero}`,
      lignes: d.lignes.map((l) => ({
        stock: l.stock, designation: l.designation, quantite: l.quantite, prixUnitaire: l.prixUnitaire,
        tauxTVA: l.tauxTVA, remise: 0, fraisImputables: 0, prixSaisis: null,
      })),
      createdBy: req.user._id,
    });
    await dep.save(so(session));
    d.depense = dep._id;
    await d.save(so(session));
    return { commande: d, depense: dep };
  });
  await log(req, result.commande, 'CREATE', `Facture d'achat ${result.depense.numero} créée depuis ${result.commande.numero}`);
  res.status(201).json({
    success: true, message: `Facture d'achat ${result.depense.numero || ''} créée en brouillon`,
    data: result.commande, depense: result.depense,
  });
};
