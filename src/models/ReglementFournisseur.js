const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ RÈGLEMENT FOURNISSEUR (RF-AAAA-0001)
//   PAIEMENT      : on paie le fournisseur, réparti sur ses factures d'achat à crédit
//   REMBOURSEMENT : le fournisseur nous rend de l'argent (crédit né d'un avoir)
// Espèces : comptées dans la caisse ouverte (sortie / entrée).
// ============================================================
const MODES = ['ESPECES', 'CHEQUE', 'TRAITE', 'VIREMENT', 'CARTE'];
const SENS = ['PAIEMENT', 'REMBOURSEMENT'];

const reglementFournisseurSchema = new mongoose.Schema({
  numero: { type: String, trim: true, required: true },
  sens: { type: String, enum: SENS, default: 'PAIEMENT' },
  fournisseurRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Fournisseur', required: true, index: true },
  date: { type: Date, default: Date.now, index: true },
  mode: { type: String, enum: MODES, required: true },
  montant: { type: Number, required: true, min: [0.001, 'Montant invalide'] },
  reference: { type: String, trim: true, default: '' }, // n° de chèque, de virement…
  dateEcheance: { type: Date, default: null },          // chèque / traite
  affectations: [{
    _id: false,
    depense: { type: mongoose.Schema.Types.ObjectId, ref: 'Depense', required: true },
    montant: { type: Number, required: true },
  }],
  observation: { type: String, trim: true, default: '' },
  // ✅ Avance payée sur un bon de livraison pas encore facturé : sans affectation tant que
  //    la facture n'existe pas ; reprise automatiquement par la facture du mois.
  reception: { type: mongoose.Schema.Types.ObjectId, ref: 'ReceptionFournisseur', default: null, index: true },
  statut: { type: String, enum: ['valide', 'annule'], default: 'valide', index: true },
  motifAnnulation: { type: String, trim: true, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  annuleLe: { type: Date, default: null },
  // ✅ Cahier V1.9 §13 — traites et chèques émis au fournisseur
  //   etatTitre : emis (préparé, pas encore remis : le crédit libre n'est pas encore couvert),
  //   remis (remis au fournisseur, en attente du débit), debite (débit confirmé, définitif),
  //   rejete / remplace (règlement annulé). null = ancien titre ou autre mode : définitif.
  //   « à échéance » et « échu non débité » se calculent avec la date d'échéance.
  etatTitre: { type: String, enum: ['emis', 'remis', 'debite', 'rejete', 'remplace', null], default: null },
  banque: { type: String, trim: true, default: '' },
  compteBancaire: { type: String, trim: true, default: '' }, // compte débité (texte libre)
  dateEmission: { type: Date, default: null },
  dateRemise: { type: Date, default: null },
  dateDebit: { type: Date, default: null },
  dateRejet: { type: Date, default: null },
  motifRejet: { type: String, trim: true, default: '' },
  remplacePar: { type: mongoose.Schema.Types.ObjectId, ref: 'ReglementFournisseur', default: null },
  remplaceTitre: { type: mongoose.Schema.Types.ObjectId, ref: 'ReglementFournisseur', default: null },
  // ✅ Avance payée au fournisseur sans facture (pas de réception) : diminue ce que je lui dois
  avance: { type: Boolean, default: false },
  // ✅ Cahier V1.9 §14 : paiement d'une ancienne dette sans document (pas d'affectation)
  ancienSolde: { type: mongoose.Schema.Types.ObjectId, ref: 'AncienSolde', default: null, index: true },
  suiviTitre: [{
    _id: false,
    date: { type: Date, default: Date.now },
    etat: { type: String, trim: true },
    note: { type: String, trim: true, default: '' },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  }],
}, { timestamps: true });

reglementFournisseurSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
reglementFournisseurSchema.index({ organisation: 1, boutique: 1, numero: 1 }, { unique: true });

const ReglementFournisseur = mongoose.model('ReglementFournisseur', reglementFournisseurSchema);
ReglementFournisseur.MODES = MODES;
ReglementFournisseur.SENS = SENS;
module.exports = ReglementFournisseur;
