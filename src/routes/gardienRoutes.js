const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const svc = require('../services/gardienService');

// ============================================================
// ✅ /api/gardien : gardien anti-fraude (administrateurs seulement)
//   GET  /         → alertes de la période (?du=AAAA-MM-JJ&au=AAAA-MM-JJ, défaut : 30 derniers jours)
//   GET  /resume   → nombre d'alertes à voir (badge du menu)
//   POST /vu       → { cle, vu: true|false, note } : alerte vérifiée / à revoir
// ============================================================
const router = express.Router();
router.use(requireAuth, requireAdmin);
const rep = (fn) => async (req, res, next) => {
  try { res.json({ success: true, ...(await fn(req)) }); } catch (e) { next(e); }
};

router.get('/', rep(async (req) => ({ data: await svc.analyser({ du: req.query.du, au: req.query.au }, req.user) })));
router.get('/resume', rep(async (req) => {
  const { resume, periode } = await svc.analyser({}, req.user);
  return { data: { periode, aVoir: resume.aVoir, haute: resume.haute, moyenne: resume.moyenne } };
}));
router.post('/vu', rep(async (req) => ({ data: await svc.marquerVu(req.body || {}, req.user._id || req.user.id) })));

module.exports = router;
