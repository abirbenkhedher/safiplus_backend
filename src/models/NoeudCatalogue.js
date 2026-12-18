const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ CATALOGUE D'ARTICLES (§2.3) — un nœud de l'arbre (commun à la société)
//   Chargeurs (niveau 1) › Type C (2) › Inkax (3) › 20W (4)
//   Un article (Stock.catalogue) peut être rattaché à n'importe quel nœud.
//   ancetres + chemin sont maintenus par le service : les statistiques regroupent
//   un nœud et tout ce qui est en dessous sans parcourir l'arbre.
// ============================================================
const NIVEAU_MAX = 4;

const noeudSchema = new mongoose.Schema({
  nom: { type: String, required: [true, 'Le nom est obligatoire'], trim: true, maxlength: 80 },
  parent: { type: mongoose.Schema.Types.ObjectId, ref: 'NoeudCatalogue', default: null, index: true },
  ancetres: [{ type: mongoose.Schema.Types.ObjectId, ref: 'NoeudCatalogue' }], // racine → parent
  niveau: { type: Number, min: 1, max: NIVEAU_MAX, required: true },
  chemin: { type: String, default: '' }, // « Chargeurs › Type C › Inkax »
  // ✅ §2.8 Taux de TVA (facultatif ; null = celui du niveau au-dessus, sinon non renseigné)
  tauxTVA: { type: Number, default: null, min: 0, max: 100 },
  ordre: { type: Number, default: 0 },
  isActive: { type: Boolean, default: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

noeudSchema.plugin(tenantPlugin, { scope: 'organisation' });
noeudSchema.index({ organisation: 1, parent: 1, nom: 1 }, { unique: true, collation: { locale: 'fr', strength: 2 } });
noeudSchema.index({ ancetres: 1 });

const NoeudCatalogue = mongoose.model('NoeudCatalogue', noeudSchema);
NoeudCatalogue.NIVEAU_MAX = NIVEAU_MAX;
NoeudCatalogue.SEPARATEUR = ' › ';
module.exports = NoeudCatalogue;
