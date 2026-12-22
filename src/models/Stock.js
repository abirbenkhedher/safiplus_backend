const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

const USAGES = ['reparation', 'vente', 'mixte', 'occasion']; // occasion : appareil d'occasion (1 ligne = 1 appareil)

// Frais sur un appareil d'occasion (chaque ligne a son identifiant : retrait ciblé)
const fraisOccasionSchema = new mongoose.Schema({
  libelle: { type: String, trim: true, default: '' },
  montant: { type: Number, default: 0, min: 0 },          // coût retenu
  piece: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null }, // pièce prise du stock
  quantite: { type: Number, default: 0 },
  coutUnitaire: { type: Number, default: null },
  stockPhysique: { type: Boolean, default: true },
  depense: { type: mongoose.Schema.Types.ObjectId, ref: 'Depense', default: null }, // frais payés (caisse…)
  date: { type: Date, default: Date.now },
  par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
});

const stockSchema = new mongoose.Schema({
  categorie: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Categorie',
    required: [true, 'La catégorie est obligatoire'],
  },
  objet: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Objet',
    default: null,
  },
  typeArticle: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'TypeArticle',
    required: [true, "Le type d'article est obligatoire"],
  },
  marque: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Marque',
    default: null,
  },
  modele: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Modele',
    default: null,
  },
  // ✅ Qualité de la pièce (LCD Original / OLED / TFT…), propre au type d'article. null = sans qualité.
  qualite: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Qualite',
    default: null,
  },
  quantite: {
    type: Number,
    default: 0,
    min: [0, 'La quantité ne peut pas être négative'],
  },
  seuilAlerte: {
    type: Number,
    default: 2,
    min: 0,
  },
  // ✅ Prix de RÉPARATION : purement indicatif (jamais utilisé dans les calculs ;
  //    les commissions utilisent le prix du dossier de réparation).
  prixIndicatif: {
    type: Number,
    default: 0,
    min: 0,
  },
  // ✅ Prix de VENTE (comptoir, devis, factures), distinct du prix de réparation.
  //    Même base que les prix de la boutique (TTC par défaut). null = ancien
  //    article : on reprend prixIndicatif.
  prixVente: { type: Number, default: null, min: 0 },
  // ✅ Prix de GROS (même base que le prix de vente) : appliqué aux clients « revendeur ». null = pas de prix de gros.
  prixGros: { type: Number, default: null, min: 0 },
  observation: { type: String, trim: true, default: '' },

  // ============================================================
  // ✅ FICHE ARTICLE (cahier des charges §4.1) — champs additionnels
  // ============================================================
  code: { type: String, trim: true, uppercase: true, default: null }, // code-barres (douchette / caméra)
  // ✅ Référence INTERNE, distincte du code-barres : obligatoire et unique ; générée
  //    automatiquement si vide (préfixe du type d'article + numéro, ex. CHA-0045)
  reference: { type: String, trim: true, default: '', set: (v) => require('../services/referenceArticle').normaliser(v) },
  // ✅ Nom libre du produit (« Chargeur Samsung 25W »). null = nom construit
  //    Type + Marque + Modèle (pièces de réparation, articles existants).
  //    '' est ramené à null : l'index d'unicité traite « absent » et null pareil.
  designation: { type: String, trim: true, default: null, set: (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim()) },
  unite: { type: String, trim: true, default: 'pièce' },
  // ✅ §2.3 Catalogue (facultatif) : nœud de l'arbre de la société (statistiques détaillées)
  catalogue: { type: mongoose.Schema.Types.ObjectId, ref: 'NoeudCatalogue', default: null, index: true },
  cmp: { type: Number, default: null, min: 0 },             // coût moyen pondéré courant
  cmpQuantiteBase: { type: Number, default: 0, min: 0 },    // Q de référence en mode stock désactivé
  dernierCoutAchat: { type: Number, default: null, min: 0 },
  coutManuel: { type: Number, default: null, min: 0 },      // valorisation "coût manuel"
  commissionActive: { type: Boolean, default: true },
  // ✅ Usage : pièce montée en réparation, produit revendu tel quel, ou les deux.
  //    Absent (articles existants) = pièce de réparation.
  usage: { type: String, enum: USAGES, default: 'reparation', index: true },
  // ✅ TVA de vente propre à l'article (null = taux de la boutique)
  tauxTVA: { type: Number, default: null, min: 0, max: 100 },
  // ✅ §2.8 Origine du taux : 'categorie' (suit sa catégorie ; « non renseigné » si elle n'a pas de taux),
  //    'article' (mis à la main, exception conservée), 'exonere' (0 %, exonération). null = ancien article (explicite).
  tvaSource: { type: String, enum: ['categorie', 'article', 'exonere', null], default: null },
  // ✅ Appareil d'occasion acheté (usage « occasion ») : une ligne de stock par appareil,
  //    coût exact = prix d'achat + frais (réparation, pièces…) ; sort du stock à la vente.
  occasion: {
    type: new mongoose.Schema({
      numeroSerie: { type: String, trim: true, default: '' },
      etat: { type: String, trim: true, default: '' },
      accessoires: { type: String, trim: true, default: '' },
      note: { type: String, trim: true, default: '' },
      vendeur: {
        nom: { type: String, trim: true, default: '' },
        telephone: { type: String, trim: true, default: '' },
        cin: { type: String, trim: true, default: '' },
      },
      dateAchat: { type: Date, default: Date.now },
      prixAchat: { type: Number, default: 0, min: 0 },
      modePaiement: { type: String, default: 'ESPECES' },
      depense: { type: mongoose.Schema.Types.ObjectId, ref: 'Depense', default: null },
      frais: [fraisOccasionSchema],
      vente: { type: mongoose.Schema.Types.ObjectId, ref: 'VenteOccasion', default: null },
      annuleLe: { type: Date, default: null },
    }, { _id: false }),
    default: undefined,
  },
  isActive: { type: Boolean, default: true },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
}, { timestamps: true });

