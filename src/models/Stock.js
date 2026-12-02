const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

const USAGES = ['reparation', 'vente', 'mixte'];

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
  observation: { type: String, trim: true, default: '' },

  // ============================================================
  // ✅ FICHE ARTICLE (cahier des charges §4.1) — champs additionnels
  // ============================================================
  code: { type: String, trim: true, uppercase: true, default: null }, // code-barres (douchette / caméra)
  // ✅ Référence libre (fournisseur ou interne), distincte du code-barres ; recherchable
  reference: { type: String, trim: true, default: '' },
  // ✅ Nom libre du produit (« Chargeur Samsung 25W »). null = nom construit
  //    Type + Marque + Modèle (pièces de réparation, articles existants).
  //    '' est ramené à null : l'index d'unicité traite « absent » et null pareil.
  designation: { type: String, trim: true, default: null, set: (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim()) },
  unite: { type: String, trim: true, default: 'pièce' },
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
const INDEX_COMBINAISON_ANCIEN = 'boutique_1_categorie_1_objet_1_typeArticle_1_marque_1_modele_1';
stockSchema.index(
  { boutique: 1, categorie: 1, objet: 1, typeArticle: 1, marque: 1, modele: 1, designation: 1 },
  { unique: true, name: 'stock_combinaison_unique' }
);
// ✅ Code article unique dans la boutique (si renseigné)
stockSchema.index(
  { boutique: 1, code: 1 },
  { unique: true, partialFilterExpression: { code: { $type: 'string' } } }
);
stockSchema.index({ quantite: 1 });
stockSchema.index({ categorie: 1 });
stockSchema.index({ typeArticle: 1 });

const nomRef = (x) => (x && typeof x === 'object' ? x.nom || '' : '');
/** Nom affiché d'un article : désignation libre, sinon Type + Marque + Modèle. */
stockSchema.statics.nomDe = (st) => (st?.designation
  || [nomRef(st?.typeArticle), nomRef(st?.marque), nomRef(st?.modele)].filter(Boolean).join(' ')
  || st?.code || 'Article');

const Stock = mongoose.model('Stock', stockSchema);
Stock.USAGES = USAGES;
/** Démarrage : remplace l'ancien index d'unicité (sans désignation) par le nouveau. */
Stock.migrerIndex = async () => {
  try {
    const idx = await Stock.collection.indexes();
    if (idx.some((i) => i.name === INDEX_COMBINAISON_ANCIEN)) await Stock.collection.dropIndex(INDEX_COMBINAISON_ANCIEN);
  } catch (e) {
    if (e.codeName !== 'NamespaceNotFound') throw e;
  }
  await Stock.init();
};
/** Filtre Mongo : articles utilisables en réparation / vendables (null = ancien article = réparation). */
Stock.filtreUsage = (cible) => {
  if (cible === 'reparation') return { usage: { $in: ['reparation', 'mixte', null] } };
  if (cible === 'vente') return { usage: { $in: ['vente', 'mixte'] } };
  return {};
};
/** true si l'article peut servir à cette cible. */
Stock.utilisablePour = (stock, cible) => {
  const u = stock?.usage || 'reparation';
  return u === 'mixte' || u === cible;
};
module.exports = Stock;