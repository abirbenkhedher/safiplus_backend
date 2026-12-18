const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requirePermission, requireAnyPermission } = require('../middleware/permissions');
const userController = require('../controllers/userController');

// ✅ Route pour récupérer les modules disponibles (accessible à tous les authentifiés)
router.get('/meta/modules', requireAuth, userController.getAvailableModules);
// ✅ Annuaire léger (nom, rôle) pour les écrans réparations / catégories / historique,
//    sans la permission « Utilisateurs » (déclaré AVANT '/:id')
router.get('/annuaire', requireAuth, requireAnyPermission(['users', 'reparations', 'categories', 'history', 'ventes', 'comptoir']), userController.annuaire);

// ✅ Limite de crédit client par employé (déclaré AVANT '/:id')
const { requireAdmin } = require('../middleware/auth');
const creditEmploye = require('../services/creditEmployeService');
router.get('/credits/me', requireAuth, async (req, res) => {
  res.json({ success: true, data: await creditEmploye.resume(req.user._id) });
});
router.get('/credits', requireAuth, requireAdmin, async (req, res) => {
  res.json({ success: true, data: await creditEmploye.liste() });
});
router.get('/credits/alertes', requireAuth, requireAdmin, async (req, res) => {
  res.json({ success: true, data: await creditEmploye.alertes(req.user._id) });
});
router.post('/credits/alertes/vu', requireAuth, requireAdmin, async (req, res) => {
  res.json({ success: true, data: await creditEmploye.marquerVues(req.body?.ids, req.user._id) });
});
router.get('/:id/credits', requireAuth, requireAdmin, async (req, res) => {
  const User = require('../models/User');
  const ok = require('mongoose').isValidObjectId(req.params.id)
    && await User.exists({ _id: req.params.id, ...(req.tenant?.organisation ? { organisation: req.tenant.organisation } : {}) });
  if (!ok) return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
  const [resume, detail] = await Promise.all([creditEmploye.resume(req.params.id), creditEmploye.detail(req.params.id)]);
  res.json({ success: true, data: { ...resume, detail } });
});

// ✅ Routes avec permission granulaire "users"
router.get('/', requireAuth, requirePermission('users'), userController.getAll);
router.get('/:id', requireAuth, requirePermission('users'), userController.getOne);
router.post('/', requireAuth, requirePermission('users'), userController.create);
router.put('/:id', requireAuth, requirePermission('users'), userController.update);
router.delete('/:id', requireAuth, requirePermission('users'), userController.delete);
router.patch('/:id/status', requireAuth, requirePermission('users'), userController.toggleStatus);

module.exports = router;