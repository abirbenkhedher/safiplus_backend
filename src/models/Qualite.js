const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ Qualité d'une pièce, propre à un type d'article
//    (LCD : Original / OLED / TFT — Batterie : Original / Adaptable).
//    Même principe que Modèle ↔ Marque. Partagée par toutes les boutiques.
// ============================================================
const qualiteSchema = new mongoose.Schema({
  nom: { type: String, required: [true, 'Le nom de la qualité est obligatoire'], trim: true },
  typeArticle: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'TypeArticle',
    required: [true, "Le type d'article est obligatoire"],
  },
  ordre: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

// ✅ Multi-tenant (doit être déclaré AVANT les autres hooks)
qualiteSchema.plugin(tenantPlugin, { scope: 'organisation' });

// Une qualité est unique par type d'article (casse ignorée)
qualiteSchema.index(
  { organisation: 1, typeArticle: 1, nom: 1 },
  { unique: true, collation: { locale: 'fr', strength: 2 } }
);

module.exports = mongoose.model('Qualite', qualiteSchema);
