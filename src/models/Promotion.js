const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ PRIX PROMOTIONNEL PROGRAMMÉ
// Une promotion = un article d'une boutique, un prix (ou une remise en %), du jour
// dateDebut au jour dateFin inclus (jours « AAAA-MM-JJ », heure de la boutique).
// Le prix de vente normal de l'article n'est JAMAIS modifié : pendant la période la
// vente propose le prix promo, après la date de fin le prix normal revient tout seul.
// Arrêtée avant la fin : arreteeLe renseigné (plus jamais proposée).
// Plusieurs articles / boutiques créés ensemble partagent le même `groupe`.
// ============================================================
const TYPES = ['prix', 'remise']; // prix : nouveau prix ; remise : % sur le prix normal

const promotionSchema = new mongoose.Schema({
  stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', required: true, index: true },
  reference: { type: String, trim: true, default: '' },
  designation: { type: String, trim: true, default: '' },
  libelle: { type: String, trim: true, default: '' }, // ex. « Soldes d'hiver »
  // ⚠️ Pas « valeur » : ce nom est retiré des réponses pour ceux qui ne voient pas les coûts
  typePromo: { type: String, enum: TYPES, default: 'prix' },
  valeurPromo: { type: Number, required: true, min: 0 }, // prix (même base que le prix de vente) ou %
  dateDebut: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  dateFin: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  groupe: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  arreteeLe: { type: Date, default: null },
  arreteePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

promotionSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
promotionSchema.index({ boutique: 1, stock: 1, dateDebut: 1, dateFin: 1 });

const Promotion = mongoose.model('Promotion', promotionSchema);
Promotion.TYPES = TYPES;
module.exports = Promotion;
