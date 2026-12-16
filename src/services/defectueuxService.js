const mongoose = require('mongoose');
const ArticleDefectueux = require('../models/ArticleDefectueux');
const MouvementStock = require('../models/MouvementStock');
const Stock = require('../models/Stock');
const valorisation = require('./valorisationService');
const { getParametres, requireBoutiqueId } = require('./atelierService');
const { withTransaction, so } = require('./transaction');
const { toM, fromM, round3 } = require('../utils/money');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ ARTICLES DÉFECTUEUX : stock « défectueux » à part, garantie fournisseur, pertes
// ============================================================
const EN_COURS = ArticleDefectueux.EN_COURS;
const withSession = (q, session) => (session ? q.session(session) : q);
const nomStock = (st) => (st ? Stock.nomDe(st) : 'Article');
const trace = (rec, action, detail, userId) => rec.historique.push({ date: new Date(), action, detail: detail || '', par: userId });

const chargerStock = async (id, session) => {
  const st = await withSession(Stock.findById(id).populate('typeArticle marque modele qualite', 'nom'), session);
  if (!st) throw new AppError('Article introuvable', 404);
  return st;
};

/**
 * Retour client d'un article défectueux (appelé à la validation de l'avoir / bon de retour) :
 * le stock vendable ne bouge pas ; l'article passe dans les défectueux à son coût de vente.
 */
const creerDepuisRetour = async (session, { doc, ligne, facture, client, physique, userId, origine = 'RETOUR_CLIENT' }) => {
  const st = await chargerStock(ligne.stock, session);
  const [rec] = await ArticleDefectueux.create([{
    boutique: doc.boutique, stock: st._id, designation: ligne.designation || nomStock(st), reference: st.reference || '',
    quantite: ligne.quantite, coutUnitaire: round3(ligne.coutUnitaire ?? st.cmp ?? 0), origine,
    document: doc._id, numeroDocument: doc.numero || '', venteOrigine: facture?.numero || '',
    client: client?._id || null, clientNom: client?.comptoir ? 'Client comptoir' : client?.nom || '',
    panne: ligne.panne || '', createdBy: userId,
    historique: [{ date: new Date(), action: 'Retour client', detail: `${doc.numero || ''} (vente ${facture?.numero || '?'})`, par: userId }],
  }], so(session));
  let mouvementId = null;
  if (physique) {
    // Trace dans l'historique de l'article (quantité vendable inchangée)
    const [mv] = await MouvementStock.create([{
      stock: st._id, boutique: doc.boutique, type: 'RETOUR_DEFECTUEUX', quantite: 0,
      quantiteAvant: st.quantite, quantiteApres: st.quantite, coutUnitaire: rec.coutUnitaire,
      sourceType: 'DocumentVente', sourceId: doc._id,
      motif: `Retour client défectueux ×${ligne.quantite} (${doc.numero || ''}) : hors stock vendable`, createdBy: userId,
    }], so(session));
    mouvementId = mv._id;
  }
  return { defectueux: rec, mouvementId };
};

/** Article trouvé défectueux dans le stock : sortie du stock vendable vers les défectueux. */
const declarer = async ({ stock, quantite, panne, observation }, userId) => {
  const boutique = requireBoutiqueId();
  const q = Number(quantite);
  if (!Number.isInteger(q) || q <= 0) throw new AppError('Quantité invalide (nombre entier supérieur à 0)');
  if (!mongoose.isValidObjectId(stock)) throw new AppError('Article invalide');
  const params = await getParametres(boutique);
  return withTransaction(async (session) => {
    const st = await chargerStock(stock, session);
    if (st.usage === 'occasion') throw new AppError("Appareil d'occasion : passez par sa fiche", 409);
    const s = await valorisation.sortie({
      stockId: st._id, quantite: q, params, session, userId, type: 'MISE_DEFECTUEUX',
      motif: `Mis en défectueux${panne ? ` : ${panne}` : ''}`, sourceType: 'ArticleDefectueux',
    });
    const [rec] = await ArticleDefectueux.create([{
      boutique, stock: st._id, designation: nomStock(st), reference: st.reference || '', quantite: q,
      coutUnitaire: round3(s.coutUnitaire), origine: 'STOCK', panne: String(panne || '').trim(),
      observation: String(observation || '').trim(), createdBy: userId,
      historique: [{ date: new Date(), action: 'Retiré du stock', detail: String(panne || '').trim(), par: userId }],
    }], so(session));
    if (s.mouvementId) await MouvementStock.updateOne({ _id: s.mouvementId }, { $set: { sourceId: rec._id } }, so(session));
    return rec;
  });
};

