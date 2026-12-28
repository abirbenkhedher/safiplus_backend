const svc = require('../services/venteOccasionService');
const { logAction } = require('../services/historyService');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ VENTE OCCASION : /api/ventes-occasion
// ============================================================
const log = (req, doc, action, comment) =>
  logAction({ entityType: 'VenteOccasion', entityId: doc._id, action, userId: req.user._id, req, comment });

// Deux personnes modifient la même vente en même temps : la seconde doit recharger
const sansConflit = async (fn) => {
  try {
    return await fn();
  } catch (e) {
    if (e?.name === 'VersionError') {
      throw new AppError('Cette vente vient d\'être modifiée par quelqu\'un d\'autre : rechargez puis recommencez.', 409, 'CONFLIT');
    }
    throw e;
  }
};

exports.referentiel = async (req, res) => {
  res.json({ success: true, data: await svc.referentiel() });
};

// POST /etats { categorie, nom } → état ajouté, puis le référentiel à jour
exports.ajouterEtat = async (req, res) => {
  const nom = await svc.ajouterEtat(req.body);
  res.status(201).json({ success: true, message: `État « ${nom} » ajouté`, nom, data: await svc.referentiel() });
};

// GET /identite : en-tête du bon imprimé (nom, adresse, les deux téléphones) de la boutique active
exports.identite = async (req, res) => {
  const { identiteBoutique } = require('../services/identiteBoutique');
  const { requireBoutiqueId } = require('../services/atelierService');
  res.json({ success: true, data: await identiteBoutique({ boutique: requireBoutiqueId() }) });
};

exports.list = async (req, res) => {
  res.json({ success: true, data: await svc.list(req.query) });
};

// POST /export { ids, filtres } → fichier Excel (sélection, ou toute la liste filtrée)
exports.exporter = async (req, res) => {
  const excel = require('../services/excelService');
  const ventes = await svc.pourExport(req.body?.ids);
  const workbook = await excel.exportVentesOccasion(ventes, String(req.body?.filtres || '').slice(0, 500), {
    avecCout: ['ADMIN', 'SUPER_ADMIN'].includes(req.user.role), // coûts et marges : administrateur
  });
  await excel.sendWorkbook(res, workbook, `ventes_occasion_${new Date().toISOString().slice(0, 10)}.xlsx`);
};

exports.getOne = async (req, res) => {
  res.json({ success: true, data: await svc.getOne(req.params.id) });
};

exports.create = async (req, res) => {
  const v = await svc.create(req.body, req.user._id);
  await log(req, v, 'CREATE', `Vente occasion ${v.numero} — ${v.prix} DT (${v.statut === 'vendu' ? 'vendu' : 'réservé'})`);
  res.status(201).json({ success: true, message: `Vente ${v.numero} enregistrée`, data: v });
};

exports.update = async (req, res) => {
  const v = await sansConflit(() => svc.update(req.params.id, req.body, req.user._id));
  await log(req, v, 'UPDATE', `Vente occasion ${v.numero} modifiée`);
  res.json({ success: true, message: 'Vente modifiée', data: v });
};

exports.encaisser = async (req, res) => {
  const v = await sansConflit(() => svc.encaisser(req.params.id, req.body, req.user._id));
  await log(req, v, 'PAYMENT', `Vente occasion ${v.numero} : encaissement ${req.body.montant} DT — reste ${v.reste} DT`);
  res.json({ success: true, message: 'Paiement enregistré', data: v });
};

exports.annulerEncaissement = async (req, res) => {
  const { vente: v, montant } = await sansConflit(() => svc.annulerEncaissement(req.params.id, req.params.paiementId, req.body, req.user));
  await log(req, v, 'CANCEL', `Vente occasion ${v.numero} : encaissement de ${montant} DT annulé (${String(req.body.motif || '').trim()}) — reste ${v.reste} DT`);
  res.json({ success: true, message: `Encaissement de ${montant} DT annulé — reste ${v.reste} DT`, data: v });
};

exports.annuler = async (req, res) => {
  const v = await sansConflit(() => svc.annuler(req.params.id, req.body, req.user._id));
  await log(req, v, 'CANCEL', `Vente occasion ${v.numero} annulée : ${v.annulation?.motif} (remboursé ${v.annulation?.rembourse || 0} DT)`);
  const primes = v.alertePrimes || [];
  const message = primes.length
    ? `Vente annulée. ⚠️ ${primes.length} prime(s) sur bénéfice comptaient cette vente : ${primes.map((p) => `${p.collaborateur} ${p.montant} DT (${p.libelle})`).join(' ; ')}. Elles ne changent pas seules : dans Rémunérations → Historique, annulez la prime et recalculez-la si besoin.`
    : 'Vente annulée';
  res.json({ success: true, message, data: v, alertePrimes: primes });
};

