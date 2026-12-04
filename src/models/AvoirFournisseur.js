const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ AVOIR / RETOUR FOURNISSEUR (AVF-AAAA-0001), sur une facture d'achat validée
//   nature « retour » : les articles repartent chez le fournisseur (sortie de stock
//                       au coût d'achat) et la dette baisse du montant des lignes
//   nature « avoir »  : argent seulement (remise accordée après coup, geste…)
// La dette (ou le crédit) fournisseur se lit sur la facture : montantAvoirs.
// ============================================================
const ligneSchema = new mongoose.Schema({
  ligneFacture: { type: mongoose.Schema.Types.ObjectId, required: true },
  stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null },
  designation: { type: String, trim: true, default: '' },
  quantite: { type: Number, required: true, min: [0.001, 'Quantité invalide'] },
  coutUnitaire: { type: Number, default: 0 }, // coût de revient HT de la ligne d'achat (sortie de stock)
  montant: { type: Number, default: 0 },      // part du montant payé de la ligne (TTC + frais)
  mouvementStock: { type: mongoose.Schema.Types.ObjectId, ref: 'MouvementStock', default: null },
}, { _id: true });

const avoirFournisseurSchema = new mongoose.Schema({
  numero: { type: String, trim: true, required: true },
  nature: { type: String, enum: ['retour', 'avoir'], required: true },
  facture: { type: mongoose.Schema.Types.ObjectId, ref: 'Depense', required: true, index: true },
  fournisseurRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Fournisseur', default: null, index: true },
  fournisseur: { type: String, trim: true, default: '' },
  date: { type: Date, default: Date.now, index: true },
  lignes: { type: [ligneSchema], default: [] },
  montant: { type: Number, required: true, min: [0.001, 'Montant invalide'] },
  motif: { type: String, trim: true, required: [true, 'Le motif est obligatoire'] },
  statut: { type: String, enum: ['valide'], default: 'valide' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

avoirFournisseurSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
avoirFournisseurSchema.index({ organisation: 1, boutique: 1, numero: 1 }, { unique: true });

module.exports = mongoose.model('AvoirFournisseur', avoirFournisseurSchema);