/** Partie d'un dossier : la quantité traitée devient un dossier à part (le reste garde son état). */
const partie = async (rec, quantite, session, userId) => {
  const q = quantite === undefined || quantite === null || quantite === '' ? rec.quantite : Number(quantite);
  if (!Number.isInteger(q) || q <= 0) throw new AppError('Quantité invalide (nombre entier supérieur à 0)');
  if (q > rec.quantite) throw new AppError(`Quantité supérieure au dossier (${rec.quantite})`);
  if (q === rec.quantite) return rec;
  rec.quantite -= q;
  trace(rec, 'Séparé', `${q} traité(s) à part`, userId);
  await rec.save(so(session));
  const copie = rec.toObject();
  delete copie._id; delete copie.createdAt; delete copie.updatedAt; delete copie.__v;
  const [n] = await ArticleDefectueux.create([{ ...copie, quantite: q, scindeDe: rec._id, historique: [...copie.historique] }], so(session));
  return n;
};

const chargerEnCours = async (id, session) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Identifiant invalide');
  const rec = await withSession(ArticleDefectueux.findById(id), session);
  if (!rec) throw new AppError('Article défectueux introuvable', 404);
  if (!EN_COURS.includes(rec.statut)) throw new AppError('Ce dossier est déjà traité', 409, 'DEJA_TRAITE');
  return rec;
};

/** Envoi au fournisseur sous garantie. */
const envoyer = async (id, { quantite, fournisseur, fournisseurNom, observation }, userId) => withTransaction(async (session) => {
  const base = await chargerEnCours(id, session);
  const rec = await partie(base, quantite, session, userId);
  let nom = String(fournisseurNom || '').trim();
  if (fournisseur) {
    if (!mongoose.isValidObjectId(fournisseur)) throw new AppError('Fournisseur invalide');
    const F = require('../models/Fournisseur');
    const f = await withSession(F.findById(fournisseur).select('nom raisonSociale').lean(), session);
    if (!f) throw new AppError('Fournisseur introuvable', 404);
    rec.fournisseur = f._id;
    nom = f.nom || f.raisonSociale || nom;
  }
  rec.fournisseurNom = nom;
  rec.statut = 'CHEZ_FOURNISSEUR';
  rec.envoyeLe = new Date();
  if (observation) rec.observation = String(observation).trim();
  trace(rec, 'Envoyé au fournisseur', nom, userId);
  await rec.save(so(session));
  return rec;
});

/** Retour au stock vendable (remplacé par le fournisseur, ou finalement bon / réparé). */
const versStockVendable = async (id, { quantite, observation }, userId, statut) => {
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  return withTransaction(async (session) => {
    const base = await chargerEnCours(id, session);
    const rec = await partie(base, quantite, session, userId);
    const libelle = statut === 'REMPLACE' ? 'Remplacé par le fournisseur (garantie)' : 'Remis en vente';
    await valorisation.entree({
      stockId: rec.stock, quantite: rec.quantite, coutUnitaire: rec.coutUnitaire, params, session, userId,
      type: 'REMPLACEMENT_GARANTIE', motif: `${libelle}${rec.numeroDocument ? ` (${rec.numeroDocument})` : ''}`,
      sourceType: 'ArticleDefectueux', sourceId: rec._id, lotSource: `DEFECTUEUX:${rec._id}`,
    });
    rec.statut = statut;
    rec.resoluLe = new Date();
    rec.perte = 0;
    if (observation) rec.observation = String(observation).trim();
    trace(rec, libelle, String(observation || '').trim(), userId);
    await rec.save(so(session));
    return rec;
  });
};

