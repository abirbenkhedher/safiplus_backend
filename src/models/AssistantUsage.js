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

// ============================================================
// ✅ Journal de TOUTES les questions (backoffice super admin uniquement) :
//    qui (employé, société, boutique), où (page), quoi (question, réponse), comment
//    (IA, cache, erreur). Effacé automatiquement après 90 jours (TTL).
//    Aucune API société ne le lit : seul /api/assistant/journal* (super admin).
// ============================================================
const SOURCES = ['ia', 'cache', 'erreur'];
const journalSchema = new mongoose.Schema({
  organisation: { type: mongoose.Schema.Types.ObjectId, ref: 'Organisation', default: null },
  boutique: { type: mongoose.Schema.Types.ObjectId, ref: 'Boutique', default: null },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  userNom: { type: String, default: '' }, // nom au moment de la question (le compte peut changer ensuite)
  role: String,
  page: String,
  espace: String,
  question: String,
  erreur: String, // message d'erreur expliqué (bouton « Pourquoi ? »)
  reponse: String,
  trouve: { type: Boolean, default: null },
  source: { type: String, enum: SOURCES, default: 'ia' },
  codeErreur: { type: String, default: '' }, // ASSISTANT_SATURE, ASSISTANT_ERREUR…
  creeLe: { type: Date, default: Date.now, expires: 90 * 24 * 3600 },
});
journalSchema.index({ organisation: 1, user: 1, creeLe: -1 });
journalSchema.index({ user: 1, creeLe: -1 });

// ============================================================
// ✅ Cache des réponses : même question isolée (sans conversation), même page, même
//    rôle et mêmes droits → réponse réutilisée SANS appel à l'IA (économie de tokens).
//    Gardé 7 jours (TTL) ; seulement les réponses trouvées.
// ============================================================
const cacheSchema = new mongoose.Schema({
  cle: { type: String, required: true, unique: true },
  data: { type: mongoose.Schema.Types.Mixed, required: true }, // { reponse, liens, videos, trouve }
  utilisations: { type: Number, default: 0 },
  creeLe: { type: Date, default: Date.now, expires: 7 * 24 * 3600 },
});

module.exports = {
  AssistantCompteur: mongoose.model('AssistantCompteur', compteurSchema),
  AssistantQuestion: mongoose.model('AssistantQuestion', questionSchema),
  AssistantJournal: mongoose.model('AssistantJournal', journalSchema),
  AssistantCache: mongoose.model('AssistantCache', cacheSchema),
  TYPES_RETOUR: TYPES,
};
