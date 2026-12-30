const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { requireModule } = require('../middleware/modules');
const { idempotent } = require('../middleware/idempotency');
const { jourBounds, AppError } = require('../utils/appError');
const svc = require('../services/copieInterneService');

// ============================================================
// ✅ /api/registre-factures : copies internes de factures (écran seulement)
//   - Consulter la liste / une copie : droit « copies_internes » (l'administrateur l'a toujours).
//     Un employé ne reçoit JAMAIS le lien vers les vraies ventes.
//   - Choisir les ventes à copier, créer, supprimer : administrateur seulement.
//   - Aucune route d'impression, de PDF, d'export ni d'envoi.
// ============================================================
const router = express.Router();
router.use(requireAuth, requireModule('commercial'));
const voir = requirePermission('copies_internes');
const estAdmin = (req) => ['ADMIN', 'SUPER_ADMIN'].includes(req.user?.role);
const rep = (fn, code = 200) => async (req, res, next) => {
  try { res.status(code).json({ success: true, ...(await fn(req)) }); } catch (e) { next(e); }
};
const periode = (q) => {
  const from = q.from ? jourBounds(q.from)[0] : undefined;
  const to = q.to ? jourBounds(q.to)[1] : undefined;
  if ((from && isNaN(from)) || (to && isNaN(to))) throw new AppError('Période invalide');
  return { from, to };
};

router.get('/a-copier', requireAdmin, rep(async (req) => ({
  data: await svc.aCopier({ ...periode(req.query), type: req.query.type || null, client: req.query.client || null, clients: req.query.clients || null, etat: req.query.etat || null, q: req.query.q || '' }),
})));
router.get('/', voir, rep(async (req) => ({
  data: await svc.lister({ ...periode(req.query), client: req.query.client || null, q: req.query.q || '' }, { admin: estAdmin(req) }),
})));
router.get('/:id', voir, rep(async (req) => ({ data: await svc.lire(req.params.id, { admin: estAdmin(req) }) })));
router.post('/', requireAdmin, idempotent, rep(async (req) => {
  const crees = await svc.creer(req.body || {}, req.user._id);
  return { message: `${crees.length} copie(s) créée(s) : ${crees.map((c) => c.numero).join(', ')}`, data: crees };
}, 201));
// Copie saisie à la main, sans vente derrière
router.post('/manuelle', requireAdmin, idempotent, rep(async (req) => {
  const c = await svc.creerManuelle(req.body || {}, req.user._id);
  return { message: `Copie ${c.numero} créée`, data: c };
}, 201));
router.patch('/:id', requireAdmin, rep(async (req) => {
  const c = await svc.modifier(req.params.id, req.body || {});
  return { message: `Copie ${c.numero} modifiée`, data: c };
}));
router.delete('/:id', requireAdmin, rep(async (req) => {
  const c = await svc.supprimer(req.params.id);
  return { message: c.manuelle ? `Copie ${c.numero} supprimée` : `Copie ${c.numero} supprimée : la vente peut de nouveau être copiée` };
}));

module.exports = router;
