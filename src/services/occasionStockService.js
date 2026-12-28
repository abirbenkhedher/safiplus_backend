const mongoose = require('mongoose');
const Stock = require('../models/Stock');
const TypeArticle = require('../models/TypeArticle');
const Categorie = require('../models/Categorie');
const Depense = require('../models/Depense');
const Counter = require('../models/Counter');
const LotStock = require('../models/LotStock');
const Marque = require('../models/Marque');
const Modele = require('../models/Modele');
const Objet = require('../models/Objet');
const valorisation = require('./valorisationService');
const { getParametres, requireBoutiqueId, assertPeriodeOuverte } = require('./atelierService');
const { withTransaction, so } = require('./transaction');
const { toM, fromM, round3 } = require('../utils/money');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ VENTE OCCASION — APPAREILS EN STOCK (coût exact, comme les pièces en réparation)
//  - Achat : 1 ligne de stock par appareil (quantité 1), entrée au prix d'achat ;
//    la dépense (type OCCASION / ACHAT_APPAREIL) passe en caisse si payée en espèces.
//  - Frais sur l'appareil (pièce du stock ou frais payés) : ajoutés à son coût de revient.
//  - Vente : l'appareil sort du stock à ce coût (figé sur la vente) → bénéfice exact.
//  - Mode de stock « désactivé » : pas de stock d'appareils, prix d'achat saisi sur la vente.
// ============================================================
const { categorieOccasion } = require('../utils/categoriesOccasion');
const MODES = ['ESPECES', 'CHEQUE', 'VIREMENT', 'CARTE'];
const TYPE_NOM = 'Appareil occasion';

const oid = (id, label = 'Identifiant') => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(`${label} invalide`);
  return new mongoose.Types.ObjectId(String(id));
};
const lireMode = (m) => (MODES.includes(m) ? m : 'ESPECES');
const POPULATE = [
  { path: 'categorie', select: 'nom' }, { path: 'objet', select: 'nom' },
  { path: 'marque', select: 'nom' }, { path: 'modele', select: 'nom' },
  { path: 'occasion.frais.piece', select: 'designation reference code' },
];
const nomAppareil = (st) => [st.marque?.nom, st.modele?.nom].filter(Boolean).join(' ') || st.objet?.nom || 'Appareil';

/** Paramètres de la boutique active ; refuse le mode « désactivé » (pas de stock d'appareils). */
const parametresStock = async (session = null) => {
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique, session);
  if (params.modeStock === 'desactive') {
    throw new AppError("Stock désactivé : saisissez le prix d'achat directement dans la vente occasion", 409, 'STOCK_DESACTIVE');
  }
  return { boutique, params };
};

/** Type d'article « Appareil occasion » (créé au premier achat). */
const typeOccasion = async () => {
  const t = await TypeArticle.findOne({ nom: TYPE_NOM }).collation({ locale: 'fr', strength: 2 });
  if (t) return t._id;
  try {
    return (await TypeArticle.create({ nom: TYPE_NOM, prefixeReference: 'OCC', ordre: 900 }))._id;
  } catch (e) {
    if (e.code !== 11000) throw e;
    return (await TypeArticle.findOne({ nom: TYPE_NOM }).collation({ locale: 'fr', strength: 2 }))._id;
  }
};

const charger = async (id, session = null) => {
  const q = Stock.findOne({ _id: oid(id, 'Appareil'), usage: 'occasion' });
  if (session) q.session(session);
  const st = await q;
  if (!st || !st.occasion) throw new AppError('Appareil occasion introuvable', 404);
  return st;
};

/** Vue d'un appareil : coût actuel = prix d'achat + frais. */
const vue = (st) => {
  const o = st.occasion || {};
  const fraisM = (o.frais || []).reduce((t, f) => t + toM(f.montant), 0);
  return {
    _id: st._id,
    reference: st.reference,
    designation: st.designation,
    appareil: nomAppareil(st),
    categorie: st.categorie, objet: st.objet, marque: st.marque, modele: st.modele,
    numeroSerie: o.numeroSerie, etat: o.etat, accessoires: o.accessoires, note: o.note,
    vendeur: o.vendeur, dateAchat: o.dateAchat, modePaiement: o.modePaiement,
    prixAchat: o.prixAchat, frais: o.frais || [], fraisTotal: fromM(fraisM),
    cout: fromM(toM(o.prixAchat) + fraisM),
    prixVente: st.prixVente,
    enStock: st.quantite > 0 && !o.vente && !o.annuleLe,
    vente: o.vente, annuleLe: o.annuleLe, createdAt: st.createdAt,
  };
};

