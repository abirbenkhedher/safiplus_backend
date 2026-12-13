const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ RÈGLE DE COMMISSION (versionnée, commune à la société ; exception par boutique possible)
// Ciblage : réparateur (null = tous) × [article | catégorie | type
// d'article | panne/intervention] (tous null = règle générale).
// Une règle déjà utilisée n'est jamais modifiée : nouvelle version.
// ============================================================
// fixe_vente : montant fixe par vente (Commerce) ; prime_fixe : montant fixe par mois et par bénéficiaire
const CALC_TYPES = ['pourcentage', 'fixe_unite', 'forfait_intervention', 'palier', 'fixe_vente', 'prime_fixe'];
// benefice_net         : % du bénéfice net CLÔTURÉ du mois (TTC) = prix des dossiers clôturés
//                        (réalisés, livrés, payés) − coût des pièces − part des dépenses
//                        imputées à la famille (nom historique : les règles existantes gardent ce calcul)
// benefice_net_periode : % du bénéfice net du mois (TTC) : mêmes calculs sur les réparations
//                        RÉALISÉES dans le mois (« Sortie réparée », payées ou non ; date de livraison)
// ✅ Bases communes Atelier + Commerce (calcul mensuel, voir commissionsReglesService) :
//    ca / ca_cloture             : chiffre d'affaires réalisé / clôturé (HT ou TTC : baseTaxe)
//    marge_brute / _cloture      : CA HT − coût des articles vendus / des pièces
const BASES = ['prix_vente', 'main_oeuvre', 'marge', 'cout_achat', 'benefice_net', 'benefice_net_periode',
  'ca', 'ca_cloture', 'marge_brute', 'marge_brute_cloture'];
const BASES_BENEFICE = ['benefice_net', 'benefice_net_periode'];
const BASES_GENERALES = ['ca', 'ca_cloture', 'marge_brute', 'marge_brute_cloture'];
const ACTIVITES = ['ATELIER', 'COMMERCE'];
// ✅ Qui touche la commission ?
//   auteur   : chaque commercial sur SES ventes / chaque technicien sur SES interventions
//   caissier : chaque caissier sur les ventes enregistrées à son nom (Commerce)
//   designes : chaque bénéficiaire choisi touche la commission sur TOUT le périmètre
//   equipe   : une seule commission sur tout le périmètre, partagée entre les bénéficiaires
const ATTRIBUTIONS = ['auteur', 'caissier', 'designes', 'equipe'];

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

  // ✅ Commun Atelier & Commerce (cahier « primes et commissions », 2026-12)
  activites: { type: [{ type: String, enum: ACTIVITES }], default: ['ATELIER'] },
  // Périmètre Commerce : rayons / familles / catégories / sous-catégories (descendants compris), articles
  noeuds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'NoeudCatalogue' }],
  articles: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Stock' }],
  // CA : hors taxes ou TTC
  baseTaxe: { type: String, enum: ['HT', 'TTC'], default: 'TTC' },
  // Montants fixes (article, vente, intervention) : opérations réalisées ou intégralement réglées
  operations: { type: String, enum: ['realisees', 'reglees'], default: 'reglees' },
  attribution: { type: String, enum: ATTRIBUTIONS, default: 'auteur' },
  // auteur / caissier : limite aux personnes choisies (vide = tous) ; designes / equipe : obligatoire
  beneficiaires: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  // equipe : parts en % (vide = parts égales)
  partsEquipe: { type: [new mongoose.Schema({ user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, pct: { type: Number, min: 0, max: 100 } }, { _id: false })], default: [] },
  // Bénéfice net du Commerce (familles / rayons) : affectation des charges du Commerce
  //   aucune : marge après charges directes (PAS un bénéfice net complet) ;
  //   prorata_ca / prorata_marge : charges du Commerce de la boutique (dépenses « Commerce » + part des
  //   charges communes) × CA (ou marge) du périmètre ÷ CA (ou marge) de tout le Commerce du mois
  chargesCommerce: { type: String, enum: ['aucune', 'prorata_ca', 'prorata_marge'], default: 'aucune' },
  // Cumul : s'ajoute aux autres règles au lieu d'être en concurrence avec elles
  cumulable: { type: Boolean, default: false },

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

