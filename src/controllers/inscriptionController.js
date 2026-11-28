// ============================================================
// ✅ INSCRIPTION EN LIBRE-SERVICE (routes publiques)
// ------------------------------------------------------------
// POST /api/auth/inscription : crée organisation + boutique + propriétaire.
//   Validation manuelle (défaut, INSCRIPTION_VALIDATION=manuelle) : la demande attend
//     le super admin (prévenu par SMS) ; pas de session, kit et essai au moment de la validation.
//   Validation auto (INSCRIPTION_VALIDATION=auto) : essai de ESSAI_JOURS jours, kit de démarrage,
//     puis session ouverte directement (même réponse que /auth/login).
//
// Réglages (.env) :
//   INSCRIPTION_OUVERTE=false   ferme les inscriptions (défaut : ouvertes)
//   ESSAI_JOURS=14              durée de l'essai gratuit
//   ESSAI_MAX_UTILISATEURS=3    utilisateurs actifs pendant l'essai
// ============================================================
const Organisation = require('../models/Organisation');
const Boutique = require('../models/Boutique');
const User = require('../models/User');
const logger = require('../config/logger');
const { runAsSystem } = require('../config/tenantContext');
const { generateBoutiqueCode } = require('./boutiqueController');
const { installerKit } = require('../services/kitDemarrageService');
const { supprimerDonneesOrganisation } = require('../services/nettoyageOrganisation');
const { connecter } = require('./authController');
const validation = require('../services/validationInscriptionService');

const echapper = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const texte = (v, max) => String(v ?? '').trim().slice(0, max);

// ------------------------------------------------------------
// Identifiants : uniques sur toute la plateforme (la connexion ne demande pas la société)
// ------------------------------------------------------------
const FORMAT_IDENTIFIANT = /^[a-zA-Z0-9._-]{3,30}$/;

/** « Abir Ben Khedher » → « abir.ben.khedher » (format accepté pour un identifiant). */
const versIdentifiant = (s) => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '').slice(0, 30).replace(/\.+$/, '');

const identifiantPris = async (u) => !!(await User.exists({ username: { $regex: `^${echapper(u)}$`, $options: 'i' } }));

/** 3 identifiants libres proches de celui demandé (prénom.ville, prénom.nom, boutique, numéros...). */
const identifiantsLibres = async (demande, { prenom, nom, ville, boutique } = {}) => {
  const base = versIdentifiant(demande) || versIdentifiant(prenom) || 'boutique';
  const p = versIdentifiant(prenom) || base;
  const n = versIdentifiant(nom).replace(/\./g, '');
  const candidats = [
    ville && `${p}.${versIdentifiant(ville)}`,
    n && `${p}.${n}`,
    n && `${p[0]}.${n}`,
    boutique && versIdentifiant(boutique),
    boutique && `${p}.${versIdentifiant(boutique).split('.')[0]}`,
    ...Array.from({ length: 8 }, (_, i) => `${base}${i + 2}`),
    `${base}.${Math.floor(100 + Math.random() * 900)}`,
  ]
    .filter(Boolean)
    .map((c) => c.slice(0, 30).replace(/\.+$/, ''))
    .filter((c, i, t) => FORMAT_IDENTIFIANT.test(c) && c.toLowerCase() !== demande.toLowerCase() && t.indexOf(c) === i);

  const pris = await User.find({ username: { $in: candidats.map((c) => new RegExp(`^${echapper(c)}$`, 'i')) } })
    .select('username').lean();
  const prisSet = new Set(pris.map((x) => x.username.toLowerCase()));
  return candidats.filter((c) => !prisSet.has(c.toLowerCase())).slice(0, 3);
};

const inscriptionsOuvertes = () => String(process.env.INSCRIPTION_OUVERTE ?? 'true').toLowerCase() !== 'false';
const { joursEssai } = validation;

