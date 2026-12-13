const mongoose = require('mongoose');
const Organisation = require('../models/Organisation');
const Famille = require('../models/Famille');
const { getTenant } = require('../config/tenantContext');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ RÉPARTITION DES DÉPENSES GÉNÉRALES (par société) — statistiques Bénéfice
//   ca   : au prorata du CA réalisé de chaque famille (défaut)
//   egal : parts égales entre les familles qui ont de l'activité sur la période
//   fixe : pourcentage fixé par famille (total 100 %)
// Les dépenses rattachées à une famille ou à un dossier ne sont jamais réparties.
// ============================================================
const MODES = ['ca', 'egal', 'fixe'];
const orgId = () => {
  const o = getTenant()?.organisation;
  return o ? new mongoose.Types.ObjectId(String(o)) : null;
};

const lire = async () => {
  const id = orgId();
  const org = id ? await Organisation.findById(id).select('repartitionDepenses').lean() : null;
  const r = org?.repartitionDepenses || {};
  return {
    mode: MODES.includes(r.mode) ? r.mode : 'ca',
    parts: (r.parts || []).filter((x) => x.famille && x.pct > 0).map((x) => ({ famille: String(x.famille), pct: x.pct })),
  };
};

const enregistrer = async (body = {}) => {
  const id = orgId();
  if (!id) throw new AppError('Société inconnue', 400);
  const mode = String(body.mode || 'ca');
  if (!MODES.includes(mode)) throw new AppError('Mode de répartition invalide (ca, egal ou fixe)');
  let parts = [];
  if (mode === 'fixe') {
    parts = (Array.isArray(body.parts) ? body.parts : [])
      .map((x) => ({ famille: String(x.famille || ''), pct: Math.round(Number(x.pct) * 100) / 100 }))
      .filter((x) => x.pct > 0);
    if (!parts.length) throw new AppError('Indiquez le pourcentage d\'au moins une famille');
    if (parts.some((x) => !mongoose.isValidObjectId(x.famille) || !(x.pct > 0 && x.pct <= 100))) throw new AppError('Pourcentages invalides');
    if (new Set(parts.map((x) => x.famille)).size !== parts.length) throw new AppError('Une famille est citée deux fois');
    const total = Math.round(parts.reduce((s, x) => s + x.pct, 0) * 100) / 100;
    if (total !== 100) throw new AppError(`Les pourcentages doivent totaliser 100 % (actuellement ${total} %)`);
    const n = await Famille.countDocuments({ _id: { $in: parts.map((x) => x.famille) } });
    if (n !== parts.length) throw new AppError('Famille introuvable dans la société');
  }
  await Organisation.updateOne({ _id: id }, { $set: { repartitionDepenses: { mode, parts } } });
  return lire();
};

module.exports = { lire, enregistrer, MODES };
