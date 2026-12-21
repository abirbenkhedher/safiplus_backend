const express = require('express');
const c = require('../controllers/venteController');
const { requireAuth } = require('../middleware/auth');
const { requirePermission, requireAnyPermission } = require('../middleware/permissions');
const { idempotent } = require('../middleware/idempotency');

// ============================================================
// ✅ Gestion commerciale : /api/ventes et /api/reglements
// ============================================================
const { requireModule } = require('../middleware/modules');

const ventes = express.Router();
ventes.use(requireAuth, requireModule('commercial'));
const read = requireAnyPermission(['ventes', 'ventes:read', 'reglements']);
const write = requirePermission('ventes');

// Vente comptoir : permission dédiée (caissier) ou ventes
const comptoir = requireAnyPermission(['comptoir', 'ventes']);
ventes.get('/comptoir/articles', comptoir, c.articlesComptoir);
ventes.get('/comptoir/favoris', comptoir, c.favorisComptoir);
ventes.put('/comptoir/grille', write, c.grilleComptoir);
ventes.get('/comptoir/jour', comptoir, c.comptoirJour);
ventes.post('/comptoir', comptoir, idempotent, c.venteComptoir);

ventes.get('/parametres', requireAnyPermission(['ventes', 'ventes:read', 'reglements', 'comptoir']), c.parametres);
ventes.get('/a-facturer', write, c.aFacturer);
ventes.get('/reparation/:id', requireAnyPermission(['ventes', 'ventes:read', 'reglements', 'reparations']), c.parReparation);
ventes.post('/depuis', write, c.depuis);
// ✅ Retour client rapide (comptoir) et brouillons à valider (badge)
ventes.post('/retour', requireAnyPermission(['ventes', 'comptoir']), idempotent, c.retourRapide);
ventes.post('/echange', requireAnyPermission(['ventes', 'comptoir']), idempotent, c.echange); // ✅ échange au comptoir
ventes.get('/a-valider/nombre', read, c.nombreAValider);
// ✅ §2.5 Transformation des tickets en factures (avant '/:id')
ventes.get('/facturation-tickets', write, c.ticketsAFacturer);
ventes.get('/facturation-tickets/lots', write, c.lotsFacturation);
ventes.get('/facturation-tickets/rapprochement', requireAnyPermission(['ventes', 'rapport_commercial', 'rapports']), c.rapprochementTickets);
ventes.post('/facturation-tickets/apercu', write, c.apercuFacturationTickets);
ventes.post('/facturation-tickets', write, idempotent, c.genererFacturationTickets);
ventes.get('/', read, c.list);
ventes.get('/:id', read, c.getOne);
ventes.post('/', write, c.create);
ventes.put('/:id', write, c.update);
ventes.put('/:id/commercial', write, c.changerCommercial);
ventes.delete('/:id', write, c.remove);
ventes.post('/:id/valider', write, idempotent, c.valider);
ventes.post('/:id/statut', write, c.statutDevis);
ventes.post('/:id/annuler', write, idempotent, c.annuler);
ventes.post('/:id/transformer', write, c.transformer);
ventes.post('/:id/solder', write, idempotent, c.solder);
ventes.post('/:id/avoir', write, c.avoir);
ventes.post('/:id/avoir-rapide', write, idempotent, c.avoirRapide);

const reglements = express.Router();
reglements.use(requireAuth, requireModule('commercial'));
const rRead = requireAnyPermission(['reglements', 'ventes', 'ventes:read']);
const rWrite = requirePermission('reglements');

reglements.get('/', rRead, c.listReglements);
reglements.get('/impayees', rRead, c.impayees);
reglements.get('/creances', rRead, c.creances);
reglements.get('/journal', rRead, c.journal);
reglements.get('/synthese', rRead, c.synthese);
reglements.get('/releve/:clientId', rRead, c.releve);
reglements.get('/solde/:clientId', requireAnyPermission(['reglements', 'ventes', 'ventes:read', 'comptoir']), c.solde);
reglements.post('/', rWrite, idempotent, c.createReglement);
reglements.post('/:id/affecter', rWrite, idempotent, c.affecterReglement);
reglements.post('/:id/cheque', rWrite, idempotent, c.etatCheque);
// ✅ Cahier V1.9 §6 : portefeuille des titres et remplacement d'un titre
const titresClient = require('../services/titresClientService');
reglements.get('/titres', rRead, async (req, res, next) => {
  try { res.json({ success: true, data: await titresClient.lister(req.query) }); } catch (e) { next(e); }
});
// ✅ Cahier V1.9 §10 : tableau des créances et échéances clients (?format=xlsx : Excel)
reglements.get('/echeances-clients', rRead, async (req, res, next) => {
  try {
    const svc = require('../services/echeancesClientsService');
    const r = await svc.lister(req.query);
    if (req.query.format !== 'xlsx') return res.json({ success: true, data: r });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="echeances-clients.xlsx"');
    await svc.excel(r).xlsx.write(res);
    res.end();
  } catch (e) { next(e); }
});
reglements.post('/:id/remplacer', rWrite, idempotent, async (req, res, next) => {
  try {
    const r = await titresClient.remplacer(req.params.id, req.body || {}, req.user._id);
    await require('../services/historyService').logAction({ entityType: 'Reglement', entityId: r.ancien._id, action: 'UPDATE', userId: req.user._id, req, comment: `Titre ${r.ancien.numero} remplacé par ${r.nouveau.numero}` }).catch(() => {});
    res.json({ success: true, message: `Titre remplacé par le règlement ${r.nouveau.numero}`, data: r });
  } catch (e) { next(e); }
});
reglements.post('/:id/annuler', requirePermission('operations_annuler'), idempotent, c.annulerReglement);

module.exports = { ventes, reglements };
