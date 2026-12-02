const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
const logger = require('../config/logger');
const { demander, estActif, ErreurAssistant } = require('../services/assistant/assistantService');
const { AssistantCompteur, AssistantQuestion, AssistantJournal, AssistantCache, TYPES_RETOUR } = require('../models/AssistantUsage');
const crypto = require('crypto');

// ✅ Journal (toutes les questions, par employé) — écrit sans bloquer la réponse
const journaliser = (req, champs) => {
  const u = req.user || {};
  AssistantJournal.create({
    organisation: req.tenant?.organisation || u.organisation || null,
    boutique: req.tenant?.boutique || null,
    user: u._id || null,
    userNom: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || '',
    role: u.role,
    ...champs,
    reponse: String(champs.reponse || '').slice(0, 3000),
  }).catch((e) => logger.error(`Assistant : journal non enregistré (${e.message})`));
};
// Texte comparable : minuscules, sans accents ni ponctuation, espaces simples
const normaliser = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Clé de cache : question + page + espace + rôle + droits + modules (réponse et liens dépendent des droits). */
const cleCache = ({ question, erreur, page, espace, user, modules }) => crypto.createHash('sha256').update(JSON.stringify([
  normaliser(question), normaliser(erreur), page, espace, user.role, !!user.isOwner,
  [...(user.permissions || [])].sort(), Object.keys(modules || {}).filter((k) => modules[k] !== false).sort(),
])).digest('hex');

// ============================================================
// ✅ Assistant IA (aide à l'utilisation de l'application)
//   GET  /api/assistant/etat        → { actif } (bulle masquée si non configuré)
//   POST /api/assistant/question    → { reponse, liens, videos, trouve, restant }
//        { question, erreur? (message affiché : bouton « Pourquoi ? »), historique, page, espace }
//   POST /api/assistant/avis        → 👍 / 👎 sur une réponse
//   Super admin (backoffice) :
//   GET   /api/assistant/retours?type=&traite=  → retours + synthèse
//   PATCH /api/assistant/retours/:id            → { traite }
// Quotas par jour : ASSISTANT_QUOTA_UTILISATEUR (40), ASSISTANT_QUOTA_SOCIETE (300).
// ============================================================
const QUOTA_USER = () => Number(process.env.ASSISTANT_QUOTA_UTILISATEUR) || 40;
const QUOTA_ORG = () => Number(process.env.ASSISTANT_QUOTA_SOCIETE) || 300;
const MAX_QUESTION = 500;
const MAX_ERREUR = 400;
const MAX_HISTO = 6;
const MAX_HISTO_TEXTE = 1500;

const jour = () => new Date().toISOString().slice(0, 10);
const incrementer = async (cle) => {
  const doc = await AssistantCompteur.findOneAndUpdate(
    { cle, jour: jour() }, { $inc: { nb: 1 } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  ).lean();
  return doc.nb;
};
const texte = (v, max) => String(v || '').trim().slice(0, max);

router.get('/etat', requireAuth, (req, res) => {
  res.json({ success: true, data: { actif: estActif() } });
});

router.post('/question', requireAuth, async (req, res, next) => {
  try {
    const question = String(req.body?.question || '').trim();
    const erreur = texte(req.body?.erreur, MAX_ERREUR);
    if (!question && !erreur) return res.status(400).json({ success: false, message: 'Posez votre question.' });
    if (question.length > MAX_QUESTION) {
      return res.status(400).json({ success: false, message: `Question trop longue (${MAX_QUESTION} caractères maximum).` });
    }
    if (!estActif()) {
      return res.status(503).json({ success: false, code: 'ASSISTANT_INDISPONIBLE', message: "L'assistant n'est pas disponible." });
    }
    const historique = (Array.isArray(req.body?.historique) ? req.body.historique : [])
      .filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.texte === 'string' && m.texte.trim())
      .slice(-MAX_HISTO)
      .map((m) => ({ role: m.role, texte: m.texte.slice(0, MAX_HISTO_TEXTE) }));
    const page = texte(req.body?.page, 120);
    const espace = req.body?.espace === 'commerce' ? 'commerce' : 'atelier';

    // Quotas (compteur incrémenté avant l'appel : une rafale ne dépasse pas la limite)
    const org = req.tenant?.organisation ? String(req.tenant.organisation) : 'plateforme';
    const nbUser = await incrementer(`user:${req.user._id}`);
    if (nbUser > QUOTA_USER()) {
      return res.status(429).json({ success: false, code: 'ASSISTANT_QUOTA', message: `Vous avez atteint la limite de ${QUOTA_USER()} questions pour aujourd'hui. À demain !` });
    }
    const nbOrg = await incrementer(`org:${org}`);
    if (nbOrg > QUOTA_ORG()) {
      return res.status(429).json({ success: false, code: 'ASSISTANT_QUOTA', message: "Votre société a atteint la limite de questions pour aujourd'hui. À demain !" });
    }

    const modules = req.tenant?.modules || {};
    // ✅ Cache : question isolée (sans conversation) déjà répondue → pas d'appel à l'IA
    const cle = historique.length === 0 ? cleCache({ question, erreur, page, espace, user: req.user, modules }) : null;
    if (cle) {
      const enCache = await AssistantCache.findOneAndUpdate({ cle }, { $inc: { utilisations: 1 } }, { returnDocument: 'after' }).lean();
      if (enCache?.data) {
        journaliser(req, { page, espace, question, erreur, reponse: enCache.data.reponse, trouve: enCache.data.trouve, source: 'cache' });
        return res.json({ success: true, data: { ...enCache.data, restant: Math.max(0, QUOTA_USER() - nbUser) } });
      }
    }

    let modele; let r;
    try {
      ({ modele, ...r } = await demander({ question, erreur, historique, page, espace, user: req.user, modules }));
    } catch (e) {
      if (e instanceof ErreurAssistant) journaliser(req, { page, espace, question, erreur, source: 'erreur', codeErreur: e.code });
      throw e;
    }
    logger.info(`Assistant IA : réponse (${modele}) trouve=${r.trouve}${erreur ? ' [erreur]' : ''}`);
    journaliser(req, { page, espace, question, erreur, reponse: r.reponse, trouve: r.trouve, source: 'ia' });
    if (cle && r.trouve) {
      AssistantCache.updateOne({ cle }, { $setOnInsert: { cle, data: r, creeLe: new Date() } }, { upsert: true })
        .catch((e) => logger.warn(`Assistant : cache non enregistré (${e.message})`));
    }

    // Question sans réponse : gardée (sans nom ni données) pour enrichir la base de connaissances
    if (!r.trouve) {
      AssistantQuestion.create({ type: 'SANS_REPONSE', organisation: req.tenant?.organisation, role: req.user.role, page, question, erreur, reponse: r.reponse })
        .catch((e) => logger.error(`Assistant : question non enregistrée (${e.message})`));
    }
    res.json({ success: true, data: { ...r, restant: Math.max(0, QUOTA_USER() - nbUser) } });
  } catch (e) {
    if (e instanceof ErreurAssistant) {
      logger.warn(`Assistant IA : ${e.code} ${e.detail || e.message}`);
      return res.status(e.status).json({ success: false, code: e.code, message: e.message });
    }
    next(e);
  }
});

// 👍 / 👎 : un avis par réponse (le frontend désactive les boutons après le clic)
router.post('/avis', requireAuth, async (req, res, next) => {
  try {
    const avis = req.body?.avis;
    if (!['oui', 'non'].includes(avis)) return res.status(400).json({ success: false, message: 'Avis invalide' });
    const question = texte(req.body?.question, MAX_QUESTION);
    const reponse = texte(req.body?.reponse, 3000);
    if (!question || !reponse) return res.status(400).json({ success: false, message: 'Question et réponse requises' });
    // Anti-abus : au-delà de 2 × le quota du jour, les avis sont ignorés (sans erreur)
    if (await incrementer(`avis:${req.user._id}`) > QUOTA_USER() * 2) return res.json({ success: true });
    await AssistantQuestion.create({
      type: avis === 'oui' ? 'AVIS_POSITIF' : 'AVIS_NEGATIF',
      organisation: req.tenant?.organisation, role: req.user.role,
      page: texte(req.body?.page, 120), question, erreur: texte(req.body?.erreur, MAX_ERREUR), reponse,
    });
    res.json({ success: true });
  } catch (e) { next(e); }
});

// ---------- Backoffice (super admin) ----------
router.get('/retours', requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    const filtre = {};
    if (TYPES_RETOUR.includes(req.query.type)) filtre.type = req.query.type;
    if (req.query.traite === 'non') filtre.traite = false;
    if (req.query.traite === 'oui') filtre.traite = true;
    const [liste, parType, aujourdhui] = await Promise.all([
      AssistantQuestion.find(filtre).sort({ creeLe: -1 }).limit(500).populate('organisation', 'nom').lean(),
      AssistantQuestion.aggregate([{ $group: { _id: { type: '$type', traite: '$traite' }, n: { $sum: 1 } } }]),
      AssistantCompteur.aggregate([{ $match: { jour: jour(), cle: /^org:/ } }, { $group: { _id: null, n: { $sum: '$nb' } } }]),
    ]);
    const synthese = { questionsAujourdhui: aujourdhui[0]?.n || 0 };
    for (const t of TYPES_RETOUR) {
      synthese[t] = parType.filter((x) => x._id.type === t).reduce((s, x) => s + x.n, 0);
      synthese[`${t}_A_TRAITER`] = parType.filter((x) => x._id.type === t && !x._id.traite).reduce((s, x) => s + x.n, 0);
    }
    res.json({ success: true, data: { liste, synthese } });
  } catch (e) { next(e); }
});

router.patch('/retours/:id', requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Identifiant invalide' });
    const doc = await AssistantQuestion.findByIdAndUpdate(req.params.id, { $set: { traite: !!req.body?.traite } }, { returnDocument: 'after' }).lean();
    if (!doc) return res.status(404).json({ success: false, message: 'Retour introuvable' });
    res.json({ success: true, data: doc });
  } catch (e) { next(e); }
});

// ---------- Backoffice (super admin) : journal de toutes les questions ----------
//   GET /api/assistant/journal/employes?from&to&organisation&search  → une ligne par employé
//   GET /api/assistant/journal?from&to&organisation&user&sansReponse&search → questions (500 max)
//   GET /api/assistant/journal/frequentes?from&to&organisation        → questions les plus posées
const filtreJournal = (q) => {
  const f = {};
  const jourDe = (v, fin) => { const d = new Date(`${v}T${fin ? '23:59:59.999' : '00:00:00'}`); return Number.isNaN(d.getTime()) ? null : d; };
  const from = q.from ? jourDe(q.from) : new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const to = q.to ? jourDe(q.to, true) : null;
  f.creeLe = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (q.organisation && mongoose.isValidObjectId(q.organisation)) f.organisation = new mongoose.Types.ObjectId(q.organisation);
  if (q.user && mongoose.isValidObjectId(q.user)) f.user = new mongoose.Types.ObjectId(q.user);
  if (q.sansReponse === 'oui') f.$or = [{ trouve: false }, { source: 'erreur' }];
  if (q.search) {
    const s = String(q.search).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    f.$and = [{ $or: [{ question: { $regex: s, $options: 'i' } }, { erreur: { $regex: s, $options: 'i' } }, { userNom: { $regex: s, $options: 'i' } }] }];
  }
  return f;
};

