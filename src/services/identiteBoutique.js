// ============================================================
// ✅ Identité imprimée d'une boutique (tickets de réparation, SMS)
// ------------------------------------------------------------
// Chaque société / boutique imprime SES informations (plus de nom,
// adresse, téléphone ou logo communs à toute la plateforme).
// Ordre : en-tête des documents (Paramètres) → fiche boutique → société.
// ============================================================
const Boutique = require('../models/Boutique');
const Organisation = require('../models/Organisation');
const ParametresAtelier = require('../models/ParametresAtelier');

const idDe = (v) => (v && v._id ? v._id : v) || null;

/**
 * @returns {Promise<{nom, adresse, telephone, email, logo}>}
 * `telephone` : les numéros de la boutique, UN PAR LIGNE (séparés par "\n", sans « Tél ») :
 *   le 2e numéro s'imprime sous le premier.
 * `logo` seulement si `avecLogo` (data URL ou '').
 */
const identiteBoutique = async ({ boutique, organisation } = {}, { avecLogo = false } = {}) => {
  const boutiqueId = idDe(boutique);
  const [b, params] = await Promise.all([
    boutiqueId ? Boutique.findById(boutiqueId).select('nom adresse telephone email organisation').lean() : null,
    boutiqueId
      ? ParametresAtelier.findOne({ boutique: boutiqueId }).select(`commerce${avecLogo ? ' +logo' : ''}`).lean()
      : null,
  ]);
  const orgId = idDe(organisation) || b?.organisation;
  const org = orgId ? await Organisation.findById(orgId).select('nom').lean() : null;
  const c = params?.commerce || {};
  const premier = (...v) => v.map((x) => String(x || '').trim()).find(Boolean) || '';

  return {
    nom: premier(c.raisonSociale, org?.nom, b?.nom),
    adresse: premier(c.adresse, b?.adresse),
    telephone: [premier(c.telephone, b?.telephone), premier(c.telephone2)].filter(Boolean).join('\n'),
    email: premier(c.email, b?.email),
    logo: avecLogo ? params?.logo || '' : '',
  };
};

module.exports = { identiteBoutique };
