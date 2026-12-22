const mongoose = require('mongoose');
const Reglement = require('../models/Reglement');
const { AppError } = require('../utils/appError');
const { getTenant } = require('../config/tenantContext');
const { toM, fromM } = require('../utils/money');

// ============================================================
// ✅ Cahier V1.9 §6 / §18 — Cycle des traites et chèques CLIENTS
//   reçu (en portefeuille) → remis à la banque → encaissé (date réelle, une seule fois)
//   rejeté (impayé)        → règlement annulé : le montant revient dans le crédit libre
//   remplacé               → règlement annulé et lié au nouveau titre / paiement (seul l'actif compte)
//   « À échéance » et « Échu non encaissé » sont calculés avec la date d'échéance :
//   l'échéance seule ne change rien (ni banque, ni crédit libre).
//   L'encaissement ne modifie pas le crédit libre (déjà déduit à la réception) : il retire
//   seulement le titre des montants en attente.
// ============================================================
const TITRES = Reglement.MODES_ECHEANCE; // ['CHEQUE', 'TRAITE']
const EN_ATTENTE = ['en_portefeuille', 'remis_banque'];
const STATUTS = {
  en_portefeuille: 'Reçu, en portefeuille', remis_banque: 'Remis à la banque', a_echeance: 'À échéance',
  echu: 'Échu non encaissé', encaisse: 'Encaissé', rejete: 'Rejeté', annule: 'Annulé', remplace: 'Remplacé',
};
const debutJour = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };

/** Statut affiché d'un titre (calculé pour « à échéance » / « échu »). */
const statutTitre = (r, maintenant = new Date()) => {
  if (r.statut === 'annule') return r.etatCheque === 'impaye' ? 'rejete' : r.etatCheque === 'remplace' ? 'remplace' : 'annule';
  if (r.etatCheque === 'encaisse') return 'encaisse';
  if (r.dateEcheance) {
    const ech = debutJour(r.dateEcheance);
    const auj = debutJour(maintenant);
    if (ech < auj) return 'echu';
    if (ech.getTime() === auj.getTime()) return 'a_echeance';
  }
  return r.etatCheque === 'remis_banque' ? 'remis_banque' : 'en_portefeuille';
};

const chargerTitre = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Titre invalide');
  const r = await Reglement.findById(id);
  if (!r || !TITRES.includes(r.mode) || r.sens === 'REMBOURSEMENT') throw new AppError('Chèque ou traite introuvable', 404);
  return r;
};
const attendu = (r) => {
  if (r.statut !== 'valide') throw new AppError(`Ce titre est déjà ${STATUTS[statutTitre(r)].toLowerCase()}`, 409);
  if (!EN_ATTENTE.includes(r.etatCheque)) throw new AppError(`Ce titre est déjà ${STATUTS[statutTitre(r)].toLowerCase()}`, 409);
};
const dateSaisie = (v, nom) => {
  if (!v) return new Date();
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new AppError(`${nom} invalide`);
  if (d > new Date(Date.now() + 60 * 1000)) throw new AppError(`${nom} : pas dans le futur`);
  return d;
};

/** Remise à la banque (compte de destination). */
const remettre = async (id, { compteBancaire, date } = {}, userId) => {
  const r = await chargerTitre(id);
  attendu(r);
  if (r.etatCheque === 'remis_banque') throw new AppError('Titre déjà remis à la banque', 409);
  const quand = dateSaisie(date, 'Date de remise');
  const maj = await Reglement.findOneAndUpdate(
    { _id: r._id, statut: 'valide', etatCheque: 'en_portefeuille' },
    { $set: { etatCheque: 'remis_banque', dateRemise: quand, compteBancaire: String(compteBancaire || r.compteBancaire || '').trim() },
      $push: { suiviTitre: { date: quand, etat: 'remis_banque', note: String(compteBancaire || '').trim(), par: userId } } },
    { new: true }
  );
  if (!maj) throw new AppError('Titre modifié entre-temps : rechargez', 409);
  return maj;
};

/** Encaissement confirmé (date réelle) : une seule fois ; le crédit libre ne bouge pas. */
const encaisser = async (id, { date, compteBancaire } = {}, userId) => {
  const r = await chargerTitre(id);
  attendu(r);
  const quand = dateSaisie(date, "Date d'encaissement");
  const maj = await Reglement.findOneAndUpdate(
    { _id: r._id, statut: 'valide', etatCheque: { $in: EN_ATTENTE } },
    { $set: { etatCheque: 'encaisse', dateEncaissement: quand, ...(compteBancaire ? { compteBancaire: String(compteBancaire).trim() } : {}) },
      $push: { suiviTitre: { date: quand, etat: 'encaisse', note: String(compteBancaire || r.compteBancaire || '').trim(), par: userId } } },
    { new: true }
  );
  if (!maj) throw new AppError('Titre déjà encaissé ou modifié entre-temps', 409);
  return maj;
};

/** Rejet (impayé) : le règlement est annulé, le montant revient dans le crédit libre. */
const rejeter = async (id, { motif, date } = {}, userId) => {
  const r = await chargerTitre(id);
  attendu(r);
  const texte = String(motif || '').trim() || 'Sans motif';
  const quand = dateSaisie(date, 'Date du rejet');
  const { annulerReglement } = require('./venteService');
  await annulerReglement(r._id, `Impayé (rejeté) : ${texte}`, userId); // « impay » → etatCheque = impaye
  return Reglement.findByIdAndUpdate(r._id, {
    $set: { etatCheque: 'impaye', dateRejet: quand, motifRejet: texte },
    $push: { suiviTitre: { date: quand, etat: 'rejete', note: texte, par: userId } },
  }, { new: true });
};