const remplacer = (id, body, userId) => versStockVendable(id, body, userId, 'REMPLACE');
const remettreEnVente = (id, body, userId) => versStockVendable(id, body, userId, 'REMIS_EN_VENTE');

/**
 * Remboursé par le fournisseur. montant = somme reçue TTC (pour toute la quantité traitée) ;
 * perte = coût HT − part HT du remboursement (jamais négative). Espèces : entrée de caisse.
 */
const rembourser = async (id, { quantite, montant, mode, observation }, userId) => {
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  const m = round3(montant);
  if (!(m >= 0)) throw new AppError('Montant invalide');
  const modeR = mode === 'ESPECES' ? 'ESPECES' : 'AUTRE';
  return withTransaction(async (session) => {
    const base = await chargerEnCours(id, session);
    const rec = await partie(base, quantite, session, userId);
    const st = await withSession(Stock.findById(rec.stock).select('tauxTVA').lean(), session);
    const tva = Number(st?.tauxTVA ?? params.tauxTVA ?? 19) || 0;
    const htM = Math.round(toM(m) / (1 + tva / 100));
    const coutM = Math.round(toM(rec.coutUnitaire) * rec.quantite);
    if (modeR === 'ESPECES' && m > 0) {
      const SessionCaisse = require('../models/SessionCaisse');
      const MouvementCaisse = require('../models/MouvementCaisse');
      const sc = await withSession(SessionCaisse.findOne({ boutique, statut: 'ouverte' }).select('_id'), session);
      if (!sc) throw new AppError('Caisse fermée : ouvrez la caisse pour encaisser le remboursement en espèces, ou choisissez « Autre (virement, déduit d\'une facture…) ».', 409, 'CAISSE_FERMEE');
      const [mc] = await MouvementCaisse.create([{
        session: sc._id, boutique, type: 'ENTREE', categorie: 'autre', montant: m,
        motif: `Remboursement garantie ${rec.fournisseurNom || 'fournisseur'} : ${rec.designation} ×${rec.quantite}`, createdBy: userId,
      }], so(session));
      rec.mouvementCaisse = mc._id;
    }
    rec.statut = 'REMBOURSE';
    rec.resoluLe = new Date();
    rec.montantRembourse = m;
    rec.modeRemboursement = modeR;
    rec.perte = fromM(Math.max(0, coutM - htM));
    if (observation) rec.observation = String(observation).trim();
    trace(rec, 'Remboursé par le fournisseur', `${m.toFixed(3)} TTC (${modeR === 'ESPECES' ? 'espèces' : 'autre'})`, userId);
    await rec.save(so(session));
    return rec;
  });
};

/** Refusé par le fournisseur ou jeté : perte = coût. */
const passerEnPerte = async (id, { quantite, observation }, userId) => withTransaction(async (session) => {
  const base = await chargerEnCours(id, session);
  const rec = await partie(base, quantite, session, userId);
  rec.statut = 'PERTE';
  rec.resoluLe = new Date();
  rec.perte = fromM(Math.round(toM(rec.coutUnitaire) * rec.quantite));
  if (observation) rec.observation = String(observation).trim();
  trace(rec, 'Passé en perte', String(observation || '').trim(), userId);
  await rec.save(so(session));
  return rec;
});

// ------------------------------------------------------------
// Lecture
// ------------------------------------------------------------
const bornes = (from, to) => {
  const d0 = from ? new Date(from) : new Date(0);
  const d1 = to ? new Date(to) : new Date();
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(to))) d1.setHours(23, 59, 59, 999);
  return [d0, d1];
};

const lister = async ({ statut, search, from, to, stock } = {}) => {
  const q = {};
  if (statut === 'en_cours') q.statut = { $in: EN_COURS };
  else if (statut === 'traites') q.statut = { $nin: EN_COURS };
  else if (ArticleDefectueux.STATUTS.includes(statut)) q.statut = statut;
  if (stock && mongoose.isValidObjectId(stock)) q.stock = stock;
  if (from || to) {
    const [d0, d1] = bornes(from, to);
    q.createdAt = { $gte: d0, $lte: d1 };
  }
  const s = String(search || '').trim();
  if (s) {
    const rx = new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    q.$or = [{ designation: rx }, { reference: rx }, { clientNom: rx }, { numeroDocument: rx }, { venteOrigine: rx }, { fournisseurNom: rx }, { panne: rx }];
  }
  return ArticleDefectueux.find(q).sort({ createdAt: -1 }).limit(1000)
    .populate('createdBy', 'username firstName lastName').populate('stock', 'tauxTVA quantite code').lean();
};

