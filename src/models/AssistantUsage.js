const mongoose = require('mongoose');

// ============================================================
// ✅ Assistant IA : compteurs de questions par jour (quota) +
//    retours utiles pour améliorer la base de connaissances :
//      - SANS_REPONSE : l'assistant n'a pas trouvé
//      - AVIS_NEGATIF / AVIS_POSITIF : 👎 / 👍 de l'utilisateur
// Aucune donnée de la société dedans : question, réponse, page, rôle.
// Pas de plugin tenant : lu par le super admin (backoffice).
// Effacés automatiquement (TTL) : compteurs après 7 jours, retours après 90 jours.
// ============================================================
const compteurSchema = new mongoose.Schema({
  cle: { type: String, required: true }, // "org:<id>" ou "user:<id>"
  jour: { type: String, required: true }, // AAAA-MM-JJ
  nb: { type: Number, default: 0 },
  creeLe: { type: Date, default: Date.now, expires: 7 * 24 * 3600 },
});
compteurSchema.index({ cle: 1, jour: 1 }, { unique: true });

const TYPES = ['SANS_REPONSE', 'AVIS_NEGATIF', 'AVIS_POSITIF'];
const questionSchema = new mongoose.Schema({
  type: { type: String, enum: TYPES, default: 'SANS_REPONSE', index: true },
  organisation: { type: mongoose.Schema.Types.ObjectId, ref: 'Organisation', index: true },
  role: String,
  page: String,
  question: String,
  erreur: String, // message d'erreur expliqué (bouton « Pourquoi ? »)
  reponse: String,
  traite: { type: Boolean, default: false, index: true },
  creeLe: { type: Date, default: Date.now, expires: 90 * 24 * 3600 },
});

module.exports = {
  AssistantCompteur: mongoose.model('AssistantCompteur', compteurSchema),
  AssistantQuestion: mongoose.model('AssistantQuestion', questionSchema),
  TYPES_RETOUR: TYPES,
};
