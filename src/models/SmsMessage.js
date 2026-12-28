const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ SMS aux clients : FILE D'ATTENTE + HISTORIQUE (un document par SMS)
//
//  statut :
//   en_attente → le téléphone de la boutique ne l'a pas encore pris
//   reserve    → pris par le téléphone, résultat attendu (2 min, sinon remis en attente)
//   envoye     → parti de la SIM
//   delivre    → reçu par le client (accusé de réception)
//   echec      → abandonné (3 essais, numéro refusé, trop ancien…)
//
//  canal :
//   appareil → téléphone Android de la boutique (passerelle Safiteck)
//   textbee  → ancienne passerelle de la plateforme (transition)
// ============================================================
const STATUTS = ['en_attente', 'reserve', 'envoye', 'delivre', 'echec'];
const CANAUX = ['appareil', 'textbee'];

const smsMessageSchema = new mongoose.Schema({
  telephone: { type: String, required: true, trim: true },
  message: { type: String, required: true, maxlength: 1000 },
  clientNom: { type: String, trim: true, default: '' },
  origine: {
    type: { type: String, enum: ['reparation', 'manuel', 'test', 'relance'], default: 'manuel' }, // relance = relance d'un client perdu
    reparation: { type: mongoose.Schema.Types.ObjectId, ref: 'Reparation', default: null },
    numero: { type: String, default: '' },
    statut: { type: String, default: '' }, // libellé du statut de réparation
  },
  canal: { type: String, enum: CANAUX, required: true },
  statut: { type: String, enum: STATUTS, default: 'en_attente', index: true },
  appareil: { type: mongoose.Schema.Types.ObjectId, ref: 'SmsAppareil', default: null },
  essais: { type: Number, default: 0 },
  reserveJusqua: { type: Date, default: null },
  parties: { type: Number, default: 1 }, // nombre de SMS facturés par l'opérateur
  erreur: { type: String, default: null },
  envoyeLe: { type: Date, default: null },
  delivreLe: { type: Date, default: null },
  creePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

smsMessageSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });

// File du téléphone : plus ancien d'abord
smsMessageSchema.index({ boutique: 1, canal: 1, statut: 1, createdAt: 1 });
// Historique et quota mensuel
smsMessageSchema.index({ organisation: 1, createdAt: -1 });

smsMessageSchema.statics.STATUTS = STATUTS;
smsMessageSchema.statics.CANAUX = CANAUX;

module.exports = mongoose.model('SmsMessage', smsMessageSchema);
