const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ GARDIEN ANTI-FRAUDE : alerte « vérifiée » par un administrateur
// Les alertes sont recalculées à chaque consultation (rien n'est stocké) ; seule la
// décision de l'administrateur est gardée, par clé d'alerte (ex. « sous-cout:<vente>:<ligne> »).
// ============================================================
const gardienVuSchema = new mongoose.Schema({
  cle: { type: String, required: true, trim: true },
  vuPar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  vuLe: { type: Date, default: Date.now },
  note: { type: String, trim: true, default: '', maxlength: 500 },
}, { timestamps: true });

gardienVuSchema.plugin(tenantPlugin, { scope: 'organisation' });
gardienVuSchema.index({ organisation: 1, cle: 1 }, { unique: true });

module.exports = mongoose.model('GardienVu', gardienVuSchema);
