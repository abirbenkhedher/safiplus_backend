const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');
const Counter = require('./Counter');

const depenseSchema = new mongoose.Schema({
  numero: {
    type: String,
    trim: true,
  },
  type: {
    type: String,
    enum: ['REPARATION', 'DIVERSE', 'ACHAT', 'OCCASION'], // ✅ ACHAT = facture d'achat à lignes ; OCCASION = partie vente occasion
    required: true,
    index: true,
  },

  // ============================================================
  // ✅ FACTURE D'ACHAT (cahier des charges §4.2)
  // ============================================================
  fournisseurRef: { type: mongoose.Schema.Types.ObjectId, ref: 'Fournisseur', default: null },
  // ✅ TVA : chaque prix unitaire est saisi HT ou TTC (lignes.prixSaisis, défaut = celui de la
  //    facture) ; remise en HT ; le stock et les statistiques utilisent le coût HT (TVA récupérable),
  //    le montant payé est TTC.
  prixSaisis: { type: String, enum: ['HT', 'TTC'], default: 'HT' },
  montantHT: { type: Number, default: 0 },
  montantTVA: { type: Number, default: 0 },
  lignes: [{
    stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null }, // null = ligne libre
    designation: { type: String, trim: true, default: '' },
    quantite: { type: Number, required: true, min: [0.001, 'Quantité invalide'] },
    prixUnitaire: { type: Number, required: true, min: 0 },
    prixSaisis: { type: String, enum: ['HT', 'TTC', null], default: null }, // null = celui de la facture
    remise: { type: Number, default: 0, min: 0 },           // montant HT de remise sur la ligne
    // ✅ Remise de ligne en % (remiseType 'pct') ou en montant HT (remise, défaut)
    remiseType: { type: String, enum: ['pct', 'montant'], default: 'montant' },
    remisePct: { type: Number, default: 0, min: 0, max: 100 },
    remiseGlobale: { type: Number, default: 0 },            // quote-part HT de la remise globale (calculée)
    fraisImputables: { type: Number, default: 0, min: 0 },  // transport, douane... (hors TVA)
    tauxTVA: { type: Number, default: 0, min: 0, max: 100 }, // % (0 = anciennes factures)
    montantHT: { type: Number, default: 0 },                // calculé : (PU×Q − remise) HT
    montantTVA: { type: Number, default: 0 },               // calculé
    montant: { type: Number, default: 0 },                  // calculé : HT + TVA + frais (payé)
    coutHT: { type: Number, default: 0 },                   // calculé : HT + frais (coût réel)
    coutUnitaireRevient: { type: Number, default: 0 },      // coutHT / Q
    // ✅ Ligne reprise d'un bon de réception : stock DÉJÀ entré (au coût de réception) ;
    //    la validation corrige seulement le coût si le prix de la facture diffère
    receptionLigne: { type: mongoose.Schema.Types.ObjectId, default: null },
    stockEntre: { type: Boolean, default: false },
    coutEntre: { type: Number, default: null },
  }],
  // ✅ 2026-12-28 : destination de l'achat ('' = non précisée) : produits de vente, pièces atelier, les deux
  destination: { type: String, enum: ['', 'vente', 'reparation', 'mixte'], default: '' },
  // ✅ Bons de réception repris par cette facture d'achat
  receptions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ReceptionFournisseur' }],
  // ✅ Dette fournisseur : false = payée à la validation (mode de paiement, comportement
  //    historique) ; true = à crédit, payée plus tard par des règlements fournisseur
  paiementDiffere: { type: Boolean, default: false },
  montantRegle: { type: Number, default: 0 },  // règlements fournisseur affectés (à crédit)
  montantAvoirs: { type: Number, default: 0 }, // avoirs / retours fournisseur
  // ✅ Remise sur toute la facture d'achat : % ou montant HT, répartie au prorata des lignes
  //    (avant TVA) → coût de revient et CMP justes
  remiseGlobaleType: { type: String, enum: ['pct', 'montant'], default: 'pct' },
  remiseGlobaleValeur: { type: Number, default: 0, min: 0 },
  remiseGlobaleMontant: { type: Number, default: 0 },
  // ✅ Comme les factures de vente : timbre fiscal (ajouté au net à payer, hors coût du stock),
  //    échéance et conditions de paiement du fournisseur
  timbreFiscal: { type: Number, default: 0, min: 0 },
  dateEcheance: { type: Date, default: null },
  conditionsPaiement: { type: String, trim: true, default: '' },
  // ✅ Règlement saisi AVEC la facture d'achat (à crédit) : acompte payé maintenant, ou traite /
  //    chèque pour toute la facture (montant null = tout le reste). Créé à la validation comme un
  //    règlement fournisseur affecté à la facture (traite / chèque suivi jusqu'au débit).
  reglementSaisi: {
    montant: { type: Number, default: null, min: 0 },
    mode: { type: String, enum: ['ESPECES', 'CHEQUE', 'TRAITE', 'VIREMENT', 'CARTE', null], default: null },
    reference: { type: String, trim: true, default: '' },
    banque: { type: String, trim: true, default: '' },
    compteBancaire: { type: String, trim: true, default: '' },
    dateEcheance: { type: Date, default: null },
    nonRemis: { type: Boolean, default: false },
    reglement: { type: mongoose.Schema.Types.ObjectId, ref: 'ReglementFournisseur', default: null },
  },
  // Statut : les dépenses simples sont validées à la saisie (comportement existant)
  statut: {
    type: String,
    enum: ['brouillon', 'validee', 'annulee'],
    default: function () { return this.type === 'ACHAT' ? 'brouillon' : 'validee'; },
    index: true,
  },
  valideeLe: { type: Date, default: null },
  valideePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  annuleeLe: { type: Date, default: null },
  annuleePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  motifAnnulation: { type: String, trim: true, default: '' },
  // Mode de stock appliqué lors de la validation (traçabilité)
  modeStockApplique: { type: String, default: null },
  piecesJointes: [{
    nom: String,
    fichier: String,     // nom du fichier stocké
    mimetype: String,
    taille: Number,
    ajouteLe: { type: Date, default: Date.now },
  }],

  montant: {
    type: Number,
    required: [true, 'Le montant est obligatoire'],
    min: [0, 'Le montant ne peut pas être négatif'],
  },

  // ✅ Partie « vente occasion » (type OCCASION) :
  //    ACHAT_APPAREIL / FRAIS_APPAREIL = créées par la vente occasion (coût de l'appareil,
  //    compté via la vente) ; GENERALE = publicité, transport… (déduite du bénéfice occasion)
  occasion: {
    categorie: { type: String, enum: ['ACHAT_APPAREIL', 'FRAIS_APPAREIL', 'GENERALE', null], default: null },
    stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null },
    vente: { type: mongoose.Schema.Types.ObjectId, ref: 'VenteOccasion', default: null },
    // ✅ Partie de la vente occasion concernée (catégorie « VENTE GSM OCCASION », « VENTE PC
    //    OCCASION »…) : la dépense est déduite du bénéfice de CETTE catégorie.
    //    null (anciennes dépenses) = répartie entre catégories au prorata du CA.
    categorieVente: { type: mongoose.Schema.Types.ObjectId, ref: 'Categorie', default: null },
  },

  // Catégorie libre uniquement pour DIVERSE
  categorieDiverse: {
    type: String,
    enum: ['Transport', 'Nettoyage', 'Fourniture', 'Loyer', 'Salaire', 'Autre', ''],
    default: '',
  },
  motifDiverse: {
    type: String,
    trim: true,
    default: '',
  },

  // Métadonnées (communes)
  fournisseur: { type: String, trim: true, default: '' },
  factureNumero: { type: String, trim: true, default: '' },
  // ✅ Ce que représente la dépense (ex. « Réparation climatiseur », « Achat câbles »)
  designation: { type: String, trim: true, default: '', maxlength: 300 },
  dateDepense: { type: Date, default: Date.now, index: true },

  modePaiement: {
    type: String,
    enum: ['ESPECES', 'CHEQUE', 'TRAITE', 'VIREMENT', 'CARTE'],
    default: 'ESPECES',
  },

  observation: { type: String, trim: true, default: '' },
  // ✅ Famille concernée (GSM, Informatique…) : la dépense lui est imputée dans les
  //    statistiques Bénéfice. null = dépense générale (répartie au prorata du CA).
  famille: { type: mongoose.Schema.Types.ObjectId, ref: 'Famille', default: null, index: true },
  // ✅ Affectation : activité qui supporte la dépense (utils/affectationDepense.js).
  //    ATELIER | COMMERCE | COMMUNE (les deux) ; null = vente occasion. Les anciennes
  //    dépenses sans champ comptent comme ATELIER. Famille seulement pour l'Atelier.
  affectation: { type: String, enum: ['ATELIER', 'COMMERCE', 'COMMUNE', null], default: null, index: true },
  // ✅ Dépense DIRECTE (type REPARATION) : rattachée à un dossier de réparation précis
  //    (main-d'œuvre externe, pièce achetée pour ce dossier…). Famille et catégorie sont
  //    reprises du dossier. null = dépense générale (de sa famille ou de toutes).
  //    La trésorerie la compte à sa date (dateDepense) ; le bénéfice la suit le dossier.
  reparation: { type: mongoose.Schema.Types.ObjectId, ref: 'Reparation', default: null, index: true },
  categorie: { type: mongoose.Schema.Types.ObjectId, ref: 'Categorie', default: null },
  // ✅ Réparation abandonnée (jamais livrée) : le responsable constate la perte → la dépense
  //    compte dans le bénéfice (net ET net clôturé) au mois de cette date, plus avec le dossier.
  perte: {
    date: { type: Date, default: null },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    motif: { type: String, trim: true, default: '' },
  },

  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },

  isDeleted: { type: Boolean, default: false, index: true },
}, { timestamps: true });

