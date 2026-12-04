const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ VENTE OCCASION (module à part, sous « Réparations »)
//  - statut : reserve (l'appareil reste chez nous, paiement en tranches),
//             vendu (le client a pris l'appareil), annule
//  - paiements : acompte + encaissements de tranches (+ remboursement à l'annulation,
//    montant négatif). Mode ESPECES → compté dans la caisse de la boutique.
//  - echeances : tranches datées couvrant le reste à payer ; montantPaye rempli
//    au fil des encaissements (dans l'ordre des dates).
//  - echeances[].vuPar : utilisateurs ayant déjà vu la popup d'échéance (une seule fois
//    par personne et par échéance).
// ============================================================
const MODES = ['ESPECES', 'CARTE', 'CHEQUE', 'VIREMENT', 'TRAITE', 'AUTRE']; // TRAITE / AUTRE : ventes reprises des anciens dossiers de réparation

const paiementSchema = new mongoose.Schema({
  montant: { type: Number, required: true }, // négatif = remboursement
  mode: { type: String, enum: MODES, default: 'ESPECES' },
  type: { type: String, enum: ['acompte', 'tranche', 'remboursement'], default: 'tranche' },
  date: { type: Date, default: Date.now },
  par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  note: { type: String, trim: true, default: '' },
  // ✅ Déjà compté en caisse ailleurs (acompte d'un ancien dossier reporté par un règlement) : hors caisse
  horsCaisse: { type: Boolean, default: false },
});

const echeanceSchema = new mongoose.Schema({
  date: { type: Date, required: [true, "La date d'échéance est obligatoire"] },
  montant: { type: Number, required: true, min: [0.001, 'Montant de tranche invalide'] },
  montantPaye: { type: Number, default: 0, min: 0 },
  payeeLe: { type: Date, default: null },
  vuPar: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
});

const venteOccasionSchema = new mongoose.Schema({
  numero: { type: String, trim: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: [true, 'Le client est obligatoire'] },
  categorie: { type: mongoose.Schema.Types.ObjectId, ref: 'Categorie', required: [true, 'La catégorie est obligatoire'] },
  objet: { type: mongoose.Schema.Types.ObjectId, ref: 'Objet', required: [true, "L'objet est obligatoire"] },
  marque: { type: mongoose.Schema.Types.ObjectId, ref: 'Marque', required: [true, 'La marque est obligatoire'] },
  modele: { type: mongoose.Schema.Types.ObjectId, ref: 'Modele', default: null },
  numeroSerie: { type: String, trim: true, default: '' }, // IMEI / n° de série
  etat: { type: String, trim: true, required: [true, "L'état de l'appareil est obligatoire"] },
  accessoires: { type: String, trim: true, default: '' },
  note: { type: String, trim: true, default: '' },

  prix: { type: Number, required: true, min: [0.001, 'Le prix de vente est obligatoire'] },
  statut: { type: String, enum: ['reserve', 'vendu', 'annule'], default: 'reserve', index: true },
  dateVente: { type: Date, default: null }, // passage à « vendu » (appareil remis au client)

  paiements: [paiementSchema],
  echeances: [echeanceSchema],

  annulation: {
    date: Date,
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    motif: String,
    rembourse: { type: Number, default: 0 },
  },

  // ✅ Vente reprise d'un ancien dossier de réparation (catégorie « occasion ») : dates d'origine conservées
  origine: {
    reparation: { type: mongoose.Schema.Types.ObjectId, ref: 'Reparation', default: null },
    numero: { type: String, default: null },
  },

  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  isDeleted: { type: Boolean, default: false },
}, {
  timestamps: true,
  optimisticConcurrency: true, // deux encaissements simultanés : le second échoue au lieu d'écraser
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

venteOccasionSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });

const toM = (v) => Math.round((Number(v) || 0) * 1000);
venteOccasionSchema.virtual('paye').get(function () {
  return (this.paiements || []).reduce((t, p) => t + toM(p.montant), 0) / 1000;
});
venteOccasionSchema.virtual('reste').get(function () {
  if (this.statut === 'annule') return 0;
  return Math.max(0, toM(this.prix) - (this.paiements || []).reduce((t, p) => t + toM(p.montant), 0)) / 1000;
});

venteOccasionSchema.index(
  { organisation: 1, boutique: 1, numero: 1 },
  { unique: true, partialFilterExpression: { numero: { $type: 'string' } } }
);
venteOccasionSchema.index({ boutique: 1, 'paiements.date': 1 });
venteOccasionSchema.index({ boutique: 1, 'echeances.date': 1, statut: 1 });

venteOccasionSchema.statics.MODES = MODES;

module.exports = mongoose.model('VenteOccasion', venteOccasionSchema);
