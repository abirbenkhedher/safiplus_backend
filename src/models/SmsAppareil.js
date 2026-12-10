const crypto = require('crypto');
const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ TÉLÉPHONE SMS d'une boutique (passerelle Android « Safiteck SMS »)
//  - Le téléphone envoie les SMS de SA boutique avec sa propre carte SIM.
//  - Il se connecte avec un jeton secret (montré une seule fois, dans le QR code) :
//    seule son empreinte SHA-256 est gardée en base.
//  - dernierSignal : mis à jour à chaque appel du téléphone (voyant connecté / déconnecté).
// ============================================================
const PREFIXE_JETON = 'sms_';
const CONNECTE_MS = 2 * 60 * 1000; // connecté = signal il y a moins de 2 minutes

const empreinte = (jeton) => crypto.createHash('sha256').update(String(jeton || '')).digest('hex');

const smsAppareilSchema = new mongoose.Schema({
  nom: { type: String, trim: true, default: 'Téléphone SMS', maxlength: 60 },
  jetonEmpreinte: { type: String, required: true, unique: true, select: false },
  actif: { type: Boolean, default: true },
  dernierSignal: { type: Date, default: null },
  batterie: { type: Number, default: null, min: 0, max: 100 },
  enCharge: { type: Boolean, default: null },
  reseau: { type: String, trim: true, default: '', maxlength: 60 },
  modele: { type: String, trim: true, default: '', maxlength: 80 },
  versionApp: { type: String, trim: true, default: '', maxlength: 20 },
  creePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

smsAppareilSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });

smsAppareilSchema.virtual('connecte').get(function () {
  return !!this.dernierSignal && Date.now() - new Date(this.dernierSignal).getTime() < CONNECTE_MS;
});

/** Nouveau jeton (à mettre dans le QR code ; jamais stocké en clair). */
smsAppareilSchema.statics.nouveauJeton = () => PREFIXE_JETON + crypto.randomBytes(32).toString('hex');
smsAppareilSchema.statics.empreinte = empreinte;
smsAppareilSchema.statics.CONNECTE_MS = CONNECTE_MS;
smsAppareilSchema.statics.estConnecte = (a) => !!a?.dernierSignal && Date.now() - new Date(a.dernierSignal).getTime() < CONNECTE_MS;

/**
 * Crée un téléphone pour une boutique. Retourne { appareil, jeton } :
 * le jeton n'est rendu qu'ici (QR code), il ne peut plus être relu ensuite.
 */
smsAppareilSchema.statics.creer = async function ({ organisation, boutique, nom, creePar }) {
  const jeton = this.nouveauJeton();
  const appareil = await this.create({ organisation, boutique, nom: nom || 'Téléphone SMS', creePar, jetonEmpreinte: empreinte(jeton) });
  return { appareil, jeton };
};

module.exports = mongoose.model('SmsAppareil', smsAppareilSchema);