/** Contrôle des champs. Retourne { erreurs, data }. */
const valider = (body = {}) => {
  const data = {
    boutique: texte(body.boutique, 60),
    prenom: texte(body.prenom, 40),
    nom: texte(body.nom, 40),
    telephone: texte(body.telephone, 20).replace(/[\s.-]/g, ''),
    email: texte(body.email, 100).toLowerCase(),
    username: texte(body.username, 30),
    password: String(body.password ?? ''),
    ville: texte(body.ville, 60),
  };
  const erreurs = {};
  if (data.boutique.length < 2) erreurs.boutique = 'Nom de la boutique obligatoire';
  if (!data.prenom) erreurs.prenom = 'Prénom obligatoire';
  if (!data.nom) erreurs.nom = 'Nom obligatoire';
  if (!/^\+?\d{8,15}$/.test(data.telephone)) erreurs.telephone = 'Téléphone invalide (8 chiffres minimum)';
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(data.email)) erreurs.email = 'Email invalide';
  if (!FORMAT_IDENTIFIANT.test(data.username)) {
    erreurs.username = "Identifiant : 3 à 30 caractères (lettres, chiffres, . _ -), sans espace";
  }
  if (data.password.length < 8) erreurs.password = 'Mot de passe : 8 caractères minimum';
  else if (data.password.length > 100) erreurs.password = 'Mot de passe trop long';
  if (body.cgu !== true) erreurs.cgu = "Veuillez accepter les conditions générales d'utilisation";
  return { erreurs, data };
};

/** Nom d'organisation libre (unique) : « Ma boutique », sinon « Ma boutique (2) »... */
const nomOrganisationLibre = async (base) => {
  for (let i = 1; i < 50; i++) {
    const nom = i === 1 ? base : `${base} (${i})`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await Organisation.exists({ nom: { $regex: `^${echapper(nom)}$`, $options: 'i' } }))) return nom;
  }
  return `${base} (${Date.now().toString().slice(-6)})`;
};

