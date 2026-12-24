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
  type: { type: String, enum: ['acompte', 'tranche', 'remboursement', 'annulation'], default: 'tranche' },
  date: { type: Date, default: Date.now },
  par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  note: { type: String, trim: true, default: '' },
  // ✅ Déjà compté en caisse ailleurs (acompte d'un ancien dossier reporté par un règlement) : hors caisse
  horsCaisse: { type: Boolean, default: false },
  // ✅ Encaissement fait par erreur : il reste visible, barré ; une ligne « annulation »
  //    (montant négatif, même mode) le compense ce jour-là (caisse comprise).
  annuleLe: { type: Date, default: null },
  annulePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  motifAnnulation: { type: String, trim: true, default: '' },
  annule: { type: mongoose.Schema.Types.ObjectId, default: null }, // sur la ligne « annulation » : le paiement compensé
  // Tranches réglées par ce paiement (pour défaire exactement le bon encaissement)
  repartition: [{ _id: false, echeance: mongoose.Schema.Types.ObjectId, montant: Number }],
});

const echeanceSchema = new mongoose.Schema({
  date: { type: Date, required: [true, "La date d'échéance est obligatoire"] },
  montant: { type: Number, required: true, min: [0.001, 'Montant de tranche invalide'] },
  montantPaye: { type: Number, default: 0, min: 0 },
  payeeLe: { type: Date, default: null },
  encaisseLe: { type: Date, default: null }, // date réelle du dernier encaissement sur la tranche (même avant l'échéance)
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
  // ✅ Coût de l'appareil (bénéfice) : STOCK = sorti du stock au coût exact (prix d'achat
  //    + frais avant la vente) ; MANUEL = prix d'achat saisi (ventes hors stock / reprises)
  stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null },
  cout: {
    prixAchat: { type: Number, default: null },
    fraisAppareil: { type: Number, default: 0 },
    total: { type: Number, default: null },
    source: { type: String, enum: ['STOCK', 'MANUEL', null], default: null },
    mouvement: { type: mongoose.Schema.Types.ObjectId, default: null },
    stockPhysique: { type: Boolean, default: true },
  },
  // Frais après la vente (garantie, pièce changée…)
  frais: [{
    libelle: { type: String, trim: true, default: '' },
    montant: { type: Number, default: 0, min: 0 },
    piece: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null },
    quantite: { type: Number, default: 0 },
    coutUnitaire: { type: Number, default: null },
    stockPhysique: { type: Boolean, default: true },
    depense: { type: mongoose.Schema.Types.ObjectId, ref: 'Depense', default: null },
    date: { type: Date, default: Date.now },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  }],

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
// ✅ Frais après la vente et marge (null = prix d'achat inconnu)
venteOccasionSchema.virtual('fraisTotal').get(function () {
  return (this.frais || []).reduce((t, f) => t + toM(f.montant), 0) / 1000;
});
venteOccasionSchema.virtual('marge').get(function () {
  // ✅ Prix d'achat non saisi : coût 0 (tout le prix est bénéfice), comme dans les statistiques
  if (this.statut === 'annule') return null;
  return (toM(this.prix) - toM(this.cout?.total) -(this.frais || []).reduce((t, f) => t + toM(f.montant), 0)) / 1000;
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
