const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

const mouvementStockSchema = new mongoose.Schema({
  stock: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Stock',
    required: true,
    index: true,
  },

  // models/MouvementStock.js
type: {
  type: String,
  enum: [
    'AJOUT_MANUEL',
    'RETRAIT_MANUEL',
    'RETRAIT_REPARATION',
    'RESTAURATION_REPARATION',   // ✅ NOUVEAU
    'ANNULATION_CONSOMMATION',   // ✅ NOUVEAU
    'AJUSTEMENT',
    'CREATION',
    // ✅ Module atelier
    'ENTREE_ACHAT',
    'ANNULATION_ACHAT',
    'TRANSFERT_SORTIE',
    'TRANSFERT_ENTREE',
    'INVENTAIRE',
    // ✅ Gestion commerciale
    'SORTIE_VENTE',
    'RETOUR_VENTE',
    // ✅ Achats : retour d'articles au fournisseur
    'RETOUR_FOURNISSEUR',
    // ✅ Vente occasion : achat / vente / retour d'un appareil, pièces utilisées dessus
    'ACHAT_OCCASION',
    'ANNULATION_ACHAT_OCCASION',
    'VENTE_OCCASION',
    'RETOUR_OCCASION',
    'FRAIS_OCCASION',
    // ✅ Articles défectueux : retour client non remis en vente (quantité 0), retrait du stock
    //    vers les défectueux, remplacement / remise en vente depuis les défectueux
    'RETOUR_DEFECTUEUX',
    'MISE_DEFECTUEUX',
    'REMPLACEMENT_GARANTIE',
  ],
  required: true,
  index: true,
},

  // ✅ Valorisation du mouvement (coût unitaire retenu)
  coutUnitaire: { type: Number, default: null },
  // ✅ Cahier V1.9 §3 : CMUP de l'article juste après une entrée (évolution du CMUP ; null avant le 21/12/2026)
  cmpApres: { type: Number, default: null },
  // ✅ Référence source (facture, déclaration, transfert...)
  sourceType: { type: String, default: null },
  sourceId: { type: mongoose.Schema.Types.ObjectId, default: null },

  quantite: {
    type: Number,
    required: true,
  },
  quantiteAvant: { type: Number, required: true },
  quantiteApres: { type: Number, required: true },

  reparationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Reparation',
    default: null,
    index: true,
  },

  motif: { type: String, trim: true, default: '' },

  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
}, { timestamps: true });

// ✅ Multi-tenant (doit être déclaré AVANT les autres hooks)
mouvementStockSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });

mouvementStockSchema.index({ createdAt: -1 });
mouvementStockSchema.index({ stock: 1, createdAt: -1 });

module.exports = mongoose.model('MouvementStock', mouvementStockSchema);