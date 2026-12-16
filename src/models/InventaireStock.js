const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ INVENTAIRE ENREGISTRÉ (historique) : toutes les lignes comptées,
// avec ou sans écart. Les écarts sont aussi des mouvements de stock
// (type INVENTAIRE, sourceType « Inventaire », sourceId = cet inventaire).
// ============================================================
const ligneSchema = new mongoose.Schema({
  stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', required: true },
  designation: { type: String, trim: true, default: '' },
  reference: { type: String, trim: true, default: '' },
  avant: { type: Number, default: 0 },        // stock théorique
  compte: { type: Number, default: 0 },       // quantité comptée
  ecart: { type: Number, default: 0 },        // compte − avant
  coutUnitaire: { type: Number, default: 0 }, // coût HT retenu pour l'écart
  valeur: { type: Number, default: 0 },       // écart × coût (HT)
}, { _id: false });

const inventaireStockSchema = new mongoose.Schema({
  date: { type: Date, default: Date.now, index: true },
  motif: { type: String, trim: true, default: 'Inventaire' },
  lignes: { type: [ligneSchema], default: [] },
  nbArticles: { type: Number, default: 0 },
  nbEcarts: { type: Number, default: 0 },
  valeurEcarts: { type: Number, default: 0 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

inventaireStockSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });

module.exports = mongoose.model('InventaireStock', inventaireStockSchema);
