const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ RÈGLE DE COMMISSION (versionnée, commune à la société ; exception par boutique possible)
// Ciblage : réparateur (null = tous) × [article | catégorie | type
// d'article | panne/intervention] (tous null = règle générale).
// Une règle déjà utilisée n'est jamais modifiée : nouvelle version.
// ============================================================
const CALC_TYPES = ['pourcentage', 'fixe_unite', 'forfait_intervention', 'palier'];
// benefice_net : % du bénéfice net MENSUEL (TTC) = prix des dossiers − coût des pièces
//                − part des dépenses imputées à la famille (calcul par période)
const BASES = ['prix_vente', 'main_oeuvre', 'marge', 'cout_achat', 'benefice_net'];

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
  const targets = [this.article, this.categorie, this.typeArticle, this.panne, this.famille].filter(Boolean);
  if (targets.length > 1) {
    this.invalidate('article', 'Une règle cible un seul élément : article, catégorie, famille, type ou intervention');
  }
  if (this.base === 'benefice_net') {
    if (this.typeCalcul !== 'pourcentage') this.invalidate('typeCalcul', 'Le bénéfice net se calcule en pourcentage');
    if (this.article || this.typeArticle || this.panne) {
      this.invalidate('base', 'Bénéfice net : choisissez une famille, une catégorie ou une règle générale');
    }
  } else {
    if (this.famille) this.invalidate('famille', 'La cible « famille » est réservée à la base « bénéfice net »');
    this.repartitionBenefice = 'propre'; // répartition : base « bénéfice » uniquement
  }
  if (this.typeCalcul === 'forfait_intervention' && (this.article || this.categorie || this.typeArticle)) {
    this.invalidate('typeCalcul', 'Un forfait par intervention cible une panne/intervention ou est général');
  }
  if (this.base === 'main_oeuvre' && ['pourcentage', 'palier'].includes(this.typeCalcul)
    && (this.article || this.categorie || this.typeArticle)) {
    this.invalidate('base', "La main-d'œuvre se calcule sur la réparation : choisissez une intervention / panne ou une règle générale");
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
module.exports = RegleCommission;
