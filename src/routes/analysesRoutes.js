const express = require('express');
const router = express.Router();
const svc = require('../services/analysesVentesService');
const { requireAuth } = require('../middleware/auth');
const { requireAnyPermission } = require('../middleware/permissions');
const { rangeFromQuery, isJour } = require('../utils/appError');

// ============================================================
// ✅ ANALYSES COMMERCIALES (/api/analyses) — cahier Commerce déc. 2026, Parties IV et V
//   Accès : mêmes droits que les statistiques par catalogue. Coûts, marges et valeurs de stock
//   seulement pour l'administrateur et les droits statistiques / rapports / rapport commercial /
//   « voir les marges » (service : voitMarges).
// ============================================================
router.use(requireAuth, requireAnyPermission(['rapport_commercial', 'rapports', 'statistiques', 'stock']));

const envoyerExcel = async (res, wb, nom) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${nom}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
};

router.get('/palmares', async (req, res) => {
  const [from, to] = rangeFromQuery(req.query);
  const r = await svc.palmares({ from, to, query: req.query, user: req.user });
  if (req.query.format === 'xlsx') return envoyerExcel(res, svc.excelPalmares(r), `palmares-${r.axe}`);
  res.json({ success: true, data: r });
});

router.get('/sante', async (req, res) => {
  const [from, to] = rangeFromQuery(req.query);
  const r = await svc.sante({ from, to, query: req.query, user: req.user });
  if (req.query.format === 'xlsx') {
    // Même vue que l'écran : observation choisie, tri de l'écran
    const obs = String(req.query.observation || '');
    const lignes = obs === 'a_perte' ? r.articles.filter((a) => a.a_perte) : obs ? r.articles.filter((a) => a.observation === obs) : r.articles;
    return envoyerExcel(res, svc.excelSante(r, lignes), 'sante-des-articles');
  }
  res.json({ success: true, data: r });
});

router.get('/evolution', async (req, res) => {
  const [from, to] = rangeFromQuery(req.query);
  res.json({ success: true, data: await svc.evolution({ from, to, query: req.query, user: req.user }) });
});

// A = from / to ; B = from2 / to2
router.get('/comparaison', async (req, res) => {
  const a = rangeFromQuery({ from: req.query.from, to: req.query.to });
  const b = rangeFromQuery({ from: req.query.from2, to: req.query.to2 });
  // Indicateurs financiers (dépenses, bénéfice) : droit « statistiques » (comme l'onglet Résultat)
  let financier = null;
  const u = req.user;
  const stats = ['ADMIN', 'SUPER_ADMIN'].includes(u.role) || (u.permissions || []).includes('statistiques');
  if (stats && [req.query.from, req.query.to, req.query.from2, req.query.to2].every(isJour)) {
    const fin = require('../services/resultatActivitesService');
    const [fa, fb] = await Promise.all([fin.financier(req.query.from, req.query.to), fin.financier(req.query.from2, req.query.to2)]);
    const colonne = ['atelier', 'commerce', 'global'].includes(req.query.activite) ? req.query.activite : 'commerce';
    financier = { colonne, a: fa, b: fb };
  }
  const r = await svc.comparaison({ a, b, query: req.query, user: req.user, financier });
  if (req.query.format === 'xlsx') return envoyerExcel(res, svc.excelComparaison(r), 'comparaison-periodes');
  res.json({ success: true, data: r });
});

module.exports = router;
