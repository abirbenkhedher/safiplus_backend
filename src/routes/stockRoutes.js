const express = require('express');
const router = express.Router();
const stockController = require('../controllers/stockController');
const { requireAuth } = require('../middleware/auth');
const { requirePermission, requireAnyPermission } = require('../middleware/permissions');
const { idempotent } = require('../middleware/idempotency');

// Lecture : module stock, ou besoin du stock pour une reparation / le dashboard
const canRead = requireAnyPermission(['stock', 'stock:read', 'reparations', 'dashboard']);
const canWrite = requirePermission('stock');
// ✅ Appareils d'occasion : achat, frais, annulation par /stock/occasion (coût exact) ;
//    pas de modification manuelle (quantité, coût) par les routes génériques
const pasOccasion = async (req, res, next) => {
  try {
    const st = await require('../models/Stock').findById(req.params.id).select('usage').lean();
    if (st?.usage === 'occasion') {
      return res.status(409).json({ success: false, code: 'APPAREIL_OCCASION', message: "Appareil d'occasion : ouvrez sa fiche (frais, modification, annulation de l'achat) ; il sort du stock par une vente occasion" });
    }
    return next();
  } catch (e) { return next(e); }
};

// ✅ Appareils d'occasion (module atelier) : achetés ici, vendus par « Vente occasion »
const occ = require('../controllers/venteOccasionController');
const { requireModule } = require('../middleware/modules');
const atelier = requireModule('atelier');
router.get('/occasion/referentiel', requireAuth, atelier, canWrite, occ.referentiel);
router.get('/occasion', requireAuth, atelier, canRead, occ.appareils);
router.post('/occasion', requireAuth, atelier, canWrite, idempotent, occ.acheterAppareil);
router.get('/occasion/:id', requireAuth, atelier, canRead, occ.appareil);
router.put('/occasion/:id', requireAuth, atelier, canWrite, occ.modifierAppareil);
router.post('/occasion/:id/frais', requireAuth, atelier, canWrite, idempotent, occ.ajouterFraisAppareil);
router.delete('/occasion/:id/frais/:fraisId', requireAuth, atelier, canWrite, occ.retirerFraisAppareil);
router.post('/occasion/:id/annuler', requireAuth, atelier, canWrite, idempotent, occ.annulerAchatAppareil);

// ✅ Stock des autres boutiques (consultation seule : quantité et prix de vente, jamais de coût)
const voirBoutiques = require('../middleware/permissions').requireAnyPermission(['voir_stock_boutiques']);
const stockBoutiques = require('../services/stockBoutiquesService');
router.get('/boutiques/disponibilite', requireAuth, voirBoutiques, async (req, res, next) => {
  try { res.json({ success: true, data: await stockBoutiques.rechercher(req.query.search) }); } catch (e) { next(e); }
});
router.get('/:id/autres-boutiques', requireAuth, voirBoutiques, async (req, res, next) => {
  try { res.json({ success: true, data: await stockBoutiques.parArticle(req.params.id) }); } catch (e) { next(e); }
});
router.get('/', requireAuth, canRead, stockController.getAll);
router.get('/stats', requireAuth, canRead, stockController.getStats);
router.get('/referentiels', requireAuth, canRead, stockController.getReferentiels); // ✅ NOUVEAU
router.get('/reference/apercu', requireAuth, canRead, stockController.apercuReference); // ✅ §2.2 prochaine référence
router.post('/code-barres/generer', requireAuth, canWrite, stockController.genererCodeBarre); // ✅ §2.2 EAN-13 interne
router.post('/code-barres/completer', requireAuth, canWrite, stockController.completerCodesBarres); // ✅ avant étiquettes
router.post('/', requireAuth, canWrite, stockController.create);
router.put('/:id', requireAuth, canWrite, pasOccasion, stockController.update);
router.patch('/:id/quantite', requireAuth, canWrite, pasOccasion, stockController.setQuantite); // ✅ NOUVEAU
router.post('/:id/increment', requireAuth, canWrite, pasOccasion, stockController.increment);
router.post('/:id/entree', requireAuth, canWrite, pasOccasion, stockController.entreeStock); // ✅ bouton « + » = entrée en stock
router.post('/consommer', requireAuth, requireAnyPermission(['stock', 'reparations']), stockController.consommerPourReparation);
router.get('/:id/mouvements', requireAuth, canRead, stockController.getMouvements);
// ✅ Module atelier : coût, transferts, inventaire
router.get('/:id/cout', requireAuth, canRead, stockController.getCout);
router.post('/transfert', requireAuth, canWrite, idempotent, stockController.transfert);
router.post('/inventaire', requireAuth, canWrite, idempotent, stockController.inventaire);
router.delete('/:id', requireAuth, canWrite, pasOccasion, stockController.delete);
// ✅ NOUVELLES ROUTES
router.patch(
  '/pieces/:reparationId/:pieceId/annuler',
  requireAuth,
  requireAnyPermission(['stock', 'reparations']), // même règle que /consommer
  stockController.annulerConsommation
);

router.get(
  '/pieces/:reparationId',
  requireAuth,
  requireAnyPermission(['stock', 'stock:read', 'reparations']),
  stockController.getPiecesReparation
);

module.exports = router;