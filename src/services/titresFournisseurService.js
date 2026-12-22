const mongoose = require('mongoose');
const ReglementFournisseur = require('../models/ReglementFournisseur');
const { AppError } = require('../utils/appError');
const { getTenant } = require('../config/tenantContext');
const { toM, fromM } = require('../utils/money');

// ============================================================
// ✅ Cahier V1.9 §13 — Traites et chèques émis aux fournisseurs
//   emis → remis (au fournisseur : le crédit libre est couvert) → débité (débit bancaire
//   confirmé, une seule fois : définitif) ; rejeté (le règlement est annulé, le montant
//   revient dans ce que je dois) ; remplacé (nouveau titre ou paiement lié à l'ancien).
//   Statuts calculés : à échéance (aujourd'hui), échu non débité (échéance passée).
//   Les frais bancaires se saisissent à part, dans les dépenses.
// ============================================================
const TITRES = ['CHEQUE', 'TRAITE'];
const EN_ATTENTE = ['emis', 'remis'];
const STATUTS = {
  emis: 'Émis (pas encore remis)', remis: 'Remis au fournisseur', a_echeance: 'À échéance', echu: 'Échu non débité',
  debite: 'Débité', rejete: 'Rejeté', annule: 'Annulé', remplace: 'Remplacé',
};
const debutJour = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const nom = (r) => `${r.mode === 'TRAITE' ? 'Traite' : 'Chèque'} ${r.reference || r.numero}`;

/** Titre encore attendu par la banque (remis, pas débité) : couvre la dette sans être définitif. */
const estTitreEnAttente = (r) => TITRES.includes(r.mode) && r.sens !== 'REMBOURSEMENT' && r.statut === 'valide' && r.etatTitre === 'remis';

const statutTitre = (r, maintenant = new Date()) => {
  if (r.statut === 'annule') return r.etatTitre === 'rejete' ? 'rejete' : r.etatTitre === 'remplace' ? 'remplace' : 'annule';
  if (!r.etatTitre || r.etatTitre === 'debite') return 'debite';
  if (r.etatTitre === 'emis') return 'emis';
  if (r.dateEcheance) {
    const ech = debutJour(r.dateEcheance);
    const auj = debutJour(maintenant);
    if (ech < auj) return 'echu';
    if (ech.getTime() === auj.getTime()) return 'a_echeance';
  }
  return 'remis';
};

const charger = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Règlement invalide');
  const r = await ReglementFournisseur.findById(id);
  if (!r) throw new AppError('Règlement introuvable', 404);
  if (!TITRES.includes(r.mode) || r.sens === 'REMBOURSEMENT') throw new AppError("Ce règlement n'est ni une traite ni un chèque émis");
  return r;
};
const suivre = (r, etat, note, userId) => { r.suiviTitre = [...(r.suiviTitre || []), { date: new Date(), etat, note: note || '', par: userId || null }]; };

const remettre = async (id, body = {}, userId) => {
  const r = await charger(id);
  if (r.statut !== 'valide' || r.etatTitre !== 'emis') throw new AppError(`${nom(r)} : déjà remis, débité ou annulé`, 409);
  r.etatTitre = 'remis';
  r.dateRemise = body.date ? new Date(body.date) : new Date();
  suivre(r, 'remis', 'Remis au fournisseur', userId);
  await r.save();
  return r;
};

const debiter = async (id, body = {}, userId) => {
  const r = await charger(id);
  if (r.statut !== 'valide') throw new AppError(`${nom(r)} est annulé`, 409);
  if (r.etatTitre === 'debite' || !r.etatTitre) throw new AppError(`${nom(r)} : débit déjà enregistré`, 409);
  if (r.etatTitre === 'emis') throw new AppError(`${nom(r)} n'a pas encore été remis au fournisseur`, 409);
  r.etatTitre = 'debite';
  r.dateDebit = body.date ? new Date(body.date) : new Date();
  if (body.compteBancaire) r.compteBancaire = String(body.compteBancaire).trim();
  suivre(r, 'debite', `Débit confirmé le ${r.dateDebit.toLocaleDateString('fr-FR')}`, userId);
  await r.save();
  return r;
};

const rejeter = async (id, body = {}, userId) => {
  const motif = String(body.motif || '').trim();
  if (!motif) throw new AppError('Le motif du rejet est obligatoire');
  const r = await charger(id);
  if (r.statut !== 'valide' || !EN_ATTENTE.includes(r.etatTitre)) throw new AppError(`${nom(r)} : seul un titre pas encore débité peut être rejeté`, 409);
  const { annulerReglement } = require('./achatService');
  await annulerReglement(r._id, `Rejeté : ${motif}`);
  const x = await ReglementFournisseur.findById(r._id);
  x.etatTitre = 'rejete';
  x.dateRejet = body.date ? new Date(body.date) : new Date();
  x.motifRejet = motif;
  suivre(x, 'rejete', motif, userId);
  await x.save();
  return x;
};

