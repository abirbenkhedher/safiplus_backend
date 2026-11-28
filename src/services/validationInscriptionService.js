// ============================================================
// ✅ VALIDATION DES INSCRIPTIONS EN LIGNE PAR LE SUPER ADMIN
// ------------------------------------------------------------
// INSCRIPTION_VALIDATION=manuelle (défaut) | auto
//   manuelle : la société inscrite attend la validation du super admin
//              (connexion refusée, kit non installé, essai non démarré).
//   auto     : ancien comportement (essai immédiat).
// ALERTE_INSCRIPTION_TELEPHONE=22123456  : numéro du super admin prévenu par SMS
//                                          à chaque nouvelle demande (vide = pas de SMS)
// APP_PUBLIC_URL=https://app.safiteck.tn : lien envoyé au client dans le SMS d'activation
// DEMANDES_EXPIRATION_JOURS=30           : suppression des demandes en attente / refusées
// ============================================================
const Organisation = require('../models/Organisation');
const User = require('../models/User');
const logger = require('../config/logger');
const { runAsSystem } = require('../config/tenantContext');
const { finDeJournee } = require('../utils/abonnement');
const { installerKit } = require('./kitDemarrageService');
const { supprimerDonneesOrganisation } = require('./nettoyageOrganisation');
const { envoyerSMS } = require('./smsService');

const JOUR = 24 * 3600 * 1000;

const validationManuelle = () => String(process.env.INSCRIPTION_VALIDATION || 'manuelle').toLowerCase() !== 'auto';
const joursEssai = () => Math.max(1, Number(process.env.ESSAI_JOURS) || 14);
const joursExpiration = () => Math.max(1, Number(process.env.DEMANDES_EXPIRATION_JOURS) || 30);
const nomApp = () => process.env.APP_NAME || 'Safiteck';

/** Connexion refusée tant que la société n'est pas validée. Retourne { code, message } ou null. */
const refusAcces = (org) => {
  const statut = org?.validation?.statut;
  if (statut === 'en_attente') {
    return {
      code: 'COMPTE_EN_ATTENTE',
      message: 'Votre compte est en attente de validation. Nous vous contactons très vite pour l\'activer.',
    };
  }
  if (statut === 'refusee') {
    return {
      code: 'COMPTE_REFUSE',
      message: 'Votre demande d\'ouverture de compte n\'a pas été acceptée. Contactez-nous pour en savoir plus.',
    };
  }
  return null;
};

/** Date de fin d'un essai qui commence maintenant. */
const finEssai = (depuis = new Date()) => finDeJournee(new Date(depuis.getTime() + (joursEssai() - 1) * JOUR));

/** SMS au super admin : nouvelle demande. N'échoue jamais (n'empêche pas l'inscription). */
const alerterNouvelleDemande = async (org, { prenom, nom, telephone, ville }) => {
  const numero = process.env.ALERTE_INSCRIPTION_TELEPHONE;
  if (!numero) return { ok: false, erreur: 'ALERTE_INSCRIPTION_TELEPHONE non configuré' };
  const texte = `${nomApp()} - Nouvelle demande d'essai : ${org.nom}, ${prenom} ${nom}, ${telephone}${ville ? `, ${ville}` : ''}. A valider dans Sociétés.`;
  return envoyerSMS(numero, texte).catch((e) => ({ ok: false, erreur: e.message }));
};

/**
 * Valide une demande : installe le kit, démarre l'essai à partir d'aujourd'hui,
 * prévient le propriétaire par SMS. Retourne { org, sms } ou { erreur, status }.
 */
