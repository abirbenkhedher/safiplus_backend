const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ BON DE RÉCEPTION FOURNISSEUR (BRF-AAAA-0001)
// Créé depuis un bon de commande fournisseur validé, éventuellement partiel
// (on reçoit 60 sur 100), ou directement (livraison sans bon de commande : les
// livraisons du mois sont regroupées en une facture d'achat à la fin du mois).
// Validé dès sa création : c'est LUI qui fait l'entrée
// en stock, au prix HT du bon de commande. La facture d'achat qui le reprend
// ne refait pas l'entrée : elle corrige seulement le coût si le prix diffère.
//   valide → facture (repris par une facture d'achat) | annule
// ============================================================
const STATUTS = ['valide', 'facture', 'annule'];

const ligneSchema = new mongoose.Schema({
  ligneCommande: { type: mongoose.Schema.Types.ObjectId, default: null }, // _id de la ligne du bon de commande
  stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null }, // null = ligne libre
  designation: { type: String, trim: true, required: true },
  quantite: { type: Number, required: true, min: [0.001, 'Quantité invalide'] },
  prixUnitaire: { type: Number, required: true, min: 0 }, // HT (coût d'entrée en stock)
  tauxTVA: { type: Number, default: 0, min: 0, max: 100 },
  mouvementStock: { type: mongoose.Schema.Types.ObjectId, ref: 'MouvementStock', default: null },
}, { _id: true });

const receptionSchema = new mongoose.Schema({
  numero: { type: String, trim: true, required: true },
  statut: { type: String, enum: STATUTS, default: 'valide', index: true },
  date: { type: Date, default: Date.now, index: true },
  // null = réception directe (livraison sans bon de commande, facturée plus tard avec les autres)
  commande: { type: mongoose.Schema.Types.ObjectId, ref: 'CommandeFournisseur', default: null, index: true },
  referenceFournisseur: { type: String, trim: true, default: '' }, // n° du bon de livraison du fournisseur
  fournisseurRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Fournisseur', default: null },
  fournisseur: { type: String, trim: true, default: '' },
  lignes: { type: [ligneSchema], default: [] },
  // ✅ 2026-12-28 : destination de l'achat ('' = non précisée) : produits de vente, pièces atelier, les deux
  destination: { type: String, enum: ['', 'vente', 'reparation', 'mixte'], default: '' },
  totalHT: { type: Number, default: 0 },
  facture: { type: mongoose.Schema.Types.ObjectId, ref: 'Depense', default: null, index: true },
  modeStockApplique: { type: String, default: null },
  observation: { type: String, trim: true, default: '' },
  motifAnnulation: { type: String, trim: true, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  annuleLe: { type: Date, default: null },
  annulePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

receptionSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
receptionSchema.index({ organisation: 1, boutique: 1, numero: 1 }, { unique: true });

receptionSchema.pre('validate', function () {
  const r3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
  this.totalHT = r3((this.lignes || []).reduce((s, l) => s + Number(l.prixUnitaire) * Number(l.quantite), 0));
});

const ReceptionFournisseur = mongoose.model('ReceptionFournisseur', receptionSchema);
ReceptionFournisseur.STATUTS = STATUTS;
module.exports = ReceptionFournisseur;
