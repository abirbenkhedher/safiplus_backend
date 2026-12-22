const express = require('express');
const router = express.Router();
const achats = require('../services/achatService');
const { requireAuth } = require('../middleware/auth');
const { requireAnyPermission, requirePermission } = require('../middleware/permissions');
// ✅ V1.9 §19 : annuler une opération validée = droit « operations_annuler » (comme côté client)
const peutAnnuler = requirePermission('operations_annuler');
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

// ✅ Retours & avoirs fournisseur (onglet), pastilles des onglets
router.get('/avoirs', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await achats.listeAvoirs(req.query) });
}));
router.get('/compteurs', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await achats.compteurs() });
}));

// ✅ §3.2 Format d'import mémorisé par fournisseur (rôles des colonnes)
router.put('/fournisseurs/:id/format-import', requireAuth, canUse, h(async (req, res) => {
  const Fournisseur = require('../models/Fournisseur');
  const ROLES = ['ignorer', 'reference', 'designation', 'quantite', 'prix', 'montant', 'tva', 'remise'];
  const roles = (Array.isArray(req.body?.roles) ? req.body.roles : []).slice(0, 30).map((r) => (ROLES.includes(r) ? r : 'ignorer'));
  const f = await Fournisseur.findByIdAndUpdate(req.params.id, { $set: { formatImport: { roles, entete: !!req.body?.entete, base: ['HT', 'TTC'].includes(req.body?.base) ? req.body.base : null } } }, { new: true });
  if (!f) return res.status(404).json({ success: false, message: 'Fournisseur introuvable' });
  res.json({ success: true, message: 'Format mémorisé pour ce fournisseur', data: f.formatImport });
}));

// Bons de réception
// ✅ Livraisons du mois : réception directe (sans bon de commande), liste, facture regroupée par fournisseur
router.get('/receptions', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await achats.listeReceptions(req.query) });
}));
router.post('/receptions', requireAuth, canUse, idempotent, h(async (req, res) => {
  const rec = await achats.receptionDirecte(req.body || {}, req.user._id);
  await log(req, rec._id, 'CREATE', `Bon de réception ${rec.numero} (${rec.fournisseur}) : ${rec.lignes.length} ligne(s), ${rec.totalHT} DT HT`);
  res.status(201).json({ success: true, message: `${rec.numero} : bon de livraison enregistré, marchandise entrée en stock (à facturer plus tard)`, data: rec });
}));
router.post('/receptions/facturer', requireAuth, canUse, idempotent, h(async (req, res) => {
  const { depense, receptions } = await achats.facturerReceptionsListe(req.body?.receptions, req.user._id);
  await log(req, depense._id, 'CREATE', `Facture d'achat (brouillon) créée depuis ${receptions.map((r) => r.numero).join(', ')}`);
  res.status(201).json({
    success: true,
    message: `Facture d'achat créée en brouillon depuis ${receptions.length} bon(s) de livraison : vérifiez les prix, cochez « À payer plus tard » si besoin, puis validez-la`,
    data: depense,
  });
}));
router.post('/receptions/:id/avance', requireAuth, canUse, idempotent, h(async (req, res) => {
  const { reglement, reception } = await achats.avanceReception(req.params.id, req.body || {}, req.user._id);
  await log(req, reglement._id, 'PAYMENT', `Avance ${reglement.numero} de ${reglement.montant} DT sur le bon de livraison ${reception.numero}`);
  res.status(201).json({ success: true, message: `${reglement.numero} : avance de ${reglement.montant} DT enregistrée sur ${reception.numero}`, data: reglement });
}));
router.post('/receptions/:id/lignes', requireAuth, canUse, idempotent, h(async (req, res) => {
  const { reception, ajoutees } = await achats.ajouterLignesReception(req.params.id, req.body || {}, req.user._id);
  await log(req, reception._id, 'UPDATE', `Bon de livraison ${reception.numero} : ${ajoutees} article(s) ajouté(s), total ${reception.totalHT} DT HT`);
  res.json({ success: true, message: `${reception.numero} : ${ajoutees} article(s) ajouté(s) et entré(s) en stock`, data: reception });
}));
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
router.post('/reglements/:id/annuler', requireAuth, canUse, peutAnnuler, idempotent, h(async (req, res) => {
  const reg = await achats.annulerReglement(req.params.id, req.body?.motif);
  await log(req, reg._id, 'CANCEL', `Règlement fournisseur ${reg.numero} annulé : ${reg.motifAnnulation}`);
  res.json({ success: true, message: `${reg.numero} annulé`, data: reg });
}));

