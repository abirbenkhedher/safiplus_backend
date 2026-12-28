const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const svc = require('../services/relanceService');

// ============================================================
// ✅ /api/relances : relance des clients perdus (administrateurs seulement)
//   GET  /   → clients à relancer (?relances=1 : avec ceux déjà relancés / écartés)
//   POST /   → { client, motif, canal: sms|whatsapp|appel|ignore, message, boutique }
// ============================================================
const router = express.Router();
router.use(requireAuth, requireAdmin);
const rep = (fn) => async (req, res, next) => {
  try { res.json({ success: true, data: await fn(req) }); } catch (e) { next(e); }
};
router.get('/', rep((req) => svc.lister({ afficherRelances: String(req.query.relances) === '1' })));
router.post('/', rep((req) => svc.relancer(req.body || {}, req.user)));

module.exports = router;
