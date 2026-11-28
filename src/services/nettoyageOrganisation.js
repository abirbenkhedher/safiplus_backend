// ============================================================
// ✅ Suppression de toutes les données d'une organisation
//    (annulation d'une inscription en ligne échouée à mi-chemin)
// ============================================================
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { runAsSystem } = require('../config/tenantContext');
const Organisation = require('../models/Organisation');

/** Charge tous les modèles (hors serveur, seuls ceux déjà requis existent). */
const chargerTousLesModeles = () => {
  const dir = path.join(__dirname, '..', 'models');
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.js')) require(path.join(dir, f));
};

/** Supprime les documents de toutes les collections qui ont un champ `organisation`. */
const supprimerDonneesOrganisation = (organisationId, { avecOrganisation = false, garder = [] } = {}) => runAsSystem(async () => {
  chargerTousLesModeles();
  const org = new mongoose.Types.ObjectId(String(organisationId));
  const exclus = new Set(['Organisation', ...garder]);
  for (const nom of mongoose.modelNames()) {
    if (exclus.has(nom)) continue;
    const Model = mongoose.model(nom);
    if (!Model.schema.path('organisation')) continue;
    // Collection native : pas de hooks (historique, garde-fous de clôture...)
    // eslint-disable-next-line no-await-in-loop
    await Model.collection.deleteMany({ organisation: org });
  }
  if (avecOrganisation) await Organisation.collection.deleteOne({ _id: org });
});

module.exports = { supprimerDonneesOrganisation };
