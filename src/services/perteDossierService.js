const mongoose = require('mongoose');
const Depense = require('../models/Depense');
const Reparation = require('../models/Reparation');
const { AppError } = require('../utils/appError');
const { isStatutCloture } = require('../utils/statutReparation');
const { assertMoisOuvert } = require('./atelierService');
const { logAction } = require('./historyService');
const money = require('../utils/money');

// ============================================================
// ✅ RÉPARATION ABANDONNÉE — perte sur les dépenses directes d'un dossier
// Tant que l'appareil n'est pas livré, ses dépenses directes attendent (dépenses engagées).
// Si le client ne revient jamais, le responsable constate la perte : ces dépenses comptent
// alors dans le bénéfice net ET net clôturé du mois du constat (plus jamais avec le dossier).
// ============================================================

const chargerDossier = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Dossier invalide');
  const rep = await Reparation.findOne({ _id: id, isDeleted: { $ne: true } }).select('numero boutique status').populate('status', 'label').lean();
  if (!rep) throw new AppError('Dossier de réparation introuvable', 404);
  return rep;
};

const filtreDossier = (rep) => ({ reparation: rep._id, isDeleted: false, statut: { $ne: 'annulee' } });

/** Constate la perte des dépenses directes (encore engagées) d'un dossier non livré. */
const constater = async (id, { motif } = {}, req) => {
  const rep = await chargerDossier(id);
  const m = String(motif || '').trim();
  if (!m) throw new AppError('Indiquez le motif (ex. client injoignable depuis 3 mois)');
  if (isStatutCloture(rep.status?.label)) {
    throw new AppError('Dossier livré (« Sortie réparée ») : ses dépenses comptent déjà dans le bénéfice', 409, 'DOSSIER_LIVRE');
  }
  const deps = await Depense.find({ ...filtreDossier(rep), 'perte.date': null }).select('montant').lean();
  if (!deps.length) throw new AppError('Aucune dépense engagée sur ce dossier', 409);
  const date = new Date();
  await assertMoisOuvert(rep.boutique, date);
  await Depense.updateMany(
    { _id: { $in: deps.map((d) => d._id) } },
    { $set: { 'perte.date': date, 'perte.par': req.user._id, 'perte.motif': m } },
  );
  const total = money.sum(deps.map((d) => d.montant));
  await logAction({
    entityType: 'Reparation', entityId: rep._id, action: 'UPDATE', userId: req.user._id, req,
    changes: { perteDepenses: { old: null, new: { date, total, nb: deps.length, motif: m } } },
  });
  return { nb: deps.length, total, date, numero: rep.numero };
};

/** Annule le constat de perte (erreur, client finalement revenu) : les dépenses suivent à nouveau le dossier. */
const annuler = async (id, { motif } = {}, req) => {
  const rep = await chargerDossier(id);
  const m = String(motif || '').trim();
  if (!m) throw new AppError("Indiquez le motif de l'annulation");
  const deps = await Depense.find({ ...filtreDossier(rep), 'perte.date': { $ne: null } }).select('montant perte').lean();
  if (!deps.length) throw new AppError('Aucune perte constatée sur ce dossier', 409);
  // Le mois du constat doit être encore ouvert (il change de bénéfice)
  for (const d of new Set(deps.map((x) => new Date(x.perte.date).toISOString().slice(0, 7)))) {
    await assertMoisOuvert(rep.boutique, new Date(`${d}-15T12:00:00Z`));
  }
  await Depense.updateMany({ _id: { $in: deps.map((d) => d._id) } }, { $set: { 'perte.date': null, 'perte.par': null, 'perte.motif': '' } });
  const total = money.sum(deps.map((d) => d.montant));
  await logAction({
    entityType: 'Reparation', entityId: rep._id, action: 'UPDATE', userId: req.user._id, req,
    changes: { perteDepenses: { old: { total, nb: deps.length }, new: null, motif: m } },
  });
  return { nb: deps.length, total, numero: rep.numero };
};

module.exports = { constater, annuler };
