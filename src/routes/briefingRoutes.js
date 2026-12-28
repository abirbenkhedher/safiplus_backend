const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { briefing } = require('../services/briefingService');

// ============================================================
// ✅ /api/briefing : briefing du matin (administrateurs seulement)
// ============================================================
const router = express.Router();
router.get('/', requireAuth, requireAdmin, async (req, res, next) => {
  try { res.json({ success: true, data: await briefing(req.user) }); } catch (e) { next(e); }
});

module.exports = router;
