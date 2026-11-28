// ============================================================
// ✅ Limitation du nombre de requêtes (anti force brute / anti saturation)
//
//  - Connexion : 5 échecs par identifiant et par adresse IP → compte bloqué 2 min (réglable),
//    50 échecs par adresse IP en 15 min (tous identifiants confondus).
//    Les connexions réussies ne sont pas comptées : une boutique dont tous
//    les employés partagent la même connexion internet n'est pas bloquée.
//  - Renouvellement de session : 60 / min par IP.
//  - API : 1000 requêtes / min par IP (garde-fou large).
//
//  Derrière un proxy (nginx, hébergeur…) : définir TRUST_PROXY=1 dans .env,
//  sinon toutes les requêtes semblent venir du proxy.
// ============================================================
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const logger = require('../config/logger');

const QUINZE_MIN = 15 * 60 * 1000;

const reponse = (message) => (req, res, next, options) => {
  logger.warn(`Limite atteinte (${options.limit}) ${req.method} ${req.originalUrl} ip=${req.ip}`);
  res.status(429).json({ success: false, code: 'TROP_DE_TENTATIVES', message });
};

const identifiant = (req) => String(req.body?.username || '').trim().toLowerCase().slice(0, 100);

// ✅ Durée du blocage d'un compte après 5 échecs : 2 min par défaut (LOGIN_BLOCAGE_MINUTES dans .env).
//    La limite par adresse IP (50 échecs / 15 min) reste la protection contre les essais en masse.
const BLOCAGE_COMPTE_MIN = Math.max(1, Number(process.env.LOGIN_BLOCAGE_MINUTES) || 2);

/** 5 échecs par couple (IP, identifiant), blocage de BLOCAGE_COMPTE_MIN minutes. */
const loginParCompte = rateLimit({
  windowMs: BLOCAGE_COMPTE_MIN * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${identifiant(req)}`,
  handler: reponse(`Trop de tentatives de connexion pour ce compte. Réessayez dans ${BLOCAGE_COMPTE_MIN} minute${BLOCAGE_COMPTE_MIN > 1 ? 's' : ''}.`),
});

/** 50 échecs par IP en 15 min (essais sur plusieurs comptes). */
const loginParIP = rateLimit({
  windowMs: QUINZE_MIN,
  limit: 50,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: reponse('Trop de tentatives de connexion depuis cette adresse. Réessayez dans 15 minutes.'),
});

const refresh = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: reponse('Trop de demandes de renouvellement de session. Réessayez dans une minute.'),
});

const api = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.API_RATE_LIMIT) || 1000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: reponse('Trop de requêtes. Patientez quelques secondes.'),
});

// ✅ Inscription : 5 comptes par heure et par adresse IP (anti-robots)
const inscription = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: Number(process.env.INSCRIPTION_LIMITE_HEURE) || 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: reponse("Trop d'inscriptions depuis cette adresse. Réessayez dans une heure ou contactez-nous."),
});

// ✅ Vérification d'identifiant pendant l'inscription : 40 / min par IP
const verifIdentifiant = rateLimit({
  windowMs: 60 * 1000,
  limit: 40,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: reponse('Trop de vérifications. Patientez quelques secondes.'),
});

module.exports = { login: [loginParIP, loginParCompte], refresh, api, inscription, identifiant: verifIdentifiant };
