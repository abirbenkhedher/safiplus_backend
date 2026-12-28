const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ RELANCE D'UN CLIENT (clients perdus, contrôle batterie, protection d'écran)
// Une ligne par relance faite (SMS, WhatsApp, appel) ou par client écarté (« ignoré »).
// Sert à ne pas relancer deux fois le même client trop tôt, et à mesurer
// combien de clients sont revenus après une relance.
// ============================================================
const relanceClientSchema = new mongoose.Schema({
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  motif: { type: String, enum: ['perdu', 'batterie', 'protection'], required: true },
  canal: { type: String, enum: ['sms', 'whatsapp', 'appel', 'ignore'], required: true },
  message: { type: String, trim: true, default: '', maxlength: 1000 },
  boutique: { type: mongoose.Schema.Types.ObjectId, ref: 'Boutique', default: null },
  sms: { type: mongoose.Schema.Types.ObjectId, ref: 'SmsMessage', default: null },
  par: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  date: { type: Date, default: Date.now, index: true },
}, { timestamps: true });

relanceClientSchema.plugin(tenantPlugin, { scope: 'organisation' });
relanceClientSchema.index({ organisation: 1, client: 1, date: -1 });

module.exports = mongoose.model('RelanceClient', relanceClientSchema);
