const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');
const Organisation = require('../models/Organisation');
const Boutique = require('../models/Boutique');
const logger = require('../config/logger');
const { runWithTenant } = require('../config/tenantContext');

// ============================================================
// ✅ MULTI-TENANT : calcul du contexte (organisation + boutiques)
// ------------------------------------------------------------
// - SUPER_ADMIN : contexte "system" (gestion de la plateforme)
// - Propriétaire (isOwner) : toutes les boutiques actives de son organisation
// - Autres : uniquement les boutiques qui lui sont affectées
// - En-tête "X-Boutique-Id" : boutique active (ou "all" = toutes)
// ============================================================
/** Modules souscrits par l'organisation (absent = actif, compatibilité). */
const { modulesOf, moduleDeRequete, LIBELLES_MODULES } = require('./modules');
const { etatAbonnement } = require('../utils/abonnement');
const LECTURE = new Set(['GET', 'HEAD', 'OPTIONS']);

const buildTenantContext = async (user, req) => {
  if (user.role === 'SUPER_ADMIN') {
    // Sans boutique choisie → backoffice (contexte "system")
    const header = String(req.headers['x-boutique-id'] || '').trim();
    if (!header || header === 'all') {
      return { ok: true, ctx: { system: true, superAdmin: true } };
    }
    // Boutique choisie → le super admin entre dans la boutique comme son propriétaire
    const shop = mongoose.isValidObjectId(header)
      ? await Boutique.findById(header).select('organisation').lean()
      : null;
    if (!shop) {
      return {
        ok: false,
        status: 403,
        message: 'Boutique introuvable.',
        code: 'BOUTIQUE_FORBIDDEN',
      };
    }
    const siblings = await Boutique.find({ organisation: shop.organisation }).select('_id').lean();
    const shopOrg = await Organisation.findById(shop.organisation).select('modules sms.actif').lean();
    return {
      ok: true,
      ctx: {
        modules: { ...modulesOf(shopOrg), sms: !!shopOrg?.sms?.actif }, // ✅ sms : option SMS (assistant)
        organisation: shop.organisation,
        boutiques: [shop._id],
        boutique: shop._id,
        allowed: siblings.map((b) => b._id),
        isOwner: true,
        superAdmin: true,
      },
    };
  }

  if (!user.organisation) {
    return { ok: false, status: 403, message: 'Aucune organisation associée à ce compte.' };
  }

  const org = await Organisation.findById(user.organisation).select('isActive modules abonnement.offre abonnement.dateFin validation.statut sms.actif').lean();
  if (!org || !org.isActive) {
    return { ok: false, status: 403, message: 'Organisation désactivée. Contactez le support.' };
  }
  const refus = require('../services/validationInscriptionService').refusAcces(org);
  if (refus) return { ok: false, status: 403, ...refus };

  const query = { organisation: user.organisation, isActive: true };
  if (!user.isOwner) query._id = { $in: user.boutiques || [] };

  const boutiques = await Boutique.find(query).select('_id').lean();
  const allowed = boutiques.map((b) => b._id);

  if (allowed.length === 0) {
    return {
      ok: false,
      status: 403,
      message: "Aucune boutique active n'est affectée à votre compte.",
      code: 'NO_BOUTIQUE',
    };
  }

  const header = String(req.headers['x-boutique-id'] || '').trim();
  let active = null;
  let visible = allowed;

  if (header && header !== 'all') {
    active = allowed.find((b) => String(b) === header);
    if (!active) {
      return {
        ok: false,
        status: 403,
        message: "Vous n'avez pas accès à cette boutique.",
        code: 'BOUTIQUE_FORBIDDEN',
      };
    }
    visible = [active];
  } else if (allowed.length === 1) {
    active = allowed[0];
  }
  // Sinon : vue globale (toutes les boutiques autorisées) = consultation seulement
  // pour les données des boutiques (cf. tenantPlugin, GLOBAL_READONLY).

  return {
    ok: true,
    ctx: {
      modules: { ...modulesOf(org), sms: !!org.sms?.actif }, // ✅ sms : option SMS (assistant : fiches SMS)
      abonnement: etatAbonnement(org),
      organisation: new mongoose.Types.ObjectId(String(user.organisation)),
      boutiques: visible,
      boutique: active,
      allowed,
      isOwner: !!user.isOwner,
      // Vue globale admin : voit aussi les documents globaux (dépenses administratives)
      globalView: visible.length > 1 && user.role === 'ADMIN',
    },
  };
};