/**
 * Remplacement : nouveau titre (ou espèces, virement…) du même montant, sur les mêmes documents.
 * L'ancien est annulé puis lié au nouveau : seul le titre actif compte.
 */
const remplacer = async (id, body = {}, userId) => {
  const r = await chargerTitre(id);
  attendu(r);
  const ctx = getTenant() || {};
  if (!ctx.boutique || String(ctx.boutique) !== String(r.boutique)) {
    throw new AppError('Remplacez ce titre depuis la boutique qui l\'a reçu', 409);
  }
  const { annulerReglement, creerReglement } = require('./venteService');
  if (!Reglement.MODES.includes(body.mode) || body.mode === 'AVOIR') throw new AppError('Mode du nouveau paiement invalide');
  if (TITRES.includes(body.mode) && !String(body.reference || '').trim()) throw new AppError('Numéro du nouveau titre obligatoire');
  const motif = String(body.motif || '').trim() || 'Remplacement';
  const affectations = (r.affectations || []).map((a) => ({ document: a.document, montant: a.montant })).filter((a) => toM(a.montant) > 0);
  const montant = fromM(toM(r.montant));
  await annulerReglement(r._id, `Remplacé : ${motif}`, userId);
  const nouveau = await creerReglement({
    client: r.client, mode: body.mode, montant, affectations, auto: false, ancienSolde: r.ancienSolde || null,
    reference: body.reference, banque: body.banque, dateEcheance: body.dateEcheance || null, dateEmission: body.dateEmission || null,
    etatCheque: 'en_portefeuille', observation: `Remplace ${r.mode === 'TRAITE' ? 'la traite' : 'le chèque'} ${r.reference || r.numero}${body.observation ? ` · ${body.observation}` : ''}`,
  }, userId);
  await Reglement.updateOne({ _id: nouveau._id }, { $set: { remplaceTitre: r._id } });
  const ancien = await Reglement.findByIdAndUpdate(r._id, {
    $set: { etatCheque: 'remplace', remplacePar: nouveau._id },
    $push: { suiviTitre: { date: new Date(), etat: 'remplace', note: `${motif} → ${nouveau.numero}`, par: userId } },
  }, { new: true });
  return { ancien, nouveau };
};

/** Portefeuille des titres clients (filtres : statut, client, banque, échéance du/au, mode). */
const MAX_TITRES = 2000;
const lister = async (q = {}) => {
  const filtre = { mode: { $in: q.mode ? String(q.mode).split(',').filter((m) => TITRES.includes(m)) : TITRES }, sens: { $ne: 'REMBOURSEMENT' } };
  if (q.client && mongoose.isValidObjectId(q.client)) filtre.client = q.client;
  if (q.banque) filtre.banque = new RegExp(String(q.banque).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (q.echeanceDu || q.echeanceAu) {
    filtre.dateEcheance = {};
    if (q.echeanceDu) filtre.dateEcheance.$gte = debutJour(q.echeanceDu);
    if (q.echeanceAu) { const f = debutJour(q.echeanceAu); f.setDate(f.getDate() + 1); filtre.dateEcheance.$lt = f; }
  }
  // ✅ V1.9 §19 : totaux sur TOUS les titres filtrés ; seul l'affichage est limité (MAX_TITRES)
  const statuts = String(q.statut || '').split(',').filter(Boolean);
  const tous = (await Reglement.find(filtre).sort({ dateEcheance: 1, date: -1 }).lean())
    .map((r) => ({ ...r, statutTitre: statutTitre(r), libelleStatut: STATUTS[statutTitre(r)] }))
    .filter((r) => !statuts.length || statuts.includes(r.statutTitre) || (statuts.includes('attente') && r.statut === 'valide' && EN_ATTENTE.includes(r.etatCheque)));
  const visibles = await Reglement.populate(tous.slice(0, MAX_TITRES), [
    { path: 'client', select: 'code nom phone' }, { path: 'affectations.document', select: 'numero type' },
    { path: 'createdBy', select: 'username firstName lastName' }, { path: 'remplacePar remplaceTitre', select: 'numero reference mode' },
  ]);
  const Boutique = require('../models/Boutique');
  const bouts = new Map((await Boutique.find({ _id: { $in: [...new Set(visibles.map((r) => String(r.boutique)))] } }).select('nom').lean()).map((b) => [String(b._id), b.nom]));
  const lignes = visibles.map((r) => ({ ...r, boutiqueNom: bouts.get(String(r.boutique)) || '' }));
  const somme = (f) => fromM(tous.filter(f).reduce((s, r) => s + toM(r.montant), 0));
  return {
    lignes, total: tous.length, tronque: tous.length > MAX_TITRES,
    totaux: {
      attente: somme((r) => r.statut === 'valide' && EN_ATTENTE.includes(r.etatCheque)),
      echu: somme((r) => r.statutTitre === 'echu'),
      encaisse: somme((r) => r.statutTitre === 'encaisse'),
      rejete: somme((r) => r.statutTitre === 'rejete'),
    },
  };
};

module.exports = { remettre, encaisser, rejeter, remplacer, lister, statutTitre, STATUTS, EN_ATTENTE };