/** Règle traitée par le moteur historique de l'Atelier (par réparation / bénéfice mensuel). */
const estClassique = (r) => {
  const acts = r.activites && r.activites.length ? r.activites : ['ATELIER'];
  return acts.length === 1 && acts[0] === 'ATELIER' && (r.attribution || 'auteur') === 'auteur'
    && !['fixe_vente', 'prime_fixe'].includes(r.typeCalcul) && !BASES_GENERALES.includes(r.base)
    && (r.operations || 'reglees') === 'reglees';
};

regleSchema.pre('validate', function () {
  // ✅ Activités / bénéficiaires normalisés (ancien champ « reparateur » = un seul bénéficiaire)
  const uniqIds = (a) => [...new Map((a || []).filter(Boolean).map((x) => [String(x._id || x), x])).values()];
  this.activites = [...new Set((this.activites || []).filter(Boolean))];
  if (!this.activites.length) this.activites = ['ATELIER'];
  if (this.reparateur && !(this.beneficiaires || []).length) this.beneficiaires = [this.reparateur];
  this.beneficiaires = uniqIds(this.beneficiaires);
  this.reparateur = this.attribution === 'auteur' && this.beneficiaires.length === 1 ? this.beneficiaires[0] : null;
  this.noeuds = uniqIds(this.noeuds);
  this.articles = uniqIds(this.articles);
  const commerce = this.activites.includes('COMMERCE');
  const atelier = this.activites.includes('ATELIER');
  if (!commerce && (this.noeuds.length || this.articles.length)) {
    this.invalidate('noeuds', 'Rayons / articles vendus : cochez l\'activité Commerce');
  }
  if (['designes', 'equipe'].includes(this.attribution) && !this.beneficiaires.length) {
    this.invalidate('beneficiaires', 'Choisissez au moins un bénéficiaire');
  }
  if (this.attribution === 'caissier' && !commerce) this.invalidate('attribution', 'Le caissier n\'existe que pour les ventes (Commerce)');
  if (this.attribution === 'equipe' && (this.partsEquipe || []).length) {
    const tot = this.partsEquipe.reduce((t, x) => t + (Number(x.pct) || 0), 0);
    if (Math.abs(tot - 100) > 0.01) this.invalidate('partsEquipe', `Les parts de l'équipe doivent faire 100 % (actuellement ${Math.round(tot * 100) / 100} %)`);
    const membres = new Set(this.beneficiaires.map(String));
    if (this.partsEquipe.some((x) => !membres.has(String(x.user)))) this.invalidate('partsEquipe', 'Chaque part doit concerner un bénéficiaire de la règle');
  } else if (this.attribution !== 'equipe') this.partsEquipe = [];
  if (this.typeCalcul === 'prime_fixe' && !this.beneficiaires.length) this.invalidate('beneficiaires', 'Prime fixe : choisissez le ou les bénéficiaires');
  if (this.typeCalcul === 'fixe_vente' && !commerce) this.invalidate('typeCalcul', 'Le montant par vente concerne le Commerce');
  if (this.typeCalcul === 'forfait_intervention' && !atelier) this.invalidate('typeCalcul', 'Le montant par intervention concerne l\'Atelier');
  if (BASES_GENERALES.includes(this.base) && this.typeCalcul !== 'pourcentage') {
    this.invalidate('typeCalcul', 'Chiffre d\'affaires et marge brute se calculent en pourcentage');
  }
  if (commerce && ['prix_vente', 'main_oeuvre', 'marge', 'cout_achat'].includes(this.base) && this.typeCalcul === 'pourcentage') {
    this.invalidate('base', 'Pour le Commerce, choisissez le chiffre d\'affaires, la marge brute ou le bénéfice net');
  }
  if (commerce && this.typeCalcul === 'palier') this.invalidate('typeCalcul', 'Le barème par paliers concerne l\'Atelier');
  if (!estClassique(this) && (this.article || this.typeArticle)) {
    this.invalidate('article', 'Article / type d\'article : règle Atelier « auteur » seulement ; pour le Commerce choisissez des articles vendus');
  }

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
RegleCommission.BASES_GENERALES = BASES_GENERALES;
RegleCommission.ACTIVITES = ACTIVITES;
RegleCommission.ATTRIBUTIONS = ATTRIBUTIONS;
RegleCommission.estClassique = estClassique;
module.exports = RegleCommission;
