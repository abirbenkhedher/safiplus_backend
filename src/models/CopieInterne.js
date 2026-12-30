const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ COPIES INTERNES DE FACTURES (registre à l'écran seulement)
// ------------------------------------------------------------
// Copie figée d'une ou plusieurs ventes déjà faites (facture, facture de tickets,
// ticket, BL), avec SON PROPRE compteur FA-AAAA-NNNN (clé « copieInterne:<boutique>:<année> »),
// distinct de la vraie série des factures.
//  - Aucun effet : ni CA, ni TVA, ni stock, ni statistiques, ni primes, ni solde client,
//    ni règlement, ni avoir (aucun calcul ne lit cette collection).
//  - Pas d'impression, pas de PDF, pas d'envoi : consultation à l'écran uniquement.
//  - Un document n'est copié qu'une fois (index unique sur sourceIds) ; un document LIÉ
//    à un document déjà copié (ticket ↔ facture de tickets, BL ↔ facture) est refusé aussi.
//  - Le lien vers les vraies ventes (sources) n'est renvoyé qu'à l'administrateur.
// ============================================================
const TYPES_SOURCE = ['FACTURE', 'FACTURE_TICKETS', 'TICKET', 'BL'];

const ligneSchema = new mongoose.Schema({
  reference: { type: String, default: '' },
  designation: { type: String, default: '' },
  quantite: { type: Number, default: 0 },
  unite: { type: String, default: '' },
  prixUnitaire: { type: Number, default: 0 },
  remiseType: { type: String, default: 'pct' },
  remisePct: { type: Number, default: 0 },
  remiseMontant: { type: Number, default: 0 },
  remiseGlobale: { type: Number, default: 0 },
  tauxTVA: { type: Number, default: 0 },
  montantHT: { type: Number, default: 0 },
  montantTVA: { type: Number, default: 0 },
  montantTTC: { type: Number, default: 0 },
}, { _id: false });

const copieInterneSchema = new mongoose.Schema({
  numero: { type: String, required: true, trim: true },
  annee: { type: Number, required: true },
  date: { type: Date, required: true, index: true }, // date de la vente (la plus récente si regroupement)
  dateEcheance: { type: Date, default: null },

  // Lien avec les vraies ventes (admin seulement)
  sourceIds: { type: [mongoose.Schema.Types.ObjectId], required: true },
  sources: [{
    _id: false,
    document: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentVente' },
    type: { type: String, enum: TYPES_SOURCE },
    numero: String,
    date: Date,
    netAPayer: Number,
  }],
  // ✅ Copie saisie à la main, sans vente derrière (admin). sources reste vide ; sourceIds contient
  //    l'identifiant de la copie elle-même (l'index unique refuserait deux listes vides).
  manuelle: { type: Boolean, default: false },
  // Documents liés aux sources (BL d'une facture, tickets d'une facture de tickets…)
  liesIds: { type: [mongoose.Schema.Types.ObjectId], default: [], index: true },

  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null, index: true },
  clientSnapshot: {
    code: String, nom: String, phone: String, email: String, adresse: String, matriculeFiscal: String,
  },
  vendeurSnapshot: {
    raisonSociale: String, matriculeFiscal: String, registreCommerce: String, adresse: String,
    telephone: String, telephone2: String, email: String, rib: String, piedPage: String, boutique: String,
  },

  prixSaisis: { type: String, enum: ['HT', 'TTC'], default: 'TTC' },
  lignes: { type: [ligneSchema], default: [] },
  totalAvantRemise: { type: Number, default: 0 },
  remiseGlobaleType: { type: String, default: 'pct' },
  remiseGlobaleValeur: { type: Number, default: 0 },
  remiseGlobaleMontant: { type: Number, default: 0 },
  totalHT: { type: Number, default: 0 },
  totalTVA: { type: Number, default: 0 },
  totalTTC: { type: Number, default: 0 },
  tvaParTaux: [{ _id: false, taux: Number, base: Number, montant: Number }],
  timbreFiscal: { type: Number, default: 0 },
  netAPayer: { type: Number, default: 0 },
  modePaiement: { type: String, default: null },
  observation: { type: String, default: '' },

  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

copieInterneSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });

copieInterneSchema.index({ organisation: 1, boutique: 1, numero: 1 }, { unique: true });
// Un document de vente n'est copié qu'une seule fois (même en double clic simultané)
copieInterneSchema.index({ organisation: 1, sourceIds: 1 }, { unique: true });

const CopieInterne = mongoose.model('CopieInterne', copieInterneSchema);
CopieInterne.TYPES_SOURCE = TYPES_SOURCE;
module.exports = CopieInterne;
