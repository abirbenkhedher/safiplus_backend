const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ RÈGLE DE COMMISSION (versionnée, commune à la société ; exception par boutique possible)
// Ciblage : réparateur (null = tous) × [article | catégorie | type
// d'article | panne/intervention] (tous null = règle générale).
// Une règle déjà utilisée n'est jamais modifiée : nouvelle version.
// ============================================================
const CALC_TYPES = ['pourcentage', 'fixe_unite', 'forfait_intervention', 'palier'];
// benefice_net         : % du bénéfice net CLÔTURÉ du mois (TTC) = prix des dossiers clôturés
//                        (réalisés, livrés, payés) − coût des pièces − part des dépenses
//                        imputées à la famille (nom historique : les règles existantes gardent ce calcul)
// benefice_net_periode : % du bénéfice net du mois (TTC) : mêmes calculs sur les réparations
//                        RÉALISÉES dans le mois (« Sortie réparée », payées ou non ; date de livraison)
const BASES = ['prix_vente', 'main_oeuvre', 'marge', 'cout_achat', 'benefice_net', 'benefice_net_periode'];
const BASES_BENEFICE = ['benefice_net', 'benefice_net_periode'];

const palierSchema = new mongoose.Schema({
  de: { type: Number, required: true, min: 0 },      // quantité / nb interventions (inclus)
  a: { type: Number, default: null },                // inclus ; null = illimité
  taux: { type: Number, default: null, min: 0 },     // % (si renseigné)
  montant: { type: Number, default: null, min: 0 },  // montant fixe par unité
}, { _id: false });

const regleSchema = new mongoose.Schema({
  nom: { type: String, trim: true, default: '' },
  reparateur: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  article: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null },
  categorie: { type: mongoose.Schema.Types.ObjectId, ref: 'Categorie', default: null },
  // ✅ Famille (Informatique, GSM…) : uniquement pour la base « bénéfice net »
  famille: { type: mongoose.Schema.Types.ObjectId, ref: 'Famille', default: null },
  // ✅ Plusieurs familles / catégories dans une même règle (s'ajoutent à famille / categorie)
  //    bénéfice et interventions : famille / catégorie de la RÉPARATION ;
  //    pièces : catégorie de la pièce (et sa famille)
  familles: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Famille' }],
  categories: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Categorie' }],
  typeArticle: { type: mongoose.Schema.Types.ObjectId, ref: 'TypeArticle', default: null },
  panne: { type: String, trim: true, default: null }, // type d'intervention (nom de panne)

  typeCalcul: { type: String, enum: CALC_TYPES, required: true },
  base: { type: String, enum: BASES, default: 'prix_vente' },
  taux: { type: Number, default: 0, min: 0, max: 100 },
  montantFixe: { type: Number, default: 0, min: 0 },
  paliers: { type: [palierSchema], default: [] },

  // ✅ Bénéfice (base « benefice_net ») : sur quel bénéfice et comment le répartir
  //    propre   : taux × bénéfice des réparations clôturées DU réparateur
  //    chacun   : taux × bénéfice clôturé de TOUTE la cible (famille…), pour chaque participant
  //    partage  : taux × bénéfice clôturé de toute la cible, divisé entre les participants
  //    Participants = réparateurs ayant ≥ 1 réparation clôturée de la cible dans le mois.
  repartitionBenefice: { type: String, enum: ['propre', 'chacun', 'partage'], default: 'propre' },
  cleRepartition: { type: String, enum: ['egal', 'prorata_marge', 'prorata_nb'], default: 'prorata_marge' },

  validFrom: { type: Date, required: true },
  validTo: { type: Date, default: null },
  priorite: { type: Number, default: 0 },
  actif: { type: Boolean, default: true },

  version: { type: Number, default: 1 },
  remplace: { type: mongoose.Schema.Types.ObjectId, ref: 'RegleCommission', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

// ✅ Règles communes à la société ; boutiqueCible = exception pour une seule boutique
regleSchema.plugin(tenantPlugin, { scope: 'organisation' });
regleSchema.add({ boutiqueCible: { type: mongoose.Schema.Types.ObjectId, ref: 'Boutique', default: null } });
regleSchema.index({ organisation: 1, actif: 1, validFrom: 1 });

regleSchema.pre('validate', function () {
  // ✅ famille / categorie (une seule) rangées dans les listes : une seule façon de cibler
  const uniq = (a) => [...new Map(a.filter(Boolean).map((x) => [String(x), x])).values()];
  this.familles = uniq([...(this.familles || []), this.famille]);
  this.categories = uniq([...(this.categories || []), this.categorie]);
  this.famille = null;
  this.categorie = null;
  const liste = this.familles.length > 0 || this.categories.length > 0;
  const autres = [this.article, this.typeArticle, this.panne].filter(Boolean);
  if (autres.length > 1 || (autres.length && liste)) {
    this.invalidate('article', 'Une règle cible : un article, un type, une intervention, OU des familles / catégories');
  }
  if (BASES_BENEFICE.includes(this.base)) {
    if (this.typeCalcul !== 'pourcentage') this.invalidate('typeCalcul', 'Le bénéfice net se calcule en pourcentage');
    if (this.article || this.typeArticle || this.panne) {
      this.invalidate('base', 'Bénéfice net : choisissez des familles / catégories ou une règle générale');
    }
  } else {
    this.repartitionBenefice = 'propre'; // répartition : base « bénéfice » uniquement
  }
  if (this.typeCalcul === 'forfait_intervention' && (this.article || this.typeArticle)) {
    this.invalidate('typeCalcul', 'Un forfait par intervention cible une intervention, des familles / catégories ou est général');
  }
  if (this.base === 'main_oeuvre' && ['pourcentage', 'palier'].includes(this.typeCalcul)
    && (this.article || this.typeArticle)) {
    this.invalidate('base', "La main-d'œuvre se calcule sur la réparation : choisissez une intervention, des familles / catégories ou une règle générale");
  }
  if (this.typeCalcul === 'palier' && (!this.paliers || this.paliers.length === 0)) {
    this.invalidate('paliers', 'Au moins un palier est requis');
  }
  if (this.validTo && this.validFrom && this.validTo < this.validFrom) {
    this.invalidate('validTo', 'La date de fin doit être postérieure à la date de début');
  }
});

const RegleCommission = mongoose.model('RegleCommission', regleSchema);
RegleCommission.CALC_TYPES = CALC_TYPES;
RegleCommission.BASES = BASES;
RegleCommission.BASES_BENEFICE = BASES_BENEFICE;
module.exports = RegleCommission;
