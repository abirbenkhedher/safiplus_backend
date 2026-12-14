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
}, { timestamps: true });

reglementFournisseurSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
reglementFournisseurSchema.index({ organisation: 1, boutique: 1, numero: 1 }, { unique: true });

const ReglementFournisseur = mongoose.model('ReglementFournisseur', reglementFournisseurSchema);
ReglementFournisseur.MODES = MODES;
ReglementFournisseur.SENS = SENS;
module.exports = ReglementFournisseur;