/** Appareils achetés : en stock (par défaut) ou tous (vendus, annulés). */
const liste = async ({ tous, du, au } = {}) => {
  const f = { usage: 'occasion', 'occasion.prixAchat': { $exists: true } };
  if (!tous) Object.assign(f, { quantite: { $gt: 0 }, 'occasion.vente': null, 'occasion.annuleLe': null });
  // ✅ 2026-12-28 : période d'achat (onglet Achats → Appareils d'occasion)
  const d = du ? new Date(`${String(du).slice(0, 10)}T00:00:00`) : null;
  const a = au ? new Date(`${String(au).slice(0, 10)}T23:59:59.999`) : null;
  if ((d && !Number.isNaN(d.getTime())) || (a && !Number.isNaN(a.getTime()))) {
    f['occasion.dateAchat'] = { ...(d && !Number.isNaN(d.getTime()) ? { $gte: d } : {}), ...(a && !Number.isNaN(a.getTime()) ? { $lte: a } : {}) };
  }
  const l = await Stock.find(f).populate(POPULATE).sort({ createdAt: -1 }).limit(500);
  return l.map(vue);
};

const getOne = async (id) => vue(await Stock.findById((await charger(id))._id).populate(POPULATE));

/** Dépense de la partie occasion (caisse si espèces). */
const creerDepense = async ({ montant, mode, designation, fournisseur = '', categorie, stock = null, vente = null, categorieVente = null, date, userId, session }) => {
  // ✅ Catégorie de vente (GSM / PC occasion) : celle de l'appareil ou de la vente
  let catVente = categorieVente;
  if (!catVente && (stock || vente)) {
    const src = vente
      ? await require('../models/VenteOccasion').findById(vente).select('categorie').session(session || null).lean()
      : await Stock.findById(stock).select('categorie').session(session || null).lean();
    catVente = src?.categorie || null;
  }
  const [d] = await Depense.create([{
    type: 'OCCASION', montant: round3(montant), modePaiement: lireMode(mode), designation,
    fournisseur, dateDepense: date || new Date(), createdBy: userId,
    occasion: { categorie, stock, vente, categorieVente: catVente },
  }], so(session));
  return d;
};

