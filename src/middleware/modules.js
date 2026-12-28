// ============================================================
// ✅ Modules souscrits par l'organisation (formule SaaS)
//   - atelier    : réparations, pannes, statuts, rémunérations
//   - commercial : VENTES (comptoir, devis & factures, règlements, caisse)
//                  (nom technique conservé : données existantes)
//   - achats     : fournisseurs, commandes fournisseur, factures d'achat
// Socle toujours actif : clients, stock, catalogue, dépenses, utilisateurs.
// Absent en base = actif (organisations existantes inchangées).
// Le contexte tenant (middleware/auth) porte ctx.modules.
// Backoffice super admin (contexte système) : non concerné.
// ============================================================
const MODULES = ['atelier', 'commercial', 'achats'];
const LIBELLES_MODULES = { atelier: 'Atelier', commercial: 'Ventes', achats: 'Achats', copiesInternes: 'Copies internes' };

/** Modules d'une organisation (absent = actif). */
const modulesOf = (org) => {
  const m = Object.fromEntries(MODULES.map((k) => [k, org?.modules?.[k] !== false]));
  // ✅ Copies internes : option du module Ventes, INACTIVE sauf si le super admin la coche
  m.copiesInternes = m.commercial && org?.modules?.copiesInternes === true;
  return m;
};

/**
 * Module requis par une requête, d'après son chemin (null = socle).
 * Un seul endroit : appliqué par requireAuth à toutes les routes authentifiées.
 */
const moduleDeRequete = (req) => {
  const url = String(req.originalUrl || '').split('?')[0];
  if (/^\/api\/reparations\/public\//.test(url)) return null; // suivi client public
  if (/^\/api\/remuneration\/clotures(\/|$)/.test(url)) return null; // fin de journée : commune aux deux espaces
  if (/^\/api\/(reparations|ventes-occasion|pannes|statuses|remuneration|mon-dashboard)(\/|$)/.test(url)) return 'atelier';
  if (/^\/api\/registre-factures(\/|$)/.test(url)) return 'copiesInternes'; // option cochée au backoffice (avec Ventes)
  if (/^\/api\/(ventes|reglements|caisse|rapport-commercial)(\/|$)/.test(url)) return 'commercial';
  if (/^\/api\/(commandes-fournisseurs|achats|atelier\/fournisseurs)(\/|$)/.test(url)) return 'achats';
  // Factures d'achat = dépenses de type ACHAT (création, modification, validation)
  if (/^\/api\/depenses(\/|$)/.test(url) && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (req.body?.type === 'ACHAT' || /\/validate$/.test(url)) return 'achats';
  }
  return null;
};

const requireModule = (nom) => (req, res, next) => {
  const ctx = req.tenant || {};
  if (ctx.system) return next();
  if (ctx.modules && ctx.modules[nom] === false) {
    return res.status(403).json({
      success: false,
      code: 'MODULE_INACTIF',
      message: `Le module « ${LIBELLES_MODULES[nom] || nom} » n'est pas activé pour votre société.`,
    });
  }
  return next();
};

module.exports = { MODULES, LIBELLES_MODULES, modulesOf, moduleDeRequete, requireModule };
