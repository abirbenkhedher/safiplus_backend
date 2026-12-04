const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ §2.5 LOT DE FACTURATION (LF-AAAA-0001) = une « clôture de facturation »
//   Indépendante de la clôture de caisse : une journée ou une période traitée,
//   le mode choisi, les factures créées et les tickets repris. Une clôture partielle
//   ne masque pas les tickets restants (ils restent « non facturés »).
// ============================================================
const lotSchema = new mongoose.Schema({
  numero: { type: String, required: true, trim: true },
  mode: { type: String, enum: ['individuel', 'client', 'journee', 'selection'], required: true },
  du: { type: Date, default: null },
  au: { type: Date, default: null },
  factures: [{ type: mongoose.Schema.Types.ObjectId, ref: 'DocumentVente' }],
  nombreTickets: { type: Number, default: 0 },
  totalHT: { type: Number, default: 0 },
  totalTVA: { type: Number, default: 0 },
  totalTTC: { type: Number, default: 0 },
  statut: { type: String, enum: ['valide', 'annule'], default: 'valide' }, // annulé quand toutes ses factures le sont
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

lotSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
lotSchema.index({ organisation: 1, boutique: 1, numero: 1 }, { unique: true });

module.exports = mongoose.model('LotFacturation', lotSchema);
