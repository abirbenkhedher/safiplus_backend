const express = require('express');
const router = express.Router();
const multer = require('multer');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const clientController = require('../controllers/clientController');
const { restoreTenant } = require('../config/tenantContext');

// ============================================================
// ✅ MULTER : upload en mémoire pour l'import Excel
// ============================================================
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max
  fileFilter: (req, file, cb) => {
    const ok = /\.(xlsx|xls|csv)$/i.test(file.originalname);
    if (ok) cb(null, true);
    else cb(new Error('Format non supporté. Utilisez .xlsx, .xls ou .csv'));
  },
});

// ============================================================
// ✅ IMPORT EXCEL — Aperçu (SANS création)
// ============================================================
router.post(
  '/import/preview',
  requireAuth,
  requireAdmin,
  requirePermission('clients'),
  upload.single('file'),
  restoreTenant, // ✅ multer casse le contexte asynchrone
  clientController.previewImportClients
);

// ============================================================
// ✅ IMPORT EXCEL — Confirmation (AVEC création)
// ============================================================
router.post(
  '/import/confirm',
  requireAuth,
  requireAdmin,
  requirePermission('clients'),
  upload.single('file'),
  restoreTenant, // ✅ multer casse le contexte asynchrone
  clientController.confirmImportClients
);

// ============================================================
// ✅ SUPPRESSION MULTIPLE — ADMIN uniquement
// (avant /:id pour éviter le conflit de route)
// ============================================================
router.delete(
  '/many',
  requireAuth,
  requireAdmin,
  requirePermission('clients'),
  clientController.deleteMany
);

// ============================================================
// ✅ CLIENTS PASSAGERS — numéro 00000000
// (avant /:id pour éviter le conflit de route)
// ============================================================
router.get(
  '/passengers',
  requireAuth,
  requirePermission('clients'),
  clientController.getPassengers
);

// ============================================================
// ✅ RECHERCHE par téléphone / code fidélité
// (avant /:id pour éviter le conflit de route)
// ============================================================
router.get(
  '/search/phone',
  requireAuth,
  requirePermission('clients'),
  clientController.findByPhone
);

// ============================================================
// ✅ ROUTES CRUD
// ============================================================
router.get(
  '/',
  requireAuth,
  requirePermission('clients'),
  clientController.getAll
);

// ✅ Cahier V1.9 §14 : anciennes créances sans document (solde d'ouverture, crédit sans facture, régularisation)
const { logAction: logAS } = require('../services/historyService');
router.post('/:id/anciens-soldes', requireAuth, requirePermission('reglements'), async (req, res, next) => {
  try {
    const a = await require('../services/ancienSoldeService').creer('client', req.params.id, req.body || {}, req.user);
    logAS({ entityType: 'Client', entityId: a.client, action: 'UPDATE', userId: req.user._id, req, comment: `Ancien solde ${a.numero} : ${a.montant} DT (${a.type}${a.sens === 'DIMINUE' ? ', diminution' : ''}) · ${a.motif}` }).catch(() => {});
    res.status(201).json({ success: true, message: `${a.numero} enregistré`, data: a });
  } catch (e) { next(e); }
});
router.post('/:id/anciens-soldes/:sid/annuler', requireAuth, requirePermission('reglements'), requirePermission('operations_annuler'), async (req, res, next) => {
  try {
    const a = await require('../services/ancienSoldeService').annuler(req.params.sid, req.body?.motif, req.user);
    logAS({ entityType: 'Client', entityId: a.client, action: 'UPDATE', userId: req.user._id, req, comment: `Ancien solde ${a.numero} annulé : ${a.motifAnnulation}` }).catch(() => {});
    res.json({ success: true, message: `${a.numero} annulé`, data: a });
  } catch (e) { next(e); }
});

// ✅ Cahier V1.9 §5 : compte détaillé (crédit libre, titres, créance totale, documents)
router.get('/:id/compte', requireAuth, requirePermission('clients'), async (req, res, next) => {
  try {
    const svc = require('../services/compteClientService');
    const data = await svc.detail(req.params.id, req.query);
    if (req.query.format !== 'xlsx') return res.json({ success: true, data });
    // §9 : relevé Excel (les seules opérations de ce client)
    const client = await require('../models/Client').findById(req.params.id).select('code nom').lean();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="releve-${String(client?.code || client?.nom || 'client').replace(/[^\w-]+/g, '_')}.xlsx"`);
    await svc.excelReleve(data, client, req.query).xlsx.write(res);
    res.end();
  } catch (e) { next(e); }
});

router.get(
  '/:id',
  requireAuth,
  requirePermission('clients'),
  clientController.getOne
);

router.post(
  '/',
  requireAuth,
  requirePermission('clients'),
  clientController.create
);

router.put(
  '/:id',
  requireAuth,
  requirePermission('clients'),
  clientController.update
);

// ============================================================
// ✅ SUPPRESSION SIMPLE — ADMIN uniquement
// ============================================================
router.delete(
  '/:id',
  requireAuth,
  requireAdmin,
  requirePermission('clients'),
  clientController.delete
);

module.exports = router;