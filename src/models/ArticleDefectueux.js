const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ ARTICLES DÉFECTUEUX (hors stock vendable)
// Un article rendu défectueux par un client (retour, échange) ou retiré du stock
// parce que défectueux. Il n'est jamais vendable ; il garde sa valeur (coût HT)
// tant qu'il attend la décision du fournisseur (garantie).
//   EN_ATTENTE        : au magasin
//   CHEZ_FOURNISSEUR  : envoyé sous garantie
//   REMPLACE          : le fournisseur l'a remplacé → retour au stock vendable, sans perte
//   REMBOURSE         : le fournisseur a remboursé → perte = coût − remboursement (souvent 0)
//   REMIS_EN_VENTE    : finalement bon (ou réparé) → retour au stock vendable, sans perte
//   PERTE             : refusé / jeté → perte = coût
// La perte compte dans le résultat à la date de la décision (resoluLe).
// ============================================================
const STATUTS = ['EN_ATTENTE', 'CHEZ_FOURNISSEUR', 'REMPLACE', 'REMBOURSE', 'REMIS_EN_VENTE', 'PERTE'];
const EN_COURS = ['EN_ATTENTE', 'CHEZ_FOURNISSEUR'];
const ORIGINES = ['RETOUR_CLIENT', 'ECHANGE', 'STOCK'];

const articleDefectueuxSchema = new mongoose.Schema({
  stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', required: true, index: true },
  designation: { type: String, trim: true, default: '' },
  reference: { type: String, trim: true, default: '' },
  quantite: { type: Number, required: true, min: [1, 'Quantité invalide'] },
  coutUnitaire: { type: Number, default: 0, min: 0 }, // coût HT figé (vente d'origine ou CMP)
  origine: { type: String, enum: ORIGINES, required: true },
  document: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentVente', default: null }, // avoir / bon de retour
  numeroDocument: { type: String, trim: true, default: '' },
  venteOrigine: { type: String, trim: true, default: '' }, // n° du ticket / facture d'origine
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  clientNom: { type: String, trim: true, default: '' },
  panne: { type: String, trim: true, default: '' }, // description du défaut
  statut: { type: String, enum: STATUTS, default: 'EN_ATTENTE', index: true },
  fournisseur: { type: mongoose.Schema.Types.ObjectId, ref: 'Fournisseur', default: null },
  fournisseurNom: { type: String, trim: true, default: '' },
  envoyeLe: { type: Date, default: null },
  resoluLe: { type: Date, default: null, index: true },
  montantRembourse: { type: Number, default: 0, min: 0 }, // HT, remboursement du fournisseur
  modeRemboursement: { type: String, trim: true, default: '' },
  perte: { type: Number, default: 0, min: 0 }, // HT, comptée à resoluLe
  mouvementCaisse: { type: mongoose.Schema.Types.ObjectId, ref: 'MouvementCaisse', default: null },
  observation: { type: String, trim: true, default: '' },
  scindeDe: { type: mongoose.Schema.Types.ObjectId, ref: 'ArticleDefectueux', default: null },
  historique: [{
    _id: false,
    date: { type: Date, default: Date.now },
    action: { type: String, trim: true },
    detail: { type: String, trim: true, default: '' },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  }],
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

articleDefectueuxSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
articleDefectueuxSchema.index({ boutique: 1, statut: 1, createdAt: -1 });

const ArticleDefectueux = mongoose.model('ArticleDefectueux', articleDefectueuxSchema);
ArticleDefectueux.STATUTS = STATUTS;
ArticleDefectueux.EN_COURS = EN_COURS;
module.exports = ArticleDefectueux;