// POST /api/auth/inscription
exports.inscription = async (req, res) => {
  if (!inscriptionsOuvertes()) {
    return res.status(403).json({ success: false, code: 'INSCRIPTION_FERMEE', message: 'Les inscriptions sont fermées pour le moment. Contactez-nous.' });
  }
  // Champ piège invisible : rempli uniquement par les robots
  if (texte(req.body?.siteWeb, 200)) {
    logger.warn(`Inscription refusée (robot) ip=${req.ip}`);
    return res.status(400).json({ success: false, message: 'Inscription refusée.' });
  }

  const { erreurs, data } = valider(req.body || {});
  if (Object.keys(erreurs).length) {
    return res.status(400).json({ success: false, code: 'VALIDATION', message: Object.values(erreurs)[0], erreurs });
  }

  let org = null;
  try {
    const result = await runAsSystem(async () => {
      if (await identifiantPris(data.username)) {
        return {
          status: 400,
          erreurs: { username: 'Cet identifiant est déjà pris, choisissez-en un autre' },
          suggestions: await identifiantsLibres(data.username, data),
        };
      }
      if (await User.exists({ email: data.email })) {
        return { status: 400, erreurs: { email: 'Un compte existe déjà avec cet email. Connectez-vous ou contactez-nous.' } };
      }

      const now = new Date();
      const manuelle = validation.validationManuelle();
      // En attente : l'essai démarre à la validation (dateFin posée à ce moment-là)
      const dateFin = manuelle ? null : validation.finEssai(now);
      org = await Organisation.create({
        nom: await nomOrganisationLibre(data.boutique),
        telephone: data.telephone,
        email: data.email,
        adresse: data.ville,
        maxBoutiques: 1,
        maxUtilisateurs: Math.max(1, Number(process.env.ESSAI_MAX_UTILISATEURS) || 3),
        modules: { atelier: true, commercial: true, achats: true },
        abonnement: {
          offre: 'essai',
          dateFin,
          note: 'Inscription en ligne',
          historique: [{
            date: now, offre: 'essai', dateFin,
            note: manuelle ? 'Inscription en ligne : demande en attente de validation' : `Inscription en ligne : essai de ${joursEssai()} jours`,
          }],
        },
        validation: manuelle ? { statut: 'en_attente' } : { statut: 'validee', le: now },
        origine: 'inscription',
        inscription: { date: now, ip: String(req.ip || ''), cguAccepteesLe: now },
        sms: { actif: false },
      });

      const shop = await Boutique.create({
        organisation: org._id,
        nom: data.boutique,
        code: await generateBoutiqueCode(data.boutique),
        adresse: data.ville,
        telephone: data.telephone,
      });

      const user = await User.create({
        username: data.username,
        password: data.password,
        firstName: data.prenom,
        lastName: data.nom,
        email: data.email,
        phone: data.telephone,
        role: 'ADMIN',
        isOwner: true,
        organisation: org._id,
        boutiques: [shop._id],
      });

      if (!manuelle) await installerKit(org._id);
      return { user, manuelle };
    });

    if (result.erreurs) {
      return res.status(result.status).json({
        success: false, code: 'VALIDATION', message: Object.values(result.erreurs)[0],
        erreurs: result.erreurs, suggestions: result.suggestions || [],
      });
    }

    logger.info(`🆕 Inscription en ligne${result.manuelle ? ' (en attente)' : ''} : ${org.nom} (${data.username}, ${data.telephone}, ${data.email}) ip=${req.ip}`);
    if (result.manuelle) {
      // Le super admin est prévenu ; la réponse n'attend pas l'envoi du SMS
      validation.alerterNouvelleDemande(org, data).catch(() => {});
      return res.status(201).json({
        success: true,
        message: 'Demande reçue ! Nous activons votre compte très vite et vous prévenons par SMS.',
        data: { enAttente: true, boutique: org.nom, identifiant: data.username, telephone: data.telephone },
      });
    }
    const session = await connecter(result.user, req);
    return res.status(201).json({ success: true, message: `Bienvenue ! Votre essai gratuit de ${joursEssai()} jours commence.`, data: session });
  } catch (error) {
    // Nettoyage complet en cas d'échec partiel
    if (org) await supprimerDonneesOrganisation(org._id, { avecOrganisation: true }).catch(() => {});
    logger.error('Erreur inscription:', error);
    const doublon = error.code === 11000;
    return res.status(doublon ? 400 : 500).json({
      success: false,
      message: doublon ? 'Identifiant ou email déjà utilisé.' : "Erreur lors de l'inscription. Réessayez ou contactez-nous.",
    });
  }
};

// GET /api/auth/inscription/identifiant?u=abir&prenom=&nom=&ville=&boutique=
// Disponibilité d'un identifiant (vérifiée pendant la saisie) + 3 propositions libres s'il est pris.
exports.identifiant = async (req, res) => {
  try {
    const u = texte(req.query.u, 30);
    if (!FORMAT_IDENTIFIANT.test(u)) {
      return res.json({ success: true, data: { valide: false, disponible: false, suggestions: [] } });
    }
    const infos = {
      prenom: texte(req.query.prenom, 40), nom: texte(req.query.nom, 40),
      ville: texte(req.query.ville, 60), boutique: texte(req.query.boutique, 60),
    };
    const data = await runAsSystem(async () => {
      const pris = await identifiantPris(u);
      return { valide: true, disponible: !pris, suggestions: pris ? await identifiantsLibres(u, infos) : [] };
    });
    return res.json({ success: true, data });
  } catch (error) {
    logger.error('Erreur vérification identifiant:', error);
    return res.status(500).json({ success: false, message: 'Vérification impossible' });
  }
};

// GET /api/auth/inscription/config : ce que la page publique doit afficher
exports.config = (req, res) => {
  res.json({ success: true, data: { inscriptionOuverte: inscriptionsOuvertes(), joursEssai: joursEssai(), validationManuelle: validation.validationManuelle() } });
};