exports.supprimer = async (req, res) => {
  const v = await svc.supprimer(req.params.id);
  await log(req, v, 'DELETE', `Vente occasion ${v.numero} supprimée`);
  res.json({ success: true, message: 'Vente supprimée' });
};

exports.alertes = async (req, res) => {
  res.json({ success: true, data: await svc.alertes(req.user._id) });
};

exports.marquerVu = async (req, res) => {
  res.json({ success: true, data: await svc.marquerVu(req.user._id, req.body?.items) });
};

// ============================================================
// ✅ Coût et bénéfice : prix d'achat (ventes hors stock), frais après la vente
// ============================================================
exports.prixAchat = async (req, res) => {
  const v = await sansConflit(() => svc.definirPrixAchat(req.params.id, req.body));
  await log(req, v, 'UPDATE', `Vente occasion ${v.numero} : prix d'achat ${v.cout?.prixAchat ?? 'effacé'}`);
  res.json({ success: true, message: "Prix d'achat enregistré", data: v });
};

exports.ajouterFrais = async (req, res) => {
  const v = await sansConflit(() => svc.ajouterFrais(req.params.id, req.body, req.user._id));
  const f = v.frais[v.frais.length - 1];
  await log(req, v, 'UPDATE', `Vente occasion ${v.numero} : frais « ${f?.libelle} » ${f?.montant} DT`);
  res.status(201).json({ success: true, message: 'Frais ajouté', data: v });
};

exports.retirerFrais = async (req, res) => {
  const v = await sansConflit(() => svc.retirerFrais(req.params.id, req.params.fraisId, req.user._id));
  await log(req, v, 'UPDATE', `Vente occasion ${v.numero} : frais retiré`);
  res.json({ success: true, message: 'Frais retiré', data: v });
};

// ============================================================
// ✅ Appareils d'occasion en stock (achat → stock → vente au coût exact)
// ============================================================
const occ = require('../services/occasionStockService');
const logApp = (req, a, action, comment) =>
  logAction({ entityType: 'Stock', entityId: a._id, action, userId: req.user._id, req, comment });

exports.appareils = async (req, res) => {
  res.json({ success: true, data: await occ.liste({ tous: req.query.tous === '1', du: req.query.du, au: req.query.au }) });
};

exports.appareil = async (req, res) => {
  res.json({ success: true, data: await occ.getOne(req.params.id) });
};

exports.acheterAppareil = async (req, res) => {
  const a = await occ.acheter(req.body, req.user._id);
  await logApp(req, a, 'CREATE', `Achat appareil occasion ${a.designation} — ${a.prixAchat} DT`);
  res.status(201).json({ success: true, message: `Appareil ${a.appareil} entré en stock`, data: a });
};

exports.modifierAppareil = async (req, res) => {
  const a = await occ.modifier(req.params.id, req.body);
  await logApp(req, a, 'UPDATE', `Appareil occasion ${a.designation} modifié`);
  res.json({ success: true, message: 'Appareil modifié', data: a });
};

exports.ajouterFraisAppareil = async (req, res) => {
  const a = await occ.ajouterFrais(req.params.id, req.body, req.user._id);
  const f = a.frais[a.frais.length - 1];
  await logApp(req, a, 'UPDATE', `Appareil occasion ${a.designation} : frais « ${f?.libelle} » ${f?.montant} DT (coût ${a.cout} DT)`);
  res.status(201).json({ success: true, message: 'Frais ajouté au coût de l\'appareil', data: a });
};

exports.retirerFraisAppareil = async (req, res) => {
  const a = await occ.retirerFrais(req.params.id, req.params.fraisId, req.user._id);
  await logApp(req, a, 'UPDATE', `Appareil occasion ${a.designation} : frais retiré (coût ${a.cout} DT)`);
  res.json({ success: true, message: 'Frais retiré', data: a });
};

exports.annulerAchatAppareil = async (req, res) => {
  const a = await occ.annulerAchat(req.params.id, req.body, req.user._id);
  await logApp(req, a, 'CANCEL', `Achat appareil occasion ${a.designation} annulé : ${req.body?.motif || ''}`);
  res.json({ success: true, message: 'Achat annulé', data: a });
};
