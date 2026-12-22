const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { requirePermission, requireAnyPermission } = require('../middleware/permissions');
const { idempotent } = require('../middleware/idempotency');
const svc = require('../services/promotionService');

// ============================================================
// ✅ /api/promotions : prix promotionnels programmés (droit « stock » pour créer / arrêter)
// ============================================================
const router = express.Router();
router.use(requireAuth);
const read = requireAnyPermission(['stock', 'stock:read', 'ventes', 'ventes:read', 'comptoir']);
const write = requirePermission('stock');
const rep = (fn, code = 200) => async (req, res, next) => {
  try { res.status(code).json({ success: true, data: await fn(req) }); } catch (e) { next(e); }
};

router.get('/', read, rep((req) => svc.lister(req.query)));
router.post('/', write, idempotent, rep((req) => svc.creer(req.body || {}, req.user), 201));
router.post('/:id/arreter', write, idempotent, rep((req) => svc.arreter(req.params.id, req.user)));

module.exports = router;