// ------------------------------------------------------------
// Achat d'un appareil → stock
// ------------------------------------------------------------
const acheter = async (body, userId) => {
  const prixAchat = round3(body.prixAchat);
  if (!(prixAchat >= 0) || body.prixAchat === '' || body.prixAchat === undefined || body.prixAchat === null) {
    throw new AppError("Le prix d'achat est obligatoire");
  }
  const etat = String(body.etat || '').trim();
  if (!etat) throw new AppError("L'état de l'appareil est obligatoire");
  const cat = await categorieOccasion(oid(body.categorie, 'Catégorie'));
  if (!cat) throw new AppError('Catégorie occasion invalide (catégorie de la famille Vente occasion)');
  const objet = oid(body.objet, 'Objet');
  const marque = oid(body.marque, 'Marque');
  const modele = body.modele ? oid(body.modele, 'Modèle') : null;
  const numeroSerie = String(body.numeroSerie || '').trim();
  const dateAchat = body.dateAchat ? new Date(body.dateAchat) : new Date();
  if (Number.isNaN(dateAchat.getTime())) throw new AppError("Date d'achat invalide");
  const mode = lireMode(body.modePaiement);
  const typeArticle = await typeOccasion();
  const [mq, md, ob] = await Promise.all([
    Marque.findById(marque).select('nom').lean(), modele ? Modele.findById(modele).select('nom').lean() : null,
    Objet.findById(objet).select('nom').lean(),
  ]);
  if (!mq) throw new AppError('Marque introuvable');
  const nom = [mq.nom, md?.nom].filter(Boolean).join(' ') || ob?.nom || 'Appareil';

  return withTransaction(async (session) => {
    const { boutique, params } = await parametresStock(session);
    if (mode === 'ESPECES' && prixAchat > 0) await assertPeriodeOuverte(boutique, dateAchat, session);
    const n = await Counter.next(`occasionStock:${boutique}`);
    const vendeur = {
      nom: String(body.vendeur?.nom || '').trim(),
      telephone: String(body.vendeur?.telephone || '').trim(),
      cin: String(body.vendeur?.cin || '').trim(),
    };
    const [st] = await Stock.create([{
      categorie: cat._id, objet, typeArticle, marque, modele, usage: 'occasion', quantite: 0, seuilAlerte: 0,
      designation: `${nom}${numeroSerie ? ` · ${numeroSerie}` : ''} (#${n})`,
      prixVente: body.prixVente !== undefined && body.prixVente !== '' && body.prixVente !== null ? round3(body.prixVente) : null,
      unite: 'pièce', commissionActive: false, createdBy: userId,
      occasion: {
        numeroSerie, etat, accessoires: String(body.accessoires || '').trim(), note: String(body.note || '').trim(),
        vendeur, dateAchat, prixAchat, modePaiement: mode,
      },
    }], so(session));
    await valorisation.entree({
      stockId: st._id, quantite: 1, coutUnitaire: prixAchat, params, session, userId,
      type: 'ACHAT_OCCASION', sourceType: 'ACHAT_OCCASION', sourceId: st._id,
      lotSource: `OCCASION:${st._id}`, majDernierCout: true, motif: 'Achat appareil occasion',
    });
    if (prixAchat > 0) {
      const d = await creerDepense({
        montant: prixAchat, mode, designation: `Achat appareil occasion ${st.designation}`, fournisseur: vendeur.nom,
        categorie: 'ACHAT_APPAREIL', stock: st._id, date: dateAchat, userId, session,
      });
      await Stock.updateOne({ _id: st._id }, { $set: { 'occasion.depense': d._id } }, so(session));
    }
    return st._id;
  }).then(getOne);
};

/** Modification des informations (pas du prix d'achat : annuler puis racheter). */
const modifier = async (id, body) => {
  const st = await charger(id);
  if (st.occasion.vente) throw new AppError('Appareil déjà vendu', 409);
  for (const k of ['numeroSerie', 'etat', 'accessoires', 'note']) {
    if (body[k] !== undefined) st.occasion[k] = String(body[k] || '').trim();
  }
  if (body.vendeur) {
    for (const k of ['nom', 'telephone', 'cin']) if (body.vendeur[k] !== undefined) st.occasion.vendeur[k] = String(body.vendeur[k] || '').trim();
  }
  if (body.prixVente !== undefined) st.prixVente = body.prixVente === '' || body.prixVente === null ? null : round3(body.prixVente);
  if (!st.occasion.etat) throw new AppError("L'état de l'appareil est obligatoire");
  await st.save();
  return getOne(st._id);
};

