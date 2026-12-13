const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ ÉCRITURES DE RÉMUNÉRATION HORS COMMISSIONS (§9, §11.1)
// salaire : généré à la clôture de période (clé unique)
// prime / ajustement : saisie manuelle (montant signé pour ajustement)
// Jamais supprimées : annulation = contre-écriture.
// ============================================================
const ecritureSchema = new mongoose.Schema({
  reparateur: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  type: { type: String, enum: ['salaire', 'prime', 'ajustement'], required: true },
  periode: { type: String, required: true },   // YYYY-MM
  date: { type: Date, default: Date.now },        // date effective (calcul / saisie)
  // ✅ Date de RÉFÉRENCE (mois concerné) : la prime est déduite du bénéfice de ce mois dans les
  //    statistiques, même calculée plus tard. null (anciennes) : fin de période de la prime, sinon date.
  dateReference: { type: Date, default: null, index: true },
  montant: { type: Number, required: true },   // brut (signé)
  libelle: { type: String, trim: true, default: '' }, // motif
  // ✅ Prime indépendante des commissions : nature et activité concernée
  //    activite : ATELIER (défaut, déduite du bénéfice de l'atelier) ou COMMERCE (résultat du Commerce)
  typePrime: { type: String, enum: ['exceptionnelle', 'rendement', 'mensuelle', 'objectif', 'autre', null], default: null },
  activite: { type: String, enum: ['ATELIER', 'COMMERCE', null], default: null },
  contrat: { type: mongoose.Schema.Types.ObjectId, ref: 'ContratReparateur', default: null },
  cle: { type: String, default: null },        // idempotence (ex: salaire:<user>:<periode>)
  statut: { type: String, enum: ['validee', 'annulee'], default: 'validee' },
  annule: { type: mongoose.Schema.Types.ObjectId, ref: 'EcritureRemuneration', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // ✅ Prime sur bénéfice : source dont le bénéfice est réduit dans les statistiques
  //    (famille, vente occasion ou total ; prime sans source = déduite du total)
  sourceBenefice: {
    type: new mongoose.Schema({
      // selection : plusieurs familles / catégories (réparations et vente occasion)
      cible: { type: String, enum: ['famille', 'occasion', 'total', 'selection', 'commerce'], required: true }, // commerce : bénéfice du Commerce
      // ✅ Base : bénéfice net CLÔTURÉ (défaut, anciennes primes) ou bénéfice net (réparations réalisées = sorties réparées)
      base: { type: String, enum: ['cloture', 'net'], default: 'cloture' },
      familles: [{ type: String }],   // ids de familles + « VENTE_OCCASION »
      categories: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Categorie' }],
      cleSelection: { type: String, default: '' }, // même sélection = même suite de périodes
      // Part de la prime imputée à chaque élément (au prorata de son bénéfice à la création)
      repartition: { type: mongoose.Schema.Types.Mixed, default: null },
      montantUnite: { type: Number, default: null }, // mode « par unité »
      unites: { type: Number, default: null },
      famille: { type: mongoose.Schema.Types.ObjectId, ref: 'Famille', default: null },
      // ✅ cible occasion : catégorie (vente GSM / PC occasion) ; null = toute la vente occasion
      categorie: { type: mongoose.Schema.Types.ObjectId, ref: 'Categorie', default: null },
      nom: { type: String, default: '' },
      du: { type: Date, required: true },
      au: { type: Date, required: true },
      mode: { type: String, enum: ['pct_chacun', 'pct_partage', 'fixe', 'unite_chacun', 'unite_partage'], required: true },
      taux: { type: Number, default: null },
      benefice: { type: Number, default: 0 },
      groupe: { type: String, default: '' },
    }, { _id: false }),
    default: null,
  },
}, { timestamps: true });

// ✅ Par société ; boutique = boutique qui porte le coût (salaire : boutique de rattachement)
ecritureSchema.plugin(tenantPlugin, { scope: 'organisation' });
ecritureSchema.add({ boutique: { type: mongoose.Schema.Types.ObjectId, ref: 'Boutique', default: null } });
ecritureSchema.index(
  { organisation: 1, cle: 1 },
  { unique: true, partialFilterExpression: { cle: { $type: 'string' } } }
);
ecritureSchema.index({ organisation: 1, reparateur: 1, periode: 1 });

module.exports = mongoose.model('EcritureRemuneration', ecritureSchema);