// ============================================================
// ✅ CONFIGURATION INACTIVITÉ
// ============================================================
const INACTIVITY_LIMIT_MS = 10 * 60 * 1000; // 10 minutes
// ✅ Durée sans ouvrir l'application avant déconnexion, par rôle.
//    Administrateur : 3 jours SANS ouvrir l'application ; chaque ouverture remet le compteur à 3 jours.
const LIMITES_INACTIVITE_MS = {
  COMMERCIAL: INACTIVITY_LIMIT_MS,
  ADMIN: 3 * 24 * 60 * 60 * 1000,
};
const AUTO_LOGOUT_ROLES = Object.keys(LIMITES_INACTIVITE_MS);

/** Vrai si l'utilisateur (rôle à déconnexion automatique) est inactif depuis trop longtemps. */
const estInactif = (user, now = Date.now()) =>
  AUTO_LOGOUT_ROLES.includes(user.role) && !!user.lastActivity &&
  now - new Date(user.lastActivity).getTime() > LIMITES_INACTIVITE_MS[user.role];

// ============================================================
// Middleware d'authentification
// ============================================================
const requireAuth = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Accès non autorisé. Token manquant.',
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const user = await User.findById(decoded.id).select(
      '-password -refreshToken'
    );

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Utilisateur non trouvé.',
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: 'Compte désactivé.',
      });
    }

    // ============================================================
    // ✅ CONTRÔLE D'INACTIVITÉ (vendeur : 10 min ; administrateur : 3 jours sans ouvrir l'application)
    // ============================================================
    if (AUTO_LOGOUT_ROLES.includes(user.role)) {
      const now = Date.now();

      // Si lastActivity n'existe pas (première connexion), on l'initialise
      if (!user.lastActivity) {
        await User.updateOne(
          { _id: user._id },
          { $set: { lastActivity: new Date(now) } }
        );
      } else {
        if (estInactif(user, now)) {
          // ✅ Fermer toutes les sessions ET réinitialiser lastActivity
          // pour éviter que la prochaine connexion soit immédiatement bloquée
          await User.updateOne(
            { _id: user._id },
            {
              $unset: { refreshToken: 1 },
              $set: { lastActivity: new Date(now), sessions: [] },
            }
          );

          return res.status(401).json({
            success: false,
            message:
              'Session expirée pour inactivité. Veuillez vous reconnecter.',
            code: 'INACTIVITY_TIMEOUT',
          });
        }
      }
    }

    // ✅ Mettre à jour la dernière activité (sans bloquer la requête)
    User.updateOne(
      { _id: user._id },
      { $set: { lastActivity: new Date() } }
    ).catch((err) => logger.error('Erreur update lastActivity:', err));

    // ✅ S'assurer que permissions est un tableau
    if (!user.permissions || !Array.isArray(user.permissions)) {
      user.permissions = User.DEFAULT_PERMISSIONS?.[user.role] || [];
    }

    req.user = user;

    // ✅ Contexte multi-tenant
    const tenant = await buildTenantContext(user, req);
    if (!tenant.ok) {
      return res.status(tenant.status).json({
        success: false,
        message: tenant.message,
        code: tenant.code,
      });
    }
    req.tenant = tenant.ctx;

    // ✅ Module non souscrit par la société (Atelier, Ventes, Achats) : pages et API fermées
    const mod = !tenant.ctx.system && moduleDeRequete(req);
    if (mod && tenant.ctx.modules?.[mod] === false) {
      return res.status(403).json({
        success: false,
        code: 'MODULE_INACTIF',
        message: `Le module « ${LIBELLES_MODULES[mod] || mod} » n'est pas activé pour votre société.`,
      });
    }

    // ✅ Essai gratuit terminé : plus rien (ni consultation) tant qu'aucun abonnement n'est pris.
    //    Seules la session (/api/auth : profil, déconnexion) et la lecture de l'organisation restent ouvertes.
    if (tenant.ctx.abonnement?.statut === 'essai_termine' && !/^\/api\/auth\//.test(req.originalUrl)) {
      return res.status(402).json({
        success: false,
        code: 'ESSAI_TERMINE',
        message: `Votre essai gratuit est terminé depuis le ${new Date(tenant.ctx.abonnement.dateFin).toLocaleDateString('fr-FR')}. Choisissez un abonnement pour continuer : vos données sont conservées.`,
      });
    }

    // ✅ Abonnement expiré (après la période de grâce) : lecture seule.
    //    Consultation, exports et déconnexion restent possibles ; le super admin n'est jamais bloqué.
    if (tenant.ctx.abonnement?.statut === 'suspendu' && !LECTURE.has(req.method)
      && !/^\/api\/(auth|export|assistant)\//.test(req.originalUrl)) {
      return res.status(402).json({
        success: false,
        code: 'ABONNEMENT_EXPIRE',
        message: `Abonnement expiré depuis le ${new Date(tenant.ctx.abonnement.dateFin).toLocaleDateString('fr-FR')} : consultation seulement. Contactez votre fournisseur pour le renouveler.`,
      });
    }

    // Toute la suite de la requête s'exécute dans ce contexte :
    // les modèles filtrent automatiquement par organisation / boutique.
    return runWithTenant(req.tenant, () => next());
  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({
        success: false,
        message: 'Token invalide.',
      });
    }
    if (error.name === 'TokenExpiredError') {
      // ✅ Code dédié : le frontend renouvelle la session sans déconnecter
      return res.status(401).json({
        success: false,
        code: 'TOKEN_EXPIRED',
        message: 'Session expirée. Veuillez vous reconnecter.',
      });
    }

    logger.error("Erreur d'authentification:", error);
    res.status(500).json({
      success: false,
      message: "Erreur lors de l'authentification.",
    });
  }
};

// ============================================================
// Middleware de vérification de rôle
// ============================================================
const requireRole = (roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Utilisateur non authentifié.',
      });
    }

    // ✅ Le SUPER_ADMIN passe tous les contrôles de rôle
    if (req.user.role !== 'SUPER_ADMIN' && !roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Accès refusé. Rôle requis: ${roles.join(' ou ')}`,
      });
    }

    next();
  };
};

const requireAdmin = requireRole(['ADMIN']);
const requireSuperAdmin = requireRole(['SUPER_ADMIN']);

// Propriétaire de l'organisation (ADMIN + isOwner) ou SUPER_ADMIN
const requireOwner = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Utilisateur non authentifié.' });
  }
  if (req.user.role === 'SUPER_ADMIN' || (req.user.role === 'ADMIN' && req.user.isOwner)) {
    return next();
  }
  return res.status(403).json({
    success: false,
    message: "Accès réservé au propriétaire de l'organisation.",
  });
};
const requireAdminOrCommercial = requireRole(['ADMIN', 'COMMERCIAL']);
const requireAdminOrReparateur = requireRole(['ADMIN', 'REPARATEUR']);

const requireAdminOrSelf = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: 'Utilisateur non authentifié.',
    });
  }

  if (['ADMIN', 'SUPER_ADMIN'].includes(req.user.role) || req.user.id === req.params.id) {
    return next();
  }

  return res.status(403).json({
    success: false,
    message: 'Accès refusé.',
  });
};

// ============================================================
// ✅ EXPORTS
// ============================================================
module.exports = {
  requireAuth,
  estInactif,
  protect: requireAuth,
  auth: requireAuth,
  requireRole,
  requireAdmin,
  requireSuperAdmin,
  requireOwner,
  buildTenantContext,
  requireAdminOrCommercial,
  requireAdminOrReparateur,
  requireAdminOrSelf,
};