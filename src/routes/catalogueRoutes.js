const express = require('express');
const router = express.Router();
const svc = require('../services/catalogueService');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requirePermission, requireAnyPermission } = require('../middleware/permissions');
const { logAction } = require('../services/historyService');

// ============================================================
// ✅ CATALOGUE D'ARTICLES (/api/catalogue) — §2.3
//   Lecture : tout utilisateur connecté (fiche article, filtres, statistiques)
//   Arbre et classement : permission « stock » ; activation / noms des niveaux : administrateur
// ============================================================
const log = (req, id, action, comment) => logAction({ entityType: 'Stock', entityId: id, action, userId: req.user._id, req, comment }).catch(() => {});

router.get('/parametres', requireAuth, async (req, res) => res.json({ success: true, data: await svc.parametres() }));
router.put('/parametres', requireAuth, requireAdmin, async (req, res) => {
  const data = await svc.majParametres(req.body || {});
  res.json({ success: true, message: data.actif ? 'Catalogue activé' : 'Catalogue désactivé', data });
});

// ✅ Lot 2 : statistiques par catalogue (?from&to[&format=xlsx])
router.get('/statistiques', requireAuth, requireAnyPermission(['rapport_commercial', 'rapports', 'statistiques', 'stock']), async (req, res) => {
  const { statsCatalogue, excelCatalogue } = require('../services/statsCatalogueService');
  const { rangeFromQuery } = require('../utils/appError');
  const [from, to] = rangeFromQuery(req.query);
  const r = await statsCatalogue({ from, to });
  // ✅ Coûts et marges : seulement pour les personnes autorisées (même règle que les analyses)
  if (!require('../services/analysesVentesService').voitMarges(req.user)) {
    const sans = (x) => { if (x) { delete x.cout; delete x.marge; delete x.tauxMarge; } return x; };
    r.noeuds.forEach(sans); r.articles.forEach(sans); sans(r.total); sans(r.nonClasses);
    r.marges = false;
  } else r.marges = true;
  if (req.query.format === 'xlsx') {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="ventes-par-catalogue.xlsx"');
    await excelCatalogue(r).xlsx.write(res);
    return res.end();
  }
  res.json({ success: true, data: r });
});

router.get('/arbre', requireAuth, async (req, res) => res.json({ success: true, data: await svc.arbre({ inactifs: req.query.actifs !== 'true' }) }));
router.post('/', requireAuth, requirePermission('stock'), async (req, res) => {
  const n = await svc.creer(req.body || {}, req.user._id);
  res.status(201).json({ success: true, message: `« ${n.chemin} » ajouté`, data: n });
});
router.post('/classer', requireAuth, requirePermission('stock'), async (req, res) => {
  const toutesBoutiques = !!req.body?.toutesBoutiques;
  if (toutesBoutiques && !['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
    return res.status(403).json({ success: false, message: "Seul l'administrateur peut modifier les autres boutiques" });
  }
  const r = await svc.classer({ ...(req.body || {}), toutesBoutiques });
  // ✅ §2.4 Une ligne d'historique par article (ancien → nouveau classement)
  for (const d of r.detail) {
    await logAction({
      entityType: 'Stock', entityId: d._id, action: 'UPDATE', userId: req.user._id, req,
      changes: { catalogue: { old: d.ancien, new: r.cible?._id || null } },
      comment: `Catalogue : classé dans ${r.cible?.chemin || '« Non classés »'} (reclassement groupé)`,
    }).catch(() => {});
  }
  const cible = r.cible?.chemin || '« Non classés »';
  res.json({
    success: true,
    message: `${r.modifies} article(s) classé(s) dans ${cible}${r.autresBoutiques ? ` + ${r.autresBoutiques} fiche(s) dans les autres boutiques` : ''}`,
    data: { modifies: r.modifies, autresBoutiques: r.autresBoutiques, cible: r.cible },
  });
});
// ✅ Rattacher plusieurs niveaux (familles…) sous un même rayon, ou les en retirer (parent null)
router.post('/rattacher', requireAuth, requirePermission('stock'), async (req, res) => {
  const r = await svc.rattacher(req.body || {});
  const ou = r.cible ? `sous « ${r.cible.chemin} »` : 'au premier niveau';
  res.json({ success: true, message: `${r.deplaces} rattaché(s) ${ou}${r.refus.length ? ` · ${r.refus.length} refusé(s)` : ''}`, data: r });
});
router.put('/:id', requireAuth, requirePermission('stock'), async (req, res) => {
  const n = await svc.modifier(req.params.id, req.body || {});
  res.json({ success: true, message: 'Catalogue mis à jour', data: n });
});
router.delete('/:id', requireAuth, requirePermission('stock'), async (req, res) => {
  const n = await svc.supprimer(req.params.id);
  res.json({ success: true, message: `« ${n.chemin} » supprimé`, data: n });
});

module.exports = router;
