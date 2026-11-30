const express = require('express');
const router = express.Router();
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const reparationController = require('../controllers/reparationController');
const { systemContext } = require('../config/tenantContext');

// ============================================================
// ✅ SUPPRESSION MULTIPLE — ADMIN uniquement
// (avant /:id pour éviter le conflit de route)
// ============================================================
router.delete(
  '/many',
  requireAuth,
  requireAdmin,                              // ✅ AJOUT
  requirePermission('reparations'),
  reparationController.deleteMany
);

// ============================================================
// ✅ ROUTES GET / POST / PUT / PATCH
// (accessibles aux utilisateurs ayant la permission "reparations")
// ============================================================
router.get(
  '/',
  requireAuth,
  requirePermission('reparations'),
  reparationController.getAll
);

// ✅ Rappel des retards : l'utilisateur connecté le reçoit-il, et à quel rythme ? (avant /:id)
router.get(
  '/rappel-config',
  requireAuth,
  requirePermission('reparations'),
  reparationController.getRappelConfig
);

// ✅ Alerte retards (header) : liste légère, filtrée par le serveur (avant /:id)
router.get(
  '/en-retard',
  requireAuth,
  requirePermission('reparations'),
  reparationController.getEnRetard
);

router.get(
  '/:id',
  requireAuth,
  requirePermission('reparations'),
  reparationController.getOne
);

router.post(
  '/',
  requireAuth,
  requirePermission('reparations'),
  reparationController.create
);

router.put(
  '/:id',
  requireAuth,
  requirePermission('reparations'),
  reparationController.update
);

router.patch(
  '/:id/status',
  requireAuth,
  requirePermission('reparations'),
  reparationController.changeStatus
);

router.patch(
  '/:id/assign',
  requireAuth,
  requirePermission('reparations'),
  reparationController.assignReparateur
);

// ============================================================
// ✅ SUPPRESSION SIMPLE — ADMIN uniquement
// ============================================================
router.delete(
  '/:id',
  requireAuth,
  requireAdmin,                              // ✅ AJOUT
  requirePermission('reparations'),
  reparationController.delete
);

// ============================================================
// ✅ ROUTE PUBLIQUE (sans auth) — Suivi client via QR Code
// ============================================================
// ✅ Routes publiques : pas d'utilisateur → contexte "system" ; limitées à 30 requêtes / min / IP
//    /public/suivi/:token = lien secret (suivi complet) ; /public/:numero = anciens QR codes (état seulement)
const limitePublic = require('express-rate-limit').rateLimit({
  windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { success: false, message: 'Trop de requêtes, réessayez dans une minute.' },
});
router.get('/public/suivi/:token', limitePublic, systemContext, reparationController.getPublicBySuivi);
router.get('/public/:numero', limitePublic, systemContext, reparationController.getPublicByNumero);

// ============================================================
// Impression
// ============================================================
router.get(
  '/:id/pdf',
  requireAuth,
  requirePermission('reparations'),
  reparationController.generatePDF
);

router.get(
  '/:id/ticket',
  requireAuth,
  requirePermission('reparations'),
  reparationController.getTicketHTML
);

module.exports = router;