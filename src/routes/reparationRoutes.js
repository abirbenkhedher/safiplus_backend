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

// ✅ Diagnostic et prix proposés à la réception (historique des cas semblables, sans IA externe)
//    ?objet=&marque=&modele=&pannes=Écran cassé|Batterie&exclure=<id du dossier modifié>
router.get(
  '/diagnostic-propose',
  requireAuth,
  requirePermission('reparations'),
  async (req, res) => {
    try {
      const { proposer } = require('../services/diagnosticProposeService');
      const { objet, marque, modele, pannes, exclure } = req.query;
      const data = await proposer({ objet, marque, modele, pannes, exclure });
      res.json({ success: true, data });
    } catch (error) {
      require('../config/logger').error('Erreur diagnostic proposé:', error);
      res.status(500).json({ success: false, message: 'Erreur lors du calcul du diagnostic proposé' });
    }
  }
);

router.get(
  '/:id',
  requireAuth,
  requirePermission('reparations'),
  reparationController.getOne
);

// ✅ 2026-12-28 : pièces commandées au fournisseur pour ce dossier (commandée / arrivée)
router.get('/:id/pieces-commandees', requireAuth, requirePermission('reparations'), async (req, res, next) => {
  try {
    res.json({ success: true, data: await require('../services/piecesCommandeesService').pourReparation(req.params.id) });
  } catch (e) { next(e); }
});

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
// ✅ Le client accepte / refuse un imprévu depuis son lien secret (jamais depuis l'ancien QR par numéro)
router.post('/public/suivi/:token/imprevus/:imprevuId', limitePublic, systemContext, reparationController.repondreImprevu);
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