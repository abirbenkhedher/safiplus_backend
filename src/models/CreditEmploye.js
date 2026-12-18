const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ Crédits accordés aux clients par un employé (limite annuelle par employé)
// Une ligne par document : réparation sortie avec un reste, vente comptoir payée
// en partie, vente occasion remise avec un reste. montant = ce que le client doit
// encore au moment où l'employé le laisse partir. La limite compte le TOTAL accordé
// dans l'année civile (un remboursement ne libère pas la limite).
// ============================================================
const creditEmployeSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  annee: { type: Number, required: true },
  date: { type: Date, default: Date.now },
  source: { type: String, enum: ['reparation', 'vente', 'occasion'], required: true },
  ref: { type: mongoose.Schema.Types.ObjectId, required: true },
  numero: { type: String, default: '' },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  montant: { type: Number, required: true, min: 0 },
  annule: { type: Boolean, default: false }, // document annulé / plus sorti : ne compte plus
}, { timestamps: true });

creditEmployeSchema.plugin(tenantPlugin, { scope: 'organisation' });
creditEmployeSchema.add({ boutique: { type: mongoose.Schema.Types.ObjectId, ref: 'Boutique', default: null } });
creditEmployeSchema.index({ organisation: 1, source: 1, ref: 1 }, { unique: true });
creditEmployeSchema.index({ organisation: 1, user: 1, annee: 1 });

module.exports = mongoose.model('CreditEmploye', creditEmployeSchema);
