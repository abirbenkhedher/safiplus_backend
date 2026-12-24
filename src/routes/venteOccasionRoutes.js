const express = require('express');
const c = require('../controllers/venteOccasionController');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireAnyPermission } = require('../middleware/permissions');
const { requireModule } = require('../middleware/modules');
const { idempotent } = require('../middleware/idempotency');

// ✅ Vente occasion (espace atelier) : permission dédiée, ou « réparations »
//    (la vente occasion faisait partie des réparations : les équipes gardent l'accès)
const router = express.Router();
router.use(requireAuth, requireModule('atelier'), requireAnyPermission(['ventes_occasion', 'reparations']));

router.get('/referentiel', c.referentiel);
router.get('/identite', c.identite);
router.post('/etats', c.ajouterEtat);
router.get('/alertes', c.alertes);
router.post('/alertes/vu', c.marquerVu);
// ✅ Appareils d'occasion en stock : lecture seule ici (choix de l'appareil à vendre).
//    Achat, modification, frais et annulation d'achat : « Pièces & stock » (/api/stock/occasion).
router.get('/appareils', c.appareils);
router.get('/appareils/:id', c.appareil);
router.get('/', c.list);
router.post('/export', c.exporter);
router.get('/:id', c.getOne);
router.post('/', idempotent, c.create);
router.put('/:id', c.update);
router.post('/:id/encaisser', idempotent, c.encaisser);
router.post('/:id/paiements/:paiementId/annuler', idempotent, c.annulerEncaissement);
router.post('/:id/annuler', idempotent, c.annuler);
router.put('/:id/prix-achat', requireAdmin, c.prixAchat);
router.post('/:id/frais', idempotent, c.ajouterFrais);
router.delete('/:id/frais/:fraisId', c.retirerFrais);
router.delete('/:id', requireAdmin, c.supprimer);

module.exports = router;