// ✅ Multi-tenant (doit être déclaré AVANT les autres hooks)
stockSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });

/** Prix de vente effectif (anciens articles : prix unique d'avant). */
stockSchema.statics.prixVenteDe = (st) => (st?.prixVente !== null && st?.prixVente !== undefined
  ? Number(st.prixVente) : Number(st?.prixIndicatif) || 0);

// ⚠️ Unicité par combinaison complète
//    + désignation : deux produits de même type sans marque (« Chargeur 25W », « Chargeur 65W »)
//    peuvent coexister ; sans désignation, la règle d'avant s'applique.
//    + qualité : « LCD iPhone 11 OLED » et « LCD iPhone 11 TFT » sont deux articles.
const INDEX_COMBINAISON_ANCIENS = ['boutique_1_categorie_1_objet_1_typeArticle_1_marque_1_modele_1', 'stock_combinaison_unique'];
stockSchema.index(
  { boutique: 1, categorie: 1, objet: 1, typeArticle: 1, marque: 1, modele: 1, qualite: 1, designation: 1 },
  { unique: true, name: 'stock_combinaison_qualite_unique' }
);
// ✅ Code article unique dans la boutique (si renseigné)
stockSchema.index(
  { boutique: 1, code: 1 },
  { unique: true, partialFilterExpression: { code: { $type: 'string' } } }
);
// ✅ Référence interne unique dans la boutique (filet de sécurité ; contrôle complet dans le hook)
stockSchema.index(
  { boutique: 1, reference: 1 },
  { unique: true, name: 'stock_reference_unique', partialFilterExpression: { reference: { $gt: '' } } }
);
stockSchema.index({ organisation: 1, reference: 1 });
stockSchema.index({ quantite: 1 });
stockSchema.index({ categorie: 1 });
stockSchema.index({ typeArticle: 1 });

// ✅ Référence : générée si absente (création, ou ancien article enregistré), contrôlée si nouvelle / modifiée
stockSchema.pre('validate', async function () {
  const ref = require('../services/referenceArticle');
  const Model = this.constructor;
  if (!this.reference && this.organisation && this.typeArticle) {
    this.reference = await ref.genererReference(Model, { organisation: this.organisation, typeArticle: this.typeArticle });
  }
  if (this.isNew || this.isModified('reference')) await ref.verifierReference(Model, this);
  const codeNeuf = (this.isNew || this.isModified('code')) && this.code;
  const refNeuve = (this.isNew || this.isModified('reference')) && this.reference;
  if (codeNeuf || refNeuve) {
    await ref.verifierCodeReference(Model, this, { code: codeNeuf ? this.code : null, reference: refNeuve ? this.reference : null });
  }
  // ✅ §2.8 TVA : création sans taux = taux de la catégorie (0 % si aucun) ; article qui suit sa
  //    catégorie dont la catégorie change = nouveau taux ; exonéré = 0 %
  const tva = require('../services/tvaArticle');
  if (this.isNew && !this.tvaSource) this.tvaSource = this.tauxTVA === null || this.tauxTVA === undefined ? 'categorie' : 'article';
  if (this.tvaSource === 'exonere') this.tauxTVA = 0;
  const recalcul = this.tvaSource === 'categorie'
    && (this.isNew || this.isModified('tvaSource') || this.isModified('catalogue') || this.isModified('typeArticle'));
  if (recalcul && this.organisation) {
    const r = tva.tauxCategorie(this, await tva.chargerContexte(this.organisation));
    this.tauxTVA = r ? r.taux : 0;
  }
});

const nomRef = (x) => (x && typeof x === 'object' ? x.nom || '' : '');
/** Nom affiché d'un article : désignation libre, sinon Type + Marque + Modèle (+ « — Qualité »). */
stockSchema.statics.nomDe = (st) => {
  const base = st?.designation
    || [nomRef(st?.typeArticle), nomRef(st?.marque), nomRef(st?.modele)].filter(Boolean).join(' ')
    || st?.code || 'Article';
  const q = nomRef(st?.qualite);
  return q ? `${base} — ${q}` : base;
};

const Stock = mongoose.model('Stock', stockSchema);
Stock.USAGES = USAGES;
/** Démarrage : remplace les anciens index d'unicité (sans désignation / sans qualité) par le nouveau. */
Stock.migrerIndex = async () => {
  try {
    const idx = await Stock.collection.indexes();
    for (const nom of INDEX_COMBINAISON_ANCIENS) {
      if (idx.some((i) => i.name === nom)) await Stock.collection.dropIndex(nom);
    }
  } catch (e) {
    if (e.codeName !== 'NamespaceNotFound') throw e;
  }
  try {
    await Stock.init();
  } catch (e) {
    // Références en double d'avant le §2.2 : l'index unique attend la migration
    if (e.code !== 11000) throw e;
    require('../config/logger').warn('⚠️ Index des références non créé (doublons) : lancez « npm run migrate:references -- --apply »');
  }
};
/** Filtre Mongo : articles utilisables en réparation / vendables (null = ancien article = réparation). */
Stock.filtreUsage = (cible) => {
  if (cible === 'reparation') return { usage: { $in: ['reparation', 'mixte', null] } };
  if (cible === 'vente') return { usage: { $in: ['vente', 'mixte'] } };
  if (cible === 'occasion') return { usage: 'occasion' }; // ✅ onglet « Appareils d'occasion »
  return {};
};
/** true si l'article peut servir à cette cible. */
Stock.utilisablePour = (stock, cible) => {
  const u = stock?.usage || 'reparation';
  return u === 'mixte' || u === cible;
};
module.exports = Stock;