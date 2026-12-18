const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ Alerte « limite de crédit atteinte » : une par employé et par année.
// Montrée en popup aux administrateurs, UNE SEULE FOIS par administrateur (vuPar).
// ============================================================
const alerteCreditSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  annee: { type: Number, required: true },
  plafond: { type: Number, default: 0 },
  utilise: { type: Number, default: 0 },
  vuPar: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
}, { timestamps: true });

alerteCreditSchema.plugin(tenantPlugin, { scope: 'organisation' });
alerteCreditSchema.index({ organisation: 1, user: 1, annee: 1 }, { unique: true });

module.exports = mongoose.model('AlerteCredit', alerteCreditSchema);