router.get('/journal/employes', requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    const f = filtreJournal(req.query);
    const [employes, societes, totaux] = await Promise.all([
      AssistantJournal.aggregate([
        { $match: f },
        { $sort: { creeLe: -1 } },
        {
          $group: {
            _id: '$user',
            userNom: { $first: '$userNom' }, role: { $first: '$role' }, organisation: { $first: '$organisation' }, boutique: { $first: '$boutique' },
            nb: { $sum: 1 },
            sansReponse: { $sum: { $cond: [{ $or: [{ $eq: ['$trouve', false] }, { $eq: ['$source', 'erreur'] }] }, 1, 0] } },
            depuisCache: { $sum: { $cond: [{ $eq: ['$source', 'cache'] }, 1, 0] } },
            pages: { $addToSet: '$page' },
            derniere: { $first: '$creeLe' }, derniereQuestion: { $first: { $ifNull: ['$question', '$erreur'] } },
          },
        },
        { $sort: { derniere: -1 } },
        { $limit: 500 },
        { $lookup: { from: 'organisations', localField: 'organisation', foreignField: '_id', as: 'org' } },
        { $lookup: { from: 'boutiques', localField: 'boutique', foreignField: '_id', as: 'bt' } },
        {
          $project: {
            user: '$_id', _id: 0, userNom: 1, role: 1, nb: 1, sansReponse: 1, depuisCache: 1, derniere: 1, derniereQuestion: 1,
            nbPages: { $size: '$pages' },
            organisation: { $let: { vars: { o: { $first: '$org' } }, in: { _id: '$$o._id', nom: '$$o.nom' } } },
            boutique: { $let: { vars: { b: { $first: '$bt' } }, in: '$$b.nom' } },
          },
        },
      ]),
      // Sociétés ayant posé des questions sur la période (filtre)
      AssistantJournal.aggregate([
        { $match: { creeLe: f.creeLe } },
        { $group: { _id: '$organisation', nb: { $sum: 1 } } },
        { $lookup: { from: 'organisations', localField: '_id', foreignField: '_id', as: 'org' } },
        { $project: { _id: 1, nb: 1, nom: { $ifNull: [{ $first: '$org.nom' }, 'Plateforme'] } } },
        { $sort: { nom: 1 } },
      ]),
      AssistantJournal.aggregate([
        { $match: f },
        {
          $group: {
            _id: null, nb: { $sum: 1 }, employes: { $addToSet: '$user' },
            sansReponse: { $sum: { $cond: [{ $or: [{ $eq: ['$trouve', false] }, { $eq: ['$source', 'erreur'] }] }, 1, 0] } },
            depuisCache: { $sum: { $cond: [{ $eq: ['$source', 'cache'] }, 1, 0] } },
          },
        },
      ]),
    ]);
    const t = totaux[0] || {};
    res.json({
      success: true,
      data: {
        employes, societes,
        totaux: { questions: t.nb || 0, employes: (t.employes || []).length, sansReponse: t.sansReponse || 0, depuisCache: t.depuisCache || 0 },
      },
    });
  } catch (e) { next(e); }
});

router.get('/journal/frequentes', requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    const f = filtreJournal(req.query);
    const docs = await AssistantJournal.find({ ...f, question: { $nin: [null, ''] } })
      .select('question page trouve source user organisation creeLe').sort({ creeLe: -1 }).limit(5000).lean();
    // Regroupement par texte comparable (casse, accents et ponctuation ignorés)
    const groupes = new Map();
    for (const d of docs) {
      const k = normaliser(d.question);
      if (!k) continue;
      if (!groupes.has(k)) groupes.set(k, { question: d.question, nb: 0, employes: new Set(), societes: new Set(), sansReponse: 0, depuisCache: 0, pages: new Set(), derniere: d.creeLe });
      const g = groupes.get(k);
      g.nb += 1;
      if (d.user) g.employes.add(String(d.user));
      if (d.organisation) g.societes.add(String(d.organisation));
      if (d.trouve === false || d.source === 'erreur') g.sansReponse += 1;
      if (d.source === 'cache') g.depuisCache += 1;
      if (d.page) g.pages.add(d.page);
    }
    const liste = [...groupes.values()]
      .map((g) => ({ ...g, employes: g.employes.size, societes: g.societes.size, pages: [...g.pages].slice(0, 5) }))
      .sort((a, b) => b.nb - a.nb)
      .slice(0, 100);
    res.json({ success: true, data: liste });
  } catch (e) { next(e); }
});

router.get('/journal', requireAuth, requireSuperAdmin, async (req, res, next) => {
  try {
    const liste = await AssistantJournal.find(filtreJournal(req.query))
      .sort({ creeLe: -1 }).limit(500)
      .populate('organisation', 'nom').populate('boutique', 'nom').lean();
    res.json({ success: true, data: liste });
  } catch (e) { next(e); }
});

module.exports = router;