/** Pertes (et remboursements) décidés dans la période, en millimes HT. */
const pertesPeriode = async (from, to, { boutique } = {}) => {
  const [d0, d1] = bornes(from, to);
  const match = { statut: { $in: ['PERTE', 'REMBOURSE'] }, resoluLe: { $gte: d0, $lte: d1 } };
  if (boutique) match.boutique = new mongoose.Types.ObjectId(String(boutique));
  const r = await ArticleDefectueux.aggregate([
    { $match: match },
    { $group: { _id: null, perte: { $sum: '$perte' }, nb: { $sum: '$quantite' }, rembourse: { $sum: '$montantRembourse' } } },
  ]);
  return { perteM: toM(r[0]?.perte || 0), quantite: r[0]?.nb || 0, rembourse: round3(r[0]?.rembourse || 0) };
};

const resume = async ({ from, to } = {}) => {
  // Valeur au coût HT, et TTC (TVA de l'article, sinon celle de la boutique) pour l'affichage
  const recs = await ArticleDefectueux.find({ statut: { $in: EN_COURS } }).select('statut quantite coutUnitaire stock boutique')
    .populate('stock', 'tauxTVA').lean();
  const tvaBoutique = new Map();
  for (const b of [...new Set(recs.map((r) => String(r.boutique)))]) tvaBoutique.set(b, Number((await getParametres(b)).tauxTVA ?? 19) || 0);
  const enCours = [];
  for (const r of recs) {
    let e = enCours.find((x) => x._id === r.statut);
    if (!e) { e = { _id: r.statut, quantite: 0, valeur: 0, valeurTTC: 0 }; enCours.push(e); }
    const v = Number(r.quantite) * Number(r.coutUnitaire || 0);
    const tva = r.stock?.tauxTVA ?? tvaBoutique.get(String(r.boutique)) ?? 19;
    e.quantite += r.quantite; e.valeur += v; e.valeurTTC += v * (1 + (Number(tva) || 0) / 100);
  }
  const de = (s) => enCours.find((x) => x._id === s) || { quantite: 0, valeur: 0, valeurTTC: 0 };
  const p = await pertesPeriode(from, to);
  const [d0, d1] = bornes(from, to);
  const recus = await ArticleDefectueux.aggregate([
    { $match: { createdAt: { $gte: d0, $lte: d1 } } },
    { $group: { _id: null, quantite: { $sum: '$quantite' } } },
  ]);
  return {
    en_attente: { quantite: de('EN_ATTENTE').quantite, valeur: round3(de('EN_ATTENTE').valeur), valeur_ttc: round3(de('EN_ATTENTE').valeurTTC) },
    chez_fournisseur: { quantite: de('CHEZ_FOURNISSEUR').quantite, valeur: round3(de('CHEZ_FOURNISSEUR').valeur), valeur_ttc: round3(de('CHEZ_FOURNISSEUR').valeurTTC) },
    pertes: { montant: fromM(p.perteM), quantite: p.quantite, rembourse: p.rembourse },
    recus_periode: recus[0]?.quantite || 0,
  };
};

/** Quantités défectueuses en cours par article (liste des produits). */
const quantitesParStock = async (stockIds) => {
  if (!stockIds.length) return new Map();
  const r = await ArticleDefectueux.aggregate([
    { $match: { stock: { $in: stockIds.map((id) => new mongoose.Types.ObjectId(String(id))) }, statut: { $in: EN_COURS } } },
    { $group: { _id: '$stock', quantite: { $sum: '$quantite' } } },
  ]);
  return new Map(r.map((x) => [String(x._id), x.quantite]));
};

module.exports = {
  creerDepuisRetour, declarer, envoyer, remplacer, remettreEnVente, rembourser, passerEnPerte,
  lister, resume, pertesPeriode, quantitesParStock,
};
