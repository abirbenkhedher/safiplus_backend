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

// ✅ Articles défectueux (hors stock vendable) : garantie fournisseur, remise en vente, pertes
const defectueux = require('../services/defectueuxService');
const rep = (fn, code = 200) => async (req, res, next) => {
  try { res.status(code).json({ success: true, data: await fn(req) }); } catch (e) { next(e); }
};
router.get('/defectueux', requireAuth, canRead, rep((req) => defectueux.lister(req.query)));
router.get('/defectueux/resume', requireAuth, canRead, rep((req) => defectueux.resume(req.query)));
router.post('/defectueux', requireAuth, canWrite, idempotent, rep((req) => defectueux.declarer(req.body || {}, req.user._id), 201));
router.post('/defectueux/:id/envoyer', requireAuth, canWrite, idempotent, rep((req) => defectueux.envoyer(req.params.id, req.body || {}, req.user._id)));
router.post('/defectueux/:id/remplacer', requireAuth, canWrite, idempotent, rep((req) => defectueux.remplacer(req.params.id, req.body || {}, req.user._id)));
router.post('/defectueux/:id/remettre', requireAuth, canWrite, idempotent, rep((req) => defectueux.remettreEnVente(req.params.id, req.body || {}, req.user._id)));
router.post('/defectueux/:id/rembourser', requireAuth, canWrite, idempotent, rep((req) => defectueux.rembourser(req.params.id, req.body || {}, req.user._id)));
router.post('/defectueux/:id/perte', requireAuth, canWrite, idempotent, rep((req) => defectueux.passerEnPerte(req.params.id, req.body || {}, req.user._id)));

// ✅ Stock des autres boutiques (consultation seule : quantité et prix de vente, jamais de coût)
const voirBoutiques = require('../middleware/permissions').requireAnyPermission(['voir_stock_boutiques']);
const stockBoutiques = require('../services/stockBoutiquesService');
// ✅ §3.1 Coûts d'achat retirés des réponses du stock pour les personnes sans le droit
//    (les appareils d'occasion et les défectueux, déclarés plus haut, gardent leurs propres règles)
const { voitCouts, masquerCouts } = require('../utils/droitsCouts');
router.use(masquerCouts);
const droitCouts = (req, res, next) => (voitCouts(req.user) ? next() : res.status(403).json({ success: false, code: 'COUTS_INTERDITS', message: "Vous n'avez pas le droit de voir les coûts d'achat" }));

// ✅ « Ajouter ici » : fiche de même référence d'une autre boutique (droit de créer des produits)
router.get('/boutiques/modele', requireAuth, canWrite, async (req, res, next) => {
  try { res.json({ success: true, data: await stockBoutiques.modele(req.query.reference, req.user) }); } catch (e) { next(e); }
});
router.get('/boutiques/disponibilite', requireAuth, voirBoutiques, async (req, res, next) => {
  try { res.json({ success: true, data: await stockBoutiques.rechercher(req.query.search) }); } catch (e) { next(e); }
});
router.get('/:id/autres-boutiques', requireAuth, voirBoutiques, async (req, res, next) => {
  try { res.json({ success: true, data: await stockBoutiques.parArticle(req.params.id) }); } catch (e) { next(e); }
});
router.get('/', requireAuth, canRead, stockController.getAll);
router.get('/stats', requireAuth, canRead, stockController.getStats);
// ✅ 2026-12-28 : changer l'usage de plusieurs articles (sélection de la liste)
router.post('/usage-masse', requireAuth, canWrite, async (req, res, next) => { try { await stockController.changerUsageMasse(req, res); } catch (e) { next(e); } });
router.get('/alertes', requireAuth, canRead, stockController.getAlertes); // ✅ bouton « Alertes de stock » (léger)
router.get('/referentiels', requireAuth, canRead, stockController.getReferentiels); // ✅ NOUVEAU
router.get('/reference/apercu', requireAuth, canRead, stockController.apercuReference); // ✅ §2.2 prochaine référence
router.get('/tva/categorie', requireAuth, canRead, stockController.tvaCategorie); // ✅ §2.8 taux de la catégorie
router.post('/code-barres/generer', requireAuth, canWrite, stockController.genererCodeBarre); // ✅ §2.2 EAN-13 interne
router.post('/code-barres/completer', requireAuth, canWrite, stockController.completerCodesBarres); // ✅ avant étiquettes
router.post('/', requireAuth, canWrite, stockController.create);
router.put('/:id', requireAuth, canWrite, pasOccasion, stockController.update);
router.patch('/:id/quantite', requireAuth, canWrite, pasOccasion, stockController.setQuantite); // ✅ NOUVEAU
router.post('/:id/increment', requireAuth, canWrite, pasOccasion, stockController.increment);
router.post('/:id/entree', requireAuth, canWrite, pasOccasion, stockController.entreeStock); // ✅ bouton « + » = entrée en stock
router.post('/consommer', requireAuth, requireAnyPermission(['stock', 'reparations']), stockController.consommerPourReparation);
// ✅ Boutiques où l'article est vendu (même référence) : créer / réactiver / désactiver
const boutiquesArticle = require('../services/boutiquesArticleService');
router.get('/:id/boutiques', requireAuth, canRead, async (req, res, next) => {
  try { res.json({ success: true, data: await boutiquesArticle.etat(req.params.id) }); } catch (e) { next(e); }
});
router.put('/:id/boutiques', requireAuth, canWrite, async (req, res, next) => {
  try {
    const r = await boutiquesArticle.appliquer(req.params.id, req.body?.boutiques, req.user._id, req.body?.quantites || {}, { recopier: !!req.body?.recopier });
    res.json({ success: true, message: r.message, data: r });
  } catch (e) { next(e); }
});
router.get('/:id/mouvements', requireAuth, canRead, stockController.getMouvements);
// ✅ Cahier V1.9 §2–3 : fiche article (stock par boutique, en-tête) et onglets de l'historique
const ficheArticle = require('../services/ficheArticleService');
router.get('/:id/fiche', requireAuth, canRead, async (req, res, next) => {
  try { res.json({ success: true, data: await ficheArticle.fiche(req.params.id, req.query, { voitCouts: voitCouts(req.user) }) }); } catch (e) { next(e); }
});
router.get('/:id/historique/:onglet', requireAuth, canRead, async (req, res, next) => {
  try { res.json({ success: true, data: await ficheArticle.historique(req.params.id, req.params.onglet, req.query, { voitCouts: voitCouts(req.user) }) }); } catch (e) { next(e); }
});
// ✅ Module atelier : coût, transferts, inventaire
router.get('/:id/cout', requireAuth, canRead, droitCouts, stockController.getCout);
router.post('/transfert', requireAuth, canWrite, idempotent, stockController.transfert);
// ✅ Articles de la boutique « De » d'un transfert (accès aux deux boutiques requis)
router.get('/transfert/articles', requireAuth, canWrite, stockController.articlesPourTransfert);
router.post('/inventaire', requireAuth, canWrite, idempotent, stockController.inventaire);
// ✅ Historique des inventaires et des transferts (onglet Transferts / inventaire)
const historiqueStock = require('../services/historiqueStockService');
router.get('/historique/inventaires', requireAuth, canRead, async (req, res, next) => {
  try { res.json({ success: true, data: await historiqueStock.inventaires(req.query) }); } catch (e) { next(e); }
});
router.get('/historique/transferts', requireAuth, canRead, async (req, res, next) => {
  try { res.json({ success: true, data: await historiqueStock.transferts(req.query) }); } catch (e) { next(e); }
});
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