const mongoose = require('mongoose');
const ParametresAtelier = require('../models/ParametresAtelier');
const { getTenant, runWithTenant } = require('../config/tenantContext');
const Fournisseur = require('../models/Fournisseur');
const { logAction } = require('../services/historyService');
const { getParametres, requireBoutiqueId } = require('../services/atelierService');
const { AppError } = require('../utils/appError');
const User = require('../models/User');
const { userScopeFilter } = require('../services/tenantService');

// ============================================================
// ✅ PARAMÈTRES DE LA BOUTIQUE
// ============================================================
const EDITABLE = [
  'methodeValorisation',
  'prixTTC', 'tauxTVA', 'tauxTVAAutorises', 'remisesDeduites', 'commissionSurSAV', 'periodicitePaie',
  'commerce', // ✅ en-tête des documents de vente
  'rappelRetard', // ✅ rappel des réparations en retard (employés, délai)
  'logo', // ✅ logo imprimé sur les tickets de réparation (data URL, contrôlé)
  'raccourcis', // ✅ raccourcis clavier (documents de vente, comptoir) — contrôlés
];
const { normaliserRaccourcis, raccourcisEffectifs } = require('../utils/raccourcis');

exports.getParametres = async (req, res) => {
  const boutique = requireBoutiqueId();
  const data = await getParametres(boutique);
  const avecLogo = await ParametresAtelier.findOne({ boutique }).select('+logo').lean();
  data.logo = avecLogo?.logo || '';
  data.raccourcis = raccourcisEffectifs(data.raccourcis);
  res.json({
    success: true,
    data,
    options: {
      modeStock: ParametresAtelier.MODES_STOCK,
      methodeValorisation: ParametresAtelier.VALORISATIONS,
    },
  });
};

/** Rappel des retards : délai ≥ 5 min ; employés limités à ceux que l'utilisateur peut voir. */
const normaliserRappel = async (r, req) => {
  if (!r || typeof r !== 'object') throw new AppError('Réglage du rappel des retards invalide');
  const intervalle = Number(r.intervalleMinutes ?? 5);
  if (!Number.isInteger(intervalle) || intervalle < 5 || intervalle > 1440) {
    throw new AppError('Délai du rappel des retards : un nombre entier de minutes, au minimum 5 (maximum 1440)');
  }
  const ids = [...new Set((Array.isArray(r.utilisateurs) ? r.utilisateurs : []).map((u) => String(u?._id || u)))]
    .filter((id) => mongoose.isValidObjectId(id));
  const visibles = ids.length
    ? await User.find({ _id: { $in: ids }, ...userScopeFilter(req) }).select('_id').lean()
    : [];
  const tous = r.tous !== false;
  if (!tous && r.actif !== false && visibles.length === 0) {
    throw new AppError('Rappel des retards : choisissez au moins un employé (ou « Tous les commerciaux et réparateurs »)');
  }
  return { actif: r.actif !== false, intervalleMinutes: intervalle, tous, utilisateurs: visibles.map((u) => u._id) };
};

// ✅ Logo : image PNG / JPEG / WebP en data URL, 150 Ko max ('' = pas de logo)
const LOGO_MAX = 150 * 1024;
const normaliserLogo = (logo) => {
  const v = String(logo ?? '').trim();
  if (!v) return '';
  if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) throw new AppError('Logo invalide : choisissez une image PNG, JPEG ou WebP');
  if (v.length > LOGO_MAX) throw new AppError('Logo trop lourd (150 Ko maximum) : choisissez une image plus petite');
  return v;
};

/** Applique les paramètres reçus à UNE boutique (dans le contexte tenant courant). */
const appliquerParametres = async (boutique, body, req) => {
  let doc = await ParametresAtelier.findOne({ boutique }).select('+logo');
  if (!doc) doc = new ParametresAtelier({ boutique });
  const before = doc.toObject();

  if (body.tauxTVAAutorises !== undefined) {
    // ✅ Ordre de saisie conservé : le PREMIER taux est la TVA par défaut (nouveaux produits, lignes libres)
    const l = [...new Set((Array.isArray(body.tauxTVAAutorises) ? body.tauxTVAAutorises : String(body.tauxTVAAutorises).split(/[;, ]+/))
      .filter((x) => x !== '' && x !== null).map(Number))];
    if (!l.length || l.some((t) => !(t >= 0 && t <= 100))) throw new AppError('Taux de TVA autorisés invalides (ex. : 19, 7)');
    body = { ...body, tauxTVAAutorises: l, tauxTVA: l[0] };
  }
  if (body.logo !== undefined) body = { ...body, logo: normaliserLogo(body.logo) };
  if (body.rappelRetard !== undefined) body = { ...body, rappelRetard: await normaliserRappel(body.rappelRetard, req) };
  if (body.raccourcis !== undefined) body = { ...body, raccourcis: normaliserRaccourcis(body.raccourcis) };
  for (const k of EDITABLE) if (body[k] !== undefined) doc[k] = body[k];
  if (body.raccourcis !== undefined) doc.markModified('raccourcis');

  // §5 : changement de mode de stock = validation explicite + historique
  const { modeStock, confirmationModeStock, motifModeStock } = body;
  if (modeStock !== undefined && modeStock !== doc.modeStock) {
    if (confirmationModeStock !== true) {
      throw new AppError(
        'Le changement de mode de stock nécessite une confirmation explicite (historiques conservés).',
        409, 'CONFIRMATION_REQUISE'
      );
    }
    doc.historiqueModeStock.push({ ancien: doc.modeStock, nouveau: modeStock, par: req.user._id, motif: motifModeStock || '' });
    doc.modeStock = modeStock;
  }
  doc.updatedBy = req.user._id;
  await doc.save();

  const changes = {};
  for (const k of [...EDITABLE, 'modeStock']) {
    const differ = k === 'raccourcis'
      ? JSON.stringify(before[k] || {}) !== JSON.stringify(doc[k] || {})
      : String(before[k]) !== String(doc[k]);
    if (differ) {
      // Le logo (image) n'est pas recopié dans l'historique : seulement le fait qu'il a changé
      changes[k] = k === 'logo' ? { old: before.logo ? 'logo' : '', new: doc.logo ? 'nouveau logo' : '' } : { old: before[k], new: doc[k] };
    }
  }
  await logAction({ entityType: 'ParametresAtelier', entityId: doc._id, action: 'UPDATE', userId: req.user._id, changes, req });
};

// PUT /api/atelier/parametres
// body.appliquerA = [boutiqueId...] : applique AUSSI ces paramètres à d'autres
// boutiques de l'organisation (administrateur). Chaque boutique garde ses
// propres paramètres ensuite (aucun lien permanent).
exports.updateParametres = async (req, res) => {
  const boutique = requireBoutiqueId();
  const ctx = getTenant();

  const cibles = [...new Set((Array.isArray(req.body.appliquerA) ? req.body.appliquerA : []).map(String))]
    .filter((id) => id !== String(boutique));
  if (cibles.length > 0) {
    if (!['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
      throw new AppError('Seul un administrateur peut appliquer les paramètres à plusieurs boutiques', 403);
    }
    const allowed = (ctx.allowed || []).map(String);
    const interdite = cibles.find((id) => !allowed.includes(id));
    if (interdite) throw new AppError("Vous n'avez pas accès à l'une des boutiques choisies", 403);
  }

  await appliquerParametres(boutique, req.body, req);

  // Autres boutiques : chacune dans son propre contexte (filtrage tenant respecté).
  // Le mode de stock n'est recopié que sur demande explicite (appliquerModeStock),
  // qui vaut confirmation du changement (§5, historisé dans chaque boutique).
  const { modeStock: _ignore, confirmationModeStock: _c, ...sansMode } = req.body;
  const bodyCible = req.body.appliquerModeStock === true
    ? { ...req.body, confirmationModeStock: true, motifModeStock: req.body.motifModeStock || 'Paramètres appliqués depuis une autre boutique' }
    : sansMode;
  const appliquees = [];
  for (const id of cibles) {
    const b = new mongoose.Types.ObjectId(id);
    // eslint-disable-next-line no-await-in-loop
    await runWithTenant({ ...ctx, boutiques: [b], boutique: b, globalView: false }, () =>
      appliquerParametres(b, bodyCible, req)
    );
    appliquees.push(id);
  }

  res.json({
    success: true,
    message: appliquees.length
      ? `Paramètres enregistrés (et appliqués à ${appliquees.length} autre(s) boutique(s))`
      : 'Paramètres enregistrés',
    data: await getParametres(boutique),
  });
};

// ============================================================
// ✅ FOURNISSEURS (partagés par l'organisation)
// ============================================================
const FOURNISSEUR_FIELDS = ['reference', 'nom', 'telephone', 'email', 'adresse', 'matriculeFiscal', 'observation', 'isActive'];
const pick = (body) => Object.fromEntries(FOURNISSEUR_FIELDS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
// ✅ Doublon : nom ou référence déjà utilisés dans la société
const erreurDoublonFournisseur = (err) => (err?.keyPattern?.reference || /reference/.test(err?.message || '')
  ? new AppError('Cette référence est déjà utilisée par un autre fournisseur', 409, 'REFERENCE_DEJA_UTILISEE')
  : new AppError('Ce fournisseur existe déjà'));

exports.listFournisseurs = async (req, res) => {
  const q = {};
  if (req.query.actifs === 'true') q.isActive = true;
  if (req.query.search) {
    const rx = { $regex: String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    q.$or = [{ nom: rx }, { reference: rx }];
  }
  const data = await Fournisseur.find(q).sort({ nom: 1 }).lean();
  res.json({ success: true, data });
};

// ✅ Référence proposée pour un nouveau fournisseur (sans la réserver)
exports.prochaineReferenceFournisseur = async (req, res) => {
  res.json({ success: true, data: { reference: await Fournisseur.prochaineReference() } });
};

exports.createFournisseur = async (req, res) => {
  if (!req.body.nom) throw new AppError('Nom obligatoire');
  const donnees = pick(req.body);
  const auto = !String(donnees.reference || '').trim();
  // Référence vide = la suivante ; deux créations en même temps : on reprend la suivante
  for (let essai = 0; ; essai += 1) {
    if (auto) donnees.reference = await Fournisseur.prochaineReference();
    try {
      const f = await Fournisseur.create({ ...donnees, createdBy: req.user._id });
      await logAction({ entityType: 'Fournisseur', entityId: f._id, action: 'CREATE', userId: req.user._id, req });
      return res.status(201).json({ success: true, data: f });
    } catch (err) {
      if (err.code !== 11000) throw err;
      const e = erreurDoublonFournisseur(err);
      if (!(auto && e.code === 'REFERENCE_DEJA_UTILISEE' && essai < 5)) throw e;
    }
  }
};

exports.updateFournisseur = async (req, res) => {
  const f = await Fournisseur.findById(req.params.id);
  if (!f) throw new AppError('Fournisseur introuvable', 404);
  f.set(pick(req.body));
  try {
    await f.save();
  } catch (err) {
    if (err.code === 11000) throw erreurDoublonFournisseur(err);
    throw err;
  }
  await logAction({ entityType: 'Fournisseur', entityId: f._id, action: 'UPDATE', userId: req.user._id, changes: pick(req.body), req });
  res.json({ success: true, data: f });
};

// Pas de suppression physique : désactivation (historique des achats préservé)
exports.deleteFournisseur = async (req, res) => {
  const f = await Fournisseur.findById(req.params.id);
  if (!f) throw new AppError('Fournisseur introuvable', 404);
  f.isActive = false;
  await f.save();
  await logAction({ entityType: 'Fournisseur', entityId: f._id, action: 'DELETE', userId: req.user._id, req });
  res.json({ success: true, message: 'Fournisseur désactivé' });
};
