const express = require("express");
const router = express.Router();
const statistiquesController = require("../controllers/statistiquesController");

// ✅ Authentification obligatoire (fournit aussi le contexte multi-tenant)
const { requireAuth } = require("../middleware/auth");
const { requirePermission } = require("../middleware/permissions");
router.use(requireAuth, requirePermission("statistiques"));

// Route 1 : Vue d'ensemble
router.get("/overview", statistiquesController.getOverview);

// Route 2 : Réparations
router.get("/reparations", statistiquesController.getReparations);

// Route 3 : Familles
router.get("/familles", statistiquesController.getFamilles);

// Route 4 : Catégories
router.get("/categories", statistiquesController.getCategories);

// Route 5 : Export (JSON pour l'instant)
router.get("/export", statistiquesController.exportData);

// Route 6 : Appareils
router.get("/appareils", statistiquesController.getAppareils);

// Route 7 : Réparateurs
router.get("/reparateurs", statistiquesController.getReparateurs);

// ✅ NOUVEAU : Route 8 : Statuts
router.get("/statuts", statistiquesController.getStatuts);

// ✅ NOUVEAU : Bénéfice
router.get("/benefice", statistiquesController.getBenefice);

// ✅ Bénéfice détaillé par famille / catégorie
router.get("/benefice-familles", statistiquesController.getBeneficeFamilles);
// ✅ Répartition des dépenses générales (prorata CA / parts égales / % fixes) — réglage de la société
const repartitionDep = require("../services/repartitionDepensesService");
router.get("/repartition-depenses", async (req, res) => res.json({ success: true, data: await repartitionDep.lire() }));
router.put("/repartition-depenses", require("../middleware/auth").requireAdmin, async (req, res) => {
  const avant = await repartitionDep.lire();
  const data = await repartitionDep.enregistrer(req.body);
  await require("../services/historyService").logAction({ entityType: "Organisation", entityId: req.user.organisation, action: "UPDATE", userId: req.user._id, req, changes: { repartitionDepenses: { old: avant, new: data } } });
  res.json({ success: true, message: "Répartition des dépenses générales enregistrée", data });
});

// ✅ Résultat par activité : Atelier / Commerce / Global (cahier Commerce déc. 2026)
const resultat = require("../services/resultatActivitesService");
const periode = (req) => {
  const jourValide = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const to = jourValide(req.query.to) ? req.query.to : new Date().toISOString().slice(0, 10);
  const from = jourValide(req.query.from) ? req.query.from : `${to.slice(0, 7)}-01`;
  return { from, to };
};
router.get("/financier", async (req, res) => {
  const { from, to } = periode(req);
  res.json({ success: true, data: await resultat.financier(from, to) });
});
router.get("/financier/detail", async (req, res) => {
  const { from, to } = periode(req);
  res.json({ success: true, data: await resultat.detail(String(req.query.indicateur || ""), from, to) });
});
// Règle de répartition des charges communes (historique par mois) — modification : administrateur
router.get("/repartition-activites", async (req, res) => res.json({ success: true, data: await resultat.lire() }));
router.put("/repartition-activites", require("../middleware/auth").requireAdmin, async (req, res) => {
  const avant = await resultat.lire();
  const data = await resultat.enregistrer(req.body, req.user._id);
  await require("../services/historyService").logAction({ entityType: "Organisation", entityId: req.user.organisation, action: "UPDATE", userId: req.user._id, req, changes: { repartitionActivites: { old: avant.historique, new: data.historique } } });
  res.json({ success: true, message: "Répartition des charges communes enregistrée", data });
});

// ✅ Vente occasion (ventes, encaissements, échéances dépassées)
router.get("/ventes-occasion", statistiquesController.getVentesOccasion);

module.exports = router;