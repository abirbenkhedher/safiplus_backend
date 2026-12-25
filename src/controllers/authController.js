const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { validateLogin } = require('../utils/validators');
const logger = require('../config/logger');
const { getUserBoutiques, getUserOrganisation } = require('../services/tenantService');
const { estInactif } = require('../middleware/auth');

// ✅ Multi-tenant : organisation + boutiques accessibles
const attachTenantInfo = async (user, userData) => {
  userData.organisation = await getUserOrganisation(user);
  userData.boutiquesAccessibles = await getUserBoutiques(user);
  return userData;
};

// Générer les tokens
const generateTokens = (user) => {
  const payload = {
    id: user._id,
    username: user.username,
    role: user.role,
    organisation: user.organisation || null,
  };

  const accessToken = jwt.sign(
    payload,
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '15m' }
  );

  const refreshToken = jwt.sign(
    // jti : rend chaque jeton unique (deux connexions dans la même seconde)
    { id: user._id, jti: crypto.randomBytes(12).toString('hex') },
    process.env.JWT_REFRESH_SECRET,
    // ✅ Administrateur : pas de fin fixe (1 an) — il n'est déconnecté qu'après 3 jours sans ouvrir l'application
    { expiresIn: user.role === 'ADMIN' ? '365d' : (process.env.JWT_REFRESH_EXPIRES_IN || '30d') }
  );

  return { accessToken, refreshToken };
};

const signAccessToken = (user) => generateTokens(user).accessToken;

// ============================================================
// ✅ Sessions par appareil : seule l'empreinte du jeton de renouvellement est stockée.
//    Le jeton n'est pas renouvelé à chaque rafraîchissement : plusieurs onglets
//    peuvent rafraîchir en même temps sans se déconnecter l'un l'autre.
// ============================================================
const MAX_SESSIONS = 10;
const empreinte = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const ouvrirSession = async (userId, refreshToken, req, max = MAX_SESSIONS) => {
  await User.updateOne({ _id: userId }, {
    $unset: { refreshToken: 1 },
    $push: {
      sessions: {
        $each: [{
          hash: empreinte(refreshToken), createdAt: new Date(), lastUsed: new Date(),
          appareil: String(req.get('user-agent') || '').slice(0, 200), ip: String(req.ip || ''),
        }],
        $sort: { lastUsed: 1 },
        $slice: -max, // garde les plus récentes (10 par défaut)
      },
    },
  });
};

/**
 * Ouvre une session pour un utilisateur déjà authentifié (inscription).
 * Retourne { user, accessToken, refreshToken } : même format que /auth/login.
 */
const connecter = async (user, req) => {
  const now = new Date();
  await User.updateOne({ _id: user._id }, { $set: { lastLogin: now, lastActivity: now } });
  const { accessToken, refreshToken } = generateTokens(user);
  await ouvrirSession(user._id, refreshToken, req);

  const userData = typeof user.toObject === 'function' ? user.toObject() : { ...user };
  delete userData.password;
  delete userData.refreshToken;
  delete userData.sessions;
  Object.assign(userData, { lastLogin: now, lastActivity: now });
  if (!userData.permissions || !Array.isArray(userData.permissions)) {
    userData.permissions = User.DEFAULT_PERMISSIONS[userData.role] || [];
  }
  await attachTenantInfo(user, userData);
  return { user: userData, accessToken, refreshToken };
};

// Login
const login = async (req, res) => {
  try {
    if (!req.body) {
      return res.status(400).json({ success: false, message: 'Données manquantes' });
    }

    const { username, password } = req.body;

    const { error } = validateLogin(req.body);
    if (error) {
      return res.status(400).json({ success: false, message: error.details[0].message });
    }

    // ✅ Recherche INSENSIBLE à la casse
    // On échappe les caractères regex pour éviter les injections
    const escaped = String(username).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const user = await User.findOne({
      username: { $regex: `^${escaped}$`, $options: 'i' },
    }).select('+password');

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Nom d'utilisateur ou mot de passe incorrect",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Compte désactivé. Contactez l'administrateur.",
      });
    }

    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: "Nom d'utilisateur ou mot de passe incorrect",
      });
    }

    // ✅ Multi-tenant : organisation active + au moins une boutique
    if (user.role !== 'SUPER_ADMIN') {
      if (!user.organisation) {
        return res.status(403).json({
          success: false,
          message: "Compte non rattaché à une organisation (lancez la migration : npm run migrate:tenant).",
        });
      }
      const org = await getUserOrganisation(user);
      if (!org || !org.isActive) {
        return res.status(403).json({
          success: false,
          message: 'Organisation désactivée. Contactez le support.',
        });
      }
      // ✅ Inscription en ligne pas encore validée (ou refusée) par le super admin
      const refus = require('../services/validationInscriptionService').refusAcces(org);
      if (refus) return res.status(403).json({ success: false, ...refus });
      const boutiques = await getUserBoutiques(user);
      if (boutiques.length === 0) {
        return res.status(403).json({
          success: false,
          message: "Aucune boutique active n'est affectée à votre compte.",
        });
      }
    }

    // ✅ Réinitialiser lastActivity à chaque login
    const now = new Date();
    user.lastLogin = now;
    user.lastActivity = now;

    const { accessToken, refreshToken } = generateTokens(user);

    await user.save();
    await ouvrirSession(user._id, refreshToken, req);

    const userData = user.toObject();
    delete userData.password;
    delete userData.refreshToken;

    if (!userData.permissions || !Array.isArray(userData.permissions)) {
      userData.permissions = User.DEFAULT_PERMISSIONS[userData.role] || [];
    }

    await attachTenantInfo(user, userData);

    logger.info(`Utilisateur connecté: ${user.username} (${user.role})`);

    res.json({
      success: true,
      message: 'Connexion réussie',
      data: { user: userData, accessToken, refreshToken },
    });
  } catch (error) {
    logger.error('Erreur lors du login:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la connexion' });
  }
};

// Rafraîchir le token
const refreshToken = async (req, res) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      return res.status(401).json({ success: false, message: 'Refresh token manquant' });
    }

    const decoded = jwt.verify(String(refreshToken), process.env.JWT_REFRESH_SECRET);
    const user = await User.findById(decoded.id).select('+refreshToken +sessions');
    const hash = empreinte(refreshToken);
    const session = (user?.sessions || []).find((s) => s.hash === hash);
    // Ancien jeton unique (connexion faite avant la mise à jour) : accepté une fois puis migré
    const ancien = !session && !!user?.refreshToken && user.refreshToken === refreshToken;

    if (!user || (!session && !ancien)) {
      return res.status(401).json({ success: false, code: 'SESSION_INVALIDE', message: 'Session fermée. Veuillez vous reconnecter.' });
    }
    if (!user.isActive) {
      return res.status(403).json({ success: false, message: 'Compte désactivé.' });
    }
    // ✅ La déconnexion pour inactivité ne doit pas être contournée par le renouvellement
    if (estInactif(user)) {
      await User.updateOne({ _id: user._id }, { $unset: { refreshToken: 1 }, $set: { sessions: [], lastActivity: new Date() } });
      return res.status(401).json({ success: false, code: 'INACTIVITY_TIMEOUT', message: 'Session expirée pour inactivité. Veuillez vous reconnecter.' });
    }

    const now = new Date();
    if (ancien) await ouvrirSession(user._id, refreshToken, req);
    else await User.updateOne({ _id: user._id, 'sessions.hash': hash }, { $set: { 'sessions.$.lastUsed': now, lastActivity: now } });

    res.json({ success: true, message: 'Session renouvelée', data: { accessToken: signAccessToken(user), refreshToken } });
  } catch (error) {
    if (!['JsonWebTokenError', 'TokenExpiredError'].includes(error.name)) logger.error('Erreur refresh token:', error);
    res.status(401).json({ success: false, code: 'SESSION_INVALIDE', message: 'Session expirée. Veuillez vous reconnecter.' });
  }
};

// Logout
const logout = async (req, res) => {
  try {
    // ✅ Ferme la session de cet appareil (les autres appareils restent connectés).
    //    Sans jeton fourni (ancien frontend) : ferme toutes les sessions.
    //    ⚠️ NE PAS toucher à isActive, NE PAS désactiver le compte
    const { refreshToken } = req.body || {};
    await User.updateOne(
      { _id: req.user.id },
      refreshToken
        ? { $unset: { refreshToken: 1 }, $pull: { sessions: { hash: empreinte(refreshToken) } } }
        : { $unset: { refreshToken: 1 }, $set: { sessions: [] } }
    );

    logger.info(`Utilisateur déconnecté: ${req.user.username}`);
    res.json({ success: true, message: 'Déconnexion réussie' });
  } catch (error) {
    logger.error('Erreur logout:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la déconnexion' });
  }
};

// Obtenir l'utilisateur connecté
const getMe = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password -refreshToken');

    const userData = user.toObject();
    if (!userData.permissions || !Array.isArray(userData.permissions)) {
      userData.permissions = User.DEFAULT_PERMISSIONS[userData.role] || [];
    }

    await attachTenantInfo(user, userData);

    res.json({ success: true, data: userData });
  } catch (error) {
    logger.error('Erreur getMe:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la récupération' });
  }
};

module.exports = { login, refreshToken, logout, getMe, connecter };