const mongoose = require('mongoose');

// ============================================================
// ✅ Abonnement aux notifications push (un par navigateur / appareil)
// Pas de plugin tenant : géré par le serveur (tâche de rappel) ; l'organisation et
// les boutiques sont lues sur l'utilisateur au moment de l'envoi.
// Un même navigateur (PC partagé de la boutique) est rattaché au DERNIER utilisateur connecté.
// ============================================================
const pushSubscriptionSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  endpoint: { type: String, required: true, unique: true },
  keys: {
    p256dh: { type: String, required: true },
    auth: { type: String, required: true },
  },
  userAgent: { type: String, default: '' },
  dernierEnvoi: { type: Date, default: null },
}, { timestamps: true });

module.exports = mongoose.model('PushSubscription', pushSubscriptionSchema);
