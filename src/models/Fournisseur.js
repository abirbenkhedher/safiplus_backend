const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ✅ Fournisseurs : partagés par toutes les boutiques d'une organisation
const fournisseurSchema = new mongoose.Schema({
  // ✅ Référence du fournisseur dans la société (« 001 ») : unique ; proposée automatiquement (plus grande + 1)
  reference: { type: String, trim: true, default: '', maxlength: 30 },
  nom: { type: String, required: [true, 'Le nom est obligatoire'], trim: true },
  telephone: { type: String, trim: true, default: '' },
  email: { type: String, trim: true, lowercase: true, default: '' },
  adresse: { type: String, trim: true, default: '' },
  matriculeFiscal: { type: String, trim: true, default: '' },
  observation: { type: String, trim: true, default: '' },
  // ✅ §3.2 Format de ses fichiers / copier-coller Excel (rôles des colonnes, en-tête, prix HT/TTC)
  formatImport: {
    roles: { type: [String], default: undefined },
    entete: { type: Boolean, default: undefined },
    base: { type: String, enum: ['HT', 'TTC', null], default: undefined },
  },
  isActive: { type: Boolean, default: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

fournisseurSchema.plugin(tenantPlugin, { scope: 'organisation' });
fournisseurSchema.index(
  { organisation: 1, nom: 1 },
  { unique: true, collation: { locale: 'fr', strength: 2 } }
);
fournisseurSchema.index(
  { organisation: 1, reference: 1 },
  { unique: true, name: 'fournisseur_reference_unique', partialFilterExpression: { reference: { $gt: '' } } }
);

/**
 * Prochaine référence de la société : plus grande référence terminée par un nombre + 1,
 * même préfixe et même nombre de chiffres (« 061 » → « 062 », « F-009 » → « F-010 ») ; « 001 » s'il n'y en a aucune.
 */
fournisseurSchema.statics.prochaineReference = async function prochaineReference(filtre = {}) {
  const refs = await this.find({ ...filtre, reference: { $gt: '' } }).select('reference').lean();
  let meilleur = null;
  for (const { reference } of refs) {
    const m = /^(.*?)(\d+)$/.exec(reference || '');
    if (!m) continue;
    const n = Number(m[2]);
    if (!meilleur || n > meilleur.n) meilleur = { prefixe: m[1], n, largeur: m[2].length };
  }
  if (!meilleur) return '001';
  return `${meilleur.prefixe}${String(meilleur.n + 1).padStart(meilleur.largeur, '0')}`;
};

module.exports = mongoose.model('Fournisseur', fournisseurSchema);