const validerDemande = async (orgId, parUserId) => runAsSystem(async () => {
  const org = await Organisation.findById(orgId);
  if (!org) return { status: 404, erreur: 'Organisation non trouvée' };
  if (org.validation?.statut === 'validee') return { status: 400, erreur: 'Cette société est déjà validée' };

  await installerKit(org._id); // idempotent

  const now = new Date();
  const dateFin = finEssai(now);
  org.set('validation', { statut: 'validee', le: now, par: parUserId || null, motif: '' });
  org.isActive = true;
  if (org.abonnement?.offre === 'essai' || !org.abonnement?.offre) {
    org.set('abonnement.offre', 'essai');
    org.set('abonnement.dateFin', dateFin);
    org.abonnement.historique.push({
      date: now, par: parUserId || null, offre: 'essai', dateFin,
      note: `Demande validée : essai de ${joursEssai()} jours`,
    });
  }
  await org.save();

  const owner = await User.findOne({ organisation: org._id, isOwner: true }).select('username firstName phone').lean();
  const tel = owner?.phone || org.telephone;
  let sms = { ok: false, erreur: 'Aucun téléphone' };
  // ✅ Message d'activation : envoyé par SMS, et rendu au backoffice pour l'envoyer soi-même (WhatsApp)
  const lien = process.env.APP_PUBLIC_URL || process.env.FRONTEND_URL || '';
  const texte = `${nomApp()} : bonjour ${owner?.firstName || ''}, votre compte est activé ! `
    + `Essai gratuit de ${joursEssai()} jours, jusqu'au ${dateFin.toLocaleDateString('fr-FR')}. Identifiant : ${owner?.username || ''}.${lien ? ` Connexion : ${lien}` : ''}`;
  if (tel) sms = await envoyerSMS(tel, texte).catch((e) => ({ ok: false, erreur: e.message }));
  logger.info(`✅ Demande validée : ${org.nom} (SMS client : ${sms.ok ? 'envoyé' : sms.erreur})`);
  return { org, sms, messageClient: { texte, telephone: tel || '' } };
});

/** Refuse une demande : la connexion reste refusée ; données supprimées après expiration. */
const refuserDemande = async (orgId, parUserId, motif = '') => runAsSystem(async () => {
  const org = await Organisation.findById(orgId);
  if (!org) return { status: 404, erreur: 'Organisation non trouvée' };
  if (org.validation?.statut !== 'en_attente') return { status: 400, erreur: 'Seule une demande en attente peut être refusée' };
  org.set('validation', { statut: 'refusee', le: new Date(), par: parUserId || null, motif: String(motif || '').trim().slice(0, 300) });
  await org.save();
  // Sessions éventuelles fermées (aucune normalement : la connexion est refusée en attente)
  await User.updateMany({ organisation: org._id }, { $unset: { refreshToken: 1 }, $set: { sessions: [] } });
  logger.info(`⛔ Demande refusée : ${org.nom}${org.validation.motif ? ` (${org.validation.motif})` : ''}`);
  return { org };
});

/** Supprime les demandes en attente ou refusées depuis plus de DEMANDES_EXPIRATION_JOURS jours. */
const purgerDemandesExpirees = async (maintenant = new Date()) => runAsSystem(async () => {
  const limite = new Date(maintenant.getTime() - joursExpiration() * JOUR);
  const orgs = await Organisation.find({
    origine: 'inscription',
    'validation.statut': { $in: ['en_attente', 'refusee'] },
    $or: [{ 'inscription.date': { $lt: limite } }, { 'inscription.date': null, createdAt: { $lt: limite } }],
  }).select('nom').lean();
  for (const o of orgs) {
    // eslint-disable-next-line no-await-in-loop
    await supprimerDonneesOrganisation(o._id, { avecOrganisation: true });
    logger.info(`🧹 Demande expirée supprimée : ${o.nom}`);
  }
  return orgs.length;
});

/** Purge quotidienne (désactivée pendant les tests). */
const demarrerPurgeDemandes = () => {
  if (process.env.NODE_ENV === 'test') return;
  const tourner = () => purgerDemandesExpirees().catch((e) => logger.error(`Purge des demandes : ${e.message}`));
  setTimeout(tourner, 60 * 1000).unref();
  setInterval(tourner, JOUR).unref();
};

module.exports = {
  validationManuelle, refusAcces, finEssai, joursEssai,
  alerterNouvelleDemande, validerDemande, refuserDemande, purgerDemandesExpirees, demarrerPurgeDemandes,
};