// ✅ Cahier V1.9 §11–17 : comptes fournisseurs, traites / chèques émis, échéances
const comptesF = require('../services/compteFournisseurService');
const titresF = require('../services/titresFournisseurService');
const envoyerExcel = async (res, wb, nom) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${nom}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
};
router.get('/fournisseurs/comptes', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await comptesF.comptes(req.query) });
}));
router.get('/fournisseurs/:id/compte', requireAuth, canUse, h(async (req, res) => {
  const data = await comptesF.detail(req.params.id, req.query);
  if (req.query.format !== 'xlsx') return res.json({ success: true, data });
  return envoyerExcel(res, comptesF.excelReleve(data, req.query), `releve-${String(data.fournisseur.reference || data.fournisseur.nom || 'fournisseur').replace(/[^\w-]+/g, '_')}`);
}));
// ✅ Cahier V1.9 §14 : anciennes dettes sans document
router.post('/fournisseurs/:id/anciens-soldes', requireAuth, canUse, idempotent, h(async (req, res) => {
  const a = await require('../services/ancienSoldeService').creer('fournisseur', req.params.id, req.body || {}, req.user);
  logAction({ entityType: 'Fournisseur', entityId: a.fournisseurRef, action: 'UPDATE', userId: req.user._id, req, comment: `Ancien solde ${a.numero} : ${a.montant} DT (${a.type}${a.sens === 'DIMINUE' ? ', diminution' : ''}) · ${a.motif}` }).catch(() => {});
  res.status(201).json({ success: true, message: `${a.numero} enregistré`, data: a });
}));
router.post('/anciens-soldes/:id/annuler', requireAuth, canUse, peutAnnuler, idempotent, h(async (req, res) => {
  const a = await require('../services/ancienSoldeService').annuler(req.params.id, req.body?.motif, req.user);
  logAction({ entityType: 'Fournisseur', entityId: a.fournisseurRef, action: 'UPDATE', userId: req.user._id, req, comment: `Ancien solde ${a.numero} annulé : ${a.motifAnnulation}` }).catch(() => {});
  res.json({ success: true, message: `${a.numero} annulé`, data: a });
}));
router.get('/echeances-fournisseurs', requireAuth, canUse, h(async (req, res) => {
  const r = await comptesF.echeances(req.query);
  if (req.query.format !== 'xlsx') return res.json({ success: true, data: r });
  return envoyerExcel(res, comptesF.excelEcheances(r), 'echeances-fournisseurs');
}));
router.get('/titres', requireAuth, canUse, h(async (req, res) => {
  res.json({ success: true, data: await titresF.lister(req.query) });
}));
const ACTIONS_TITRE = { remettre: ['remettre', 'remis au fournisseur'], debiter: ['debiter', 'débité'], rejeter: ['rejeter', 'rejeté'] };
router.post('/reglements/:id/titre/:action', requireAuth, canUse, idempotent, h(async (req, res) => {
  const a = ACTIONS_TITRE[req.params.action];
  if (!a) return res.status(400).json({ success: false, message: 'Action inconnue' });
  const reg = await titresF[a[0]](req.params.id, req.body || {}, req.user._id);
  await log(req, reg._id, 'UPDATE', `${reg.mode === 'TRAITE' ? 'Traite' : 'Chèque'} fournisseur ${reg.reference || reg.numero} ${a[1]}${reg.motifRejet ? ` : ${reg.motifRejet}` : ''}`);
  res.json({ success: true, message: `${reg.reference || reg.numero} ${a[1]}`, data: reg });
}));
router.post('/reglements/:id/remplacer', requireAuth, canUse, idempotent, h(async (req, res) => {
  const r = await titresF.remplacer(req.params.id, req.body || {}, req.user._id);
  await log(req, r.ancien._id, 'UPDATE', `Titre fournisseur ${r.ancien.reference || r.ancien.numero} remplacé par ${r.nouveau.numero}`);
  res.json({ success: true, message: `Remplacé par ${r.nouveau.numero}`, data: r });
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