// ------------------------------------------------------------
// Frais (pièce du stock ou montant payé) — sur un appareil en stock OU sur une vente
// ------------------------------------------------------------
/** Enregistre un frais ; retourne la ligne de frais (montant = coût retenu). */
const enregistrerFrais = async ({ body, params, session, userId, sourceId, cible }) => {
  const date = body.date ? new Date(body.date) : new Date();
  if (body.piece) {
    const quantite = Number(body.quantite || 1);
    const piece = await Stock.findById(oid(body.piece, 'Pièce')).select('usage').lean();
    if (!piece) throw new AppError('Pièce introuvable', 404);
    if (piece.usage === 'occasion') throw new AppError('Choisissez une pièce, pas un appareil occasion');
    const out = await valorisation.sortie({
      stockId: oid(body.piece, 'Pièce'), quantite, params, session, userId,
      type: 'FRAIS_OCCASION', sourceType: 'FRAIS_OCCASION', sourceId, motif: `Frais ${cible}`,
    });
    return {
      libelle: String(body.libelle || '').trim() || out.stock.designation || 'Pièce',
      montant: out.coutTotal, piece: out.stock._id, quantite, coutUnitaire: out.coutUnitaire,
      stockPhysique: out.stockPhysique, date, par: userId,
    };
  }
  const montant = round3(body.montant);
  if (!(montant > 0)) throw new AppError('Montant du frais invalide');
  const libelle = String(body.libelle || '').trim();
  if (!libelle) throw new AppError('Indiquez le frais (ex. écran, batterie, réparation)');
  const mode = lireMode(body.modePaiement);
  if (mode === 'ESPECES') await assertPeriodeOuverte(requireBoutiqueId(), date, session);
  const d = await creerDepense({
    montant, mode, designation: `Frais occasion — ${libelle} (${cible})`, fournisseur: String(body.fournisseur || '').trim(),
    categorie: 'FRAIS_APPAREIL', ...(body.vente ? { vente: body.vente } : { stock: body.stock }), date, userId, session,
  });
  return { libelle, montant, depense: d._id, date, par: userId };
};

/** Annule une ligne de frais (pièce remise en stock / dépense annulée). */
const annulerFrais = async ({ f, params, session, userId, sourceId }) => {
  if (f.piece) {
    await valorisation.retour({
      stockId: f.piece, quantite: f.quantite, coutUnitaire: f.coutUnitaire, stockPhysique: f.stockPhysique,
      params, session, userId, type: 'ANNULATION_CONSOMMATION', sourceType: 'FRAIS_OCCASION', sourceId,
      motif: 'Frais occasion retiré',
    });
  }
  if (f.depense) {
    await Depense.updateOne({ _id: f.depense }, { $set: { statut: 'annulee', annuleeLe: new Date(), annuleePar: userId, motifAnnulation: 'Frais occasion retiré' } }, so(session));
  }
};

/** Coût de revient de l'appareil corrigé (CMP + lot) après un frais ajouté / retiré. */
const ajusterCoutAppareil = async (st, ancienM, nouveauM, params, session) => {
  await valorisation.ajusterCout({
    stockId: st._id, quantite: 1, ancienCout: fromM(ancienM), nouveauCout: fromM(nouveauM), params, session,
    majDernierCout: false,
  });
  // 1 ligne = 1 appareil : le lot encore en stock (achat ou retour de vente) prend le coût de revient
  await LotStock.updateMany({ stock: st._id, isAnnule: false, quantiteRestante: { $gt: 0 } }, { $set: { coutUnitaire: fromM(nouveauM) } }, so(session));
};
const coutM = (st) => toM(st.occasion.prixAchat) + (st.occasion.frais || []).reduce((t, f) => t + toM(f.montant), 0);

const ajouterFrais = async (id, body, userId) => {
  await withTransaction(async (session) => {
    const { params } = await parametresStock(session);
    const st = await charger(id, session);
    if (st.occasion.vente || st.occasion.annuleLe || st.quantite < 1) {
      throw new AppError("Appareil plus en stock : ajoutez le frais sur la vente", 409);
    }
    const avant = coutM(st);
    const ligne = await enregistrerFrais({ body: { ...body, stock: st._id }, params, session, userId, sourceId: st._id, cible: st.designation });
    await ajusterCoutAppareil(st, avant, avant + toM(ligne.montant), params, session);
    await Stock.updateOne({ _id: st._id }, { $push: { 'occasion.frais': { ...ligne, _id: new mongoose.Types.ObjectId() } } }, so(session));
  });
  return getOne(id);
};

const retirerFrais = async (id, fraisId, userId) => {
  await withTransaction(async (session) => {
    const { params } = await parametresStock(session);
    const st = await charger(id, session);
    if (st.occasion.vente || st.occasion.annuleLe || st.quantite < 1) throw new AppError('Appareil plus en stock', 409);
    const f = (st.occasion.frais || []).find((x) => String(x._id) === String(fraisId));
    if (!f) throw new AppError('Frais introuvable', 404);
    const avant = coutM(st);
    await annulerFrais({ f, params, session, userId, sourceId: st._id });
    await ajusterCoutAppareil(st, avant, avant - toM(f.montant), params, session);
    await Stock.updateOne({ _id: st._id }, { $pull: { 'occasion.frais': { _id: f._id } } }, so(session));
  });
  return getOne(id);
};

/** Annulation d'un achat (erreur de saisie) : seulement en stock et sans frais. */
const annulerAchat = async (id, body, userId) => {
  const motif = String(body?.motif || '').trim();
  if (!motif) throw new AppError("Le motif d'annulation est obligatoire");
  await withTransaction(async (session) => {
    const { params } = await parametresStock(session);
    const st = await charger(id, session);
    if (st.occasion.vente) throw new AppError('Appareil vendu : annulez la vente d\'abord', 409);
    if (st.occasion.annuleLe) throw new AppError('Achat déjà annulé', 409);
    if ((st.occasion.frais || []).length) throw new AppError("Retirez d'abord les frais de l'appareil", 409);
    if (st.quantite < 1) throw new AppError("L'appareil n'est plus en stock", 409);
    await valorisation.annulerEntree({
      stockId: st._id, quantite: 1, coutUnitaire: fromM(coutM(st)), params, physique: true, session, userId,
      motif, sourceType: 'ACHAT_OCCASION', sourceId: st._id,
    });
    await LotStock.updateMany({ stock: st._id }, { $set: { isAnnule: true, quantiteRestante: 0 } }, so(session));
    if (st.occasion.depense) {
      await Depense.updateOne({ _id: st.occasion.depense }, { $set: { statut: 'annulee', annuleeLe: new Date(), annuleePar: userId, motifAnnulation: motif } }, so(session));
    }
    await Stock.updateOne({ _id: st._id }, { $set: { 'occasion.annuleLe': new Date(), isActive: false } }, so(session));
  });
  return getOne(id);
};

// ------------------------------------------------------------
// Utilisé par la vente occasion
// ------------------------------------------------------------
/** Sortie de l'appareil vendu : coût figé (prix d'achat + frais). */
const sortirPourVente = async ({ stockId, venteId, userId, session }) => {
  const { params } = await parametresStock(session);
  const st = await charger(stockId, session);
  if (st.occasion.vente || st.occasion.annuleLe || st.quantite < 1) {
    throw new AppError('Cet appareil n\'est plus disponible (déjà vendu ou retiré)', 409, 'APPAREIL_INDISPONIBLE');
  }
  const out = await valorisation.sortie({
    stockId: st._id, quantite: 1, params, session, userId,
    type: 'VENTE_OCCASION', sourceType: 'VENTE_OCCASION', sourceId: venteId, motif: 'Vente occasion',
  });
  await Stock.updateOne({ _id: st._id }, { $set: { 'occasion.vente': venteId } }, so(session));
  const fraisM = (st.occasion.frais || []).reduce((t, f) => t + toM(f.montant), 0);
  return {
    st,
    cout: {
      prixAchat: st.occasion.prixAchat, fraisAppareil: fromM(fraisM), total: out.coutTotal,
      source: 'STOCK', mouvement: out.mouvementId, stockPhysique: out.stockPhysique,
    },
  };
};

/** Vente annulée / supprimée : l'appareil revient en stock au même coût. */
const remettreEnStock = async ({ vente, userId, session }) => {
  if (vente.cout?.source !== 'STOCK' || !vente.stock) return;
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique, session);
  await valorisation.retour({
    stockId: vente.stock, quantite: 1, coutUnitaire: vente.cout.total, stockPhysique: vente.cout.stockPhysique,
    params, session, userId, type: 'RETOUR_OCCASION', sourceType: 'VENTE_OCCASION', sourceId: vente._id,
    motif: `Vente ${vente.numero} annulée`,
  });
  await Stock.updateOne({ _id: vente.stock }, { $set: { 'occasion.vente': null } }, so(session));
};

module.exports = {
  liste, getOne, acheter, modifier, ajouterFrais, retirerFrais, annulerAchat,
  sortirPourVente, remettreEnStock, enregistrerFrais, annulerFrais, parametresStock, MODES,
};
