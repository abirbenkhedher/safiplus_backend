const express = require('express');
const router = express.Router();
const achats = require('../services/achatService');
const { requireAuth } = require('../middleware/auth');
const { requireAnyPermission } = require('../middleware/permissions');
const { idempotent } = require('../middleware/idempotency');
const { logAction } = require('../services/historyService');

// ============================================================
// ✅ ACHATS (/api/achats) : réceptions, dette & règlements fournisseur, retours / avoirs
// ============================================================
const canUse = requireAnyPermission(['achats', 'depenses']);
const h = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
const log = (req, entityId, action, comment) => logAction({ entityType: 'Depense', entityId, action, userId: req.user._id, req, comment }).catch(() => {});

// ✅ §2.3 lot 3 : proposition d'achat (?periode&couvrir&surstock&dormant) → bons de commande par fournisseur
router.get('/propositions', requireAuth, canUse, h(async (req, res) => {
  const { propositions } = require('../services/propositionAchatService');
  res.json({ success: true, data: await propositions(req.query) });
}));
router.post('/propositions/commandes', requireAuth, canUse, idempotent, h(async (req, res) => {
  const { creerCommandes } = require('../services/propositionAchatService');
  const crees = await creerCommandes(req.body || {}, req.user._id);
  for (const c of crees) await log(req, c._id, 'CREATE', `Bon de commande fournisseur (brouillon) depuis la proposition d'achat : ${c.lignes.length} ligne(s)`);
  res.status(201).json({ success: true, message: `${crees.length} bon(s) de commande créé(s) en brouillon`, data: crees });
}));

// Bons de réception
router.post('/receptions/:id/annuler', requireAuth, canUse, idempotent, h(async (req, res) => {
  const rec = await achats.annulerReception(req.params.id, req.body?.motif, req.user._id);
  await log(req, rec._id, 'CANCEL', `Bon de réception ${rec.numero} annulé : ${rec.motifAnnulation}`);
  res.json({ success: true, message: `${rec.numero} annulé : marchandise sortie du stock`, data: rec });
}));

// Dette fournisseur
router.get('/dettes', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await achats.dettes() });
}));
router.get('/dettes/:fournisseur', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await achats.detailFournisseur(req.params.fournisseur) });
}));

// Règlements fournisseur
router.post('/reglements', requireAuth, canUse, idempotent, h(async (req, res) => {
  const reg = await achats.creerReglement(req.body || {}, req.user._id);
  await log(req, reg._id, 'CREATE', `Règlement fournisseur ${reg.numero} (${reg.sens}) : ${reg.montant} DT`);
  res.status(201).json({ success: true, message: `${reg.numero} enregistré`, data: reg });
}));
router.post('/reglements/:id/annuler', requireAuth, canUse, idempotent, h(async (req, res) => {
  const reg = await achats.annulerReglement(req.params.id, req.body?.motif);
  await log(req, reg._id, 'CANCEL', `Règlement fournisseur ${reg.numero} annulé : ${reg.motifAnnulation}`);
  res.json({ success: true, message: `${reg.numero} annulé`, data: reg });
}));

// Factures d'achat : suivi, retour / avoir fournisseur
router.get('/factures/:id/suivi', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await achats.suiviFacture(req.params.id) });
}));
router.post('/factures/:id/retour', requireAuth, canUse, idempotent, h(async (req, res) => {
  const av = await achats.retourOuAvoir(req.params.id, req.body || {}, req.user._id);
  await log(req, av.facture, 'UPDATE', `${av.nature === 'retour' ? 'Retour' : 'Avoir'} fournisseur ${av.numero} : ${av.montant} DT — ${av.motif}`);
  res.status(201).json({
    success: true,
    message: `${av.numero} : ${av.montant} DT déduits de ce que vous devez${av.nature === 'retour' ? ' (articles sortis du stock)' : ''}`,
    data: av,
  });
}));

module.exports = router;