// ✅ Multi-tenant (doit être déclaré AVANT les autres hooks)
// boutique = null → dépense ADMINISTRATIVE (globale à l'organisation),
// visible uniquement par l'admin en vue « Toutes les boutiques »
depenseSchema.plugin(tenantPlugin, { scope: 'boutique', globalDocs: true });

// ✅ Affectation toujours renseignée sur une nouvelle dépense (sortie de caisse, import…) :
//    règles de utils/affectationDepense.js selon les modules de la société
depenseSchema.pre('validate', async function () {
  if (!this.isNew && !this.isModified('affectation') && !this.isModified('type')) return;
  const { normaliser } = require('../utils/affectationDepense');
  let modules = {};
  if (this.organisation) {
    const org = await mongoose.model('Organisation').findById(this.organisation).select('modules').lean();
    modules = org?.modules || {};
  }
  this.affectation = normaliser(this.type, this.affectation, modules);
  if (this.affectation && this.affectation !== 'ATELIER') { this.famille = null; this.reparation = null; this.categorie = null; }
});

// Index
depenseSchema.index({ type: 1, dateDepense: -1 });
// ✅ Numéro unique par boutique (dépenses administratives : par organisation)
// ⚠️ Remplace l'ancien index { boutique, numero } : `npm run migrate:multiboutique -- --apply`
depenseSchema.index(
  { organisation: 1, boutique: 1, numero: 1 },
  { unique: true, partialFilterExpression: { numero: { $type: 'string' } } }
);

// ✅ Facture d'achat : montants HT / TVA / TTC et coût de revient HT (au millime)
depenseSchema.pre('validate', function () {
  if (this.type !== 'ACHAT') return;
  const { toM, fromM } = require('../utils/money');
  let tHT = 0; let tTVA = 0; let total = 0;
  const lignes = this.lignes || [];
  // 1) HT brut − remise de ligne (% ou montant) ; 2) remise globale au prorata ; 3) TVA
  const nets = lignes.map((l) => {
    const t = Number(l.tauxTVA) || 0;
    const ttc = (l.prixSaisis || this.prixSaisis) === 'TTC';
    const brut = Math.round(toM(l.prixUnitaire) * Number(l.quantite));
    const brutHT = ttc ? Math.round(brut / (1 + t / 100)) : brut;
    const rem = l.remiseType === 'pct' ? Math.round((brutHT * (Number(l.remisePct) || 0)) / 100) : toM(l.remise);
    if (l.remiseType === 'pct') l.remise = fromM(rem);
    const n = brutHT - rem;
    if (n < 0) this.invalidate('lignes', 'La remise ne peut pas dépasser le montant de la ligne');
    return Math.max(0, n);
  });
  const somme = nets.reduce((s, n) => s + n, 0);
  const v = Number(this.remiseGlobaleValeur) || 0;
  if (this.remiseGlobaleType === 'montant' && toM(v) > somme) this.invalidate('remiseGlobaleValeur', 'La remise globale dépasse le total HT');
  const G = this.remiseGlobaleType === 'montant' ? Math.min(toM(v), somme) : Math.round((somme * Math.min(100, v)) / 100);
  const parts = new Array(nets.length).fill(0);
  if (G && somme > 0) {
    nets.forEach((n, i) => { parts[i] = Math.floor((G * n) / somme); });
    let reste = G - parts.reduce((s, p) => s + p, 0);
    const ordre = nets.map((n, i) => i).sort((a, b) => nets[b] - nets[a]);
    for (let k = 0; reste > 0; k = (k + 1) % ordre.length) { parts[ordre[k]] += 1; reste -= 1; }
  }
  this.remiseGlobaleMontant = fromM(G);
  for (const [i, l] of lignes.entries()) {
    const t = Number(l.tauxTVA) || 0;
    const ht = nets[i] - parts[i];
    l.remiseGlobale = fromM(parts[i]);
    const tva = Math.round((ht * t) / 100);
    const frais = toM(l.fraisImputables);
    l.montantHT = fromM(ht);
    l.montantTVA = fromM(tva);
    l.montant = fromM(ht + tva + frais);
    l.coutHT = fromM(ht + frais);
    l.coutUnitaireRevient = Number(l.quantite) > 0 ? fromM(Math.round((ht + frais) / Number(l.quantite))) : 0;
    tHT += ht + frais; tTVA += tva; total += ht + tva + frais;
  }
  if ((this.lignes || []).length > 0) {
    this.montantHT = fromM(tHT);
    this.montantTVA = fromM(tTVA);
    // Timbre fiscal : payé au fournisseur (net à payer), ne fait pas partie du coût des articles
    this.montant = fromM(total + toM(this.timbreFiscal || 0));
  }
});

// Génération numéro
depenseSchema.pre('validate', async function () {
  if (this.isNew && !this.numero) {
    const year = new Date().getFullYear();
    const boutiqueId = this.boutique;
    if (!boutiqueId) {
      // Dépense administrative : ADM-2026-0001 (compteur par organisation)
      const seq = await Counter.next(`depense:adm:${this.organisation}:${year}`, () => 0);
      this.numero = `ADM-${year}-${String(seq).padStart(4, '0')}`;
      return;
    }
    // Plus grand numéro existant (pas le nombre : les anciens numéros peuvent avoir des trous)
    const seq = await Counter.next(`depense:${boutiqueId}:${year}`, () =>
      Counter.maxExisting(this.constructor.collection, { boutique: boutiqueId }, 'numero', Counter.regexDepense(year))
    );
    const padded = String(seq).padStart(4, '0');
    this.numero = `DEP-${year}-${padded}`;
  }
});

module.exports = mongoose.model('Depense', depenseSchema);