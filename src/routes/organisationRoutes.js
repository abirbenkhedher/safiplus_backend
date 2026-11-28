const express = require('express');
const router = express.Router();
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
const ctrl = require('../controllers/organisationController');

// ✅ Gestion des organisations (franchisés) — SUPER_ADMIN uniquement
router.get('/', requireAuth, requireSuperAdmin, ctrl.getAll);
// ✅ Inscriptions en ligne à valider (compteur du menu) — avant '/:id'
router.get('/demandes/compte', requireAuth, requireSuperAdmin, ctrl.compterDemandes);
router.get('/:id', requireAuth, requireSuperAdmin, ctrl.getOne);
router.post('/', requireAuth, requireSuperAdmin, ctrl.create);
router.put('/:id', requireAuth, requireSuperAdmin, ctrl.update);
router.patch('/:id/status', requireAuth, requireSuperAdmin, ctrl.toggleStatus);
router.post('/:id/valider', requireAuth, requireSuperAdmin, ctrl.valider);
router.post('/:id/refuser', requireAuth, requireSuperAdmin, ctrl.refuser);
router.post('/:id/owners', requireAuth, requireSuperAdmin, ctrl.addOwner);

module.exports = router;
