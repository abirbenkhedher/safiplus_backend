const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ Cahier V1.9 §14 — Anciennes créances et dettes sans document (AS-AAAA-0001)
//   Reprise d'un solde d'avant SAFITECK (OUVERTURE), crédit libre sans facture enregistrée
//   (CREDIT_LIBRE) ou régularisation autorisée (REGULARISATION, administrateur).
//   tiers = client (il nous doit) ou fournisseur (nous lui devons).
//   sens AUGMENTE : ajoute au reste à payer ; DIMINUE (régularisation seulement) : le réduit.
//   Aucun achat, vente, mouvement de stock, dépense, chiffre d'affaires ni bénéfice :
//   seul le compte du tiers change. Réglé par des règlements ordinaires (espèces, traite,
//   chèque…) qui portent `ancienSolde` ; montantRegle = somme de ces règlements valides.
//   Jamais supprimé : annulation avec motif, seulement sans règlement valide.
// ============================================================
const TYPES = ['OUVERTURE', 'CREDIT_LIBRE', 'REGULARISATION'];

const ancienSoldeSchema = new mongoose.Schema({
  numero: { type: String, trim: true, required: true },
  tiers: { type: String, enum: ['client', 'fournisseur'], required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null, index: true },
  fournisseurRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Fournisseur', default: null, index: true },
  type: { type: String, enum: TYPES, default: 'OUVERTURE' },
  sens: { type: String, enum: ['AUGMENTE', 'DIMINUE'], default: 'AUGMENTE' },
  dateOrigine: { type: Date, required: true },
  montant: { type: Number, required: true, min: [0.001, 'Montant invalide'] },
  montantRegle: { type: Number, default: 0 },
  motif: { type: String, trim: true, required: [true, 'Le motif est obligatoire'] },
  observation: { type: String, trim: true, default: '' },
  dateEcheance: { type: Date, default: null },
  referenceExterne: { type: String, trim: true, default: '' }, // n° de l'ancienne facture, du carnet…
  statut: { type: String, enum: ['valide', 'annule'], default: 'valide', index: true },
  motifAnnulation: { type: String, trim: true, default: '' },
  annuleLe: { type: Date, default: null },
  annulePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

ancienSoldeSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
ancienSoldeSchema.index({ organisation: 1, boutique: 1, numero: 1 }, { unique: true });

const AncienSolde = mongoose.model('AncienSolde', ancienSoldeSchema);
AncienSolde.TYPES = TYPES;
module.exports = AncienSolde;
