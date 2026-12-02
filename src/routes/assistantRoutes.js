const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
const logger = require('../config/logger');
const { demander, estActif, ErreurAssistant } = require('../services/assistant/assistantService');
const { AssistantCompteur, AssistantQuestion, TYPES_RETOUR } = require('../models/AssistantUsage');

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

    const { modele, ...r } = await demander({ question, erreur, historique, page, espace, user: req.user, modules: req.tenant?.modules || {} });
    logger.info(`Assistant IA : réponse (${modele}) trouve=${r.trouve}${erreur ? ' [erreur]' : ''}`);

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

module.exports = router;