/** Remplace un titre pas encore débité par un nouveau titre (ou un autre paiement) du même montant. */
const remplacer = async (id, body = {}, userId) => {
  const motif = String(body.motif || '').trim() || 'Remplacement';
  const ancien = await charger(id);
  if (ancien.statut !== 'valide' || !EN_ATTENTE.includes(ancien.etatTitre)) throw new AppError(`${nom(ancien)} : seul un titre pas encore débité peut être remplacé`, 409);
  const ctx = getTenant() || {};
  if (String(ctx.boutique || '') !== String(ancien.boutique)) throw new AppError('Remplacez ce titre depuis la boutique qui l\'a émis', 409);
  const { annulerReglement, creerReglement } = require('./achatService');
  await annulerReglement(ancien._id, `Remplacé : ${motif}`);
  const nouveau = await creerReglement({
    fournisseurRef: ancien.fournisseurRef, sens: 'PAIEMENT', mode: body.mode || ancien.mode, montant: ancien.montant,
    reference: body.reference || '', banque: body.banque ?? ancien.banque, compteBancaire: body.compteBancaire ?? ancien.compteBancaire,
    dateEcheance: body.dateEcheance || null, date: body.date || new Date(),
    observation: `Remplace ${nom(ancien)}${motif ? ` : ${motif}` : ''}`,
    ...(ancien.ancienSolde ? { ancienSolde: ancien.ancienSolde } : ancien.avance ? { avance: true } : { affectations: ancien.affectations.map((a) => ({ depense: a.depense, montant: a.montant })) }),
  }, userId);
  nouveau.remplaceTitre = ancien._id;
  await nouveau.save();
  const a = await ReglementFournisseur.findById(ancien._id);
  a.etatTitre = 'remplace';
  a.remplacePar = nouveau._id;
  suivre(a, 'remplace', `Remplacé par ${nouveau.mode === 'TRAITE' || nouveau.mode === 'CHEQUE' ? nom(nouveau) : nouveau.numero}${motif ? ` (${motif})` : ''}`, userId);
  await a.save();
  return { ancien: a, nouveau };
};

/** Portefeuille des titres fournisseurs (filtres : statut, mode, fournisseur, banque, compte, échéance). */
const MAX_TITRES = 2000;
const lister = async (q = {}) => {
  const filtre = { mode: { $in: q.mode ? String(q.mode).split(',').filter((m) => TITRES.includes(m)) : TITRES }, sens: { $ne: 'REMBOURSEMENT' }, etatTitre: { $ne: null } };
  if (q.fournisseur && mongoose.isValidObjectId(q.fournisseur)) filtre.fournisseurRef = q.fournisseur;
  const rx = (v) => new RegExp(String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (q.banque) filtre.banque = rx(q.banque);
  if (q.compteBancaire) filtre.compteBancaire = rx(q.compteBancaire);
  if (q.echeanceDu || q.echeanceAu) {
    filtre.dateEcheance = {};
    if (q.echeanceDu) filtre.dateEcheance.$gte = debutJour(q.echeanceDu);
    if (q.echeanceAu) { const f = debutJour(q.echeanceAu); f.setDate(f.getDate() + 1); filtre.dateEcheance.$lt = f; }
  }
  // ✅ V1.9 §19 : totaux sur TOUS les titres filtrés ; seul l'affichage est limité (MAX_TITRES)
  const statuts = String(q.statut || '').split(',').filter(Boolean);
  const tous = (await ReglementFournisseur.find(filtre).sort({ dateEcheance: 1, date: -1 }).lean())
    .map((r) => ({ ...r, statutTitre: statutTitre(r), libelleStatut: STATUTS[statutTitre(r)] }))
    .filter((r) => !statuts.length || statuts.includes(r.statutTitre) || (statuts.includes('attente') && r.statut === 'valide' && EN_ATTENTE.includes(r.etatTitre)));
  const visibles = await ReglementFournisseur.populate(tous.slice(0, MAX_TITRES), [
    { path: 'fournisseurRef', select: 'reference nom telephone' }, { path: 'affectations.depense', select: 'numero factureNumero' },
    { path: 'createdBy', select: 'username firstName lastName' }, { path: 'remplacePar remplaceTitre', select: 'numero reference mode' },
  ]);
  const Boutique = require('../models/Boutique');
  const bouts = new Map((await Boutique.find({ _id: { $in: [...new Set(visibles.map((r) => String(r.boutique)))] } }).select('nom').lean()).map((b) => [String(b._id), b.nom]));
  const lignes = visibles.map((r) => ({ ...r, boutiqueNom: bouts.get(String(r.boutique)) || '' }));
  const somme = (f) => fromM(tous.filter(f).reduce((s, r) => s + toM(r.montant), 0));
  return {
    lignes, total: tous.length, tronque: tous.length > MAX_TITRES,
    totaux: {
      attente: somme((r) => r.statut === 'valide' && EN_ATTENTE.includes(r.etatTitre)),
      echu: somme((r) => r.statutTitre === 'echu'),
      debite: somme((r) => r.statutTitre === 'debite'),
      rejete: somme((r) => r.statutTitre === 'rejete'),
    },
  };
};

module.exports = { remettre, debiter, rejeter, remplacer, lister, statutTitre, estTitreEnAttente, STATUTS, EN_ATTENTE, TITRES };
