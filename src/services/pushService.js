const webpush = require('web-push');
const logger = require('../config/logger');
const { runAsSystem } = require('../config/tenantContext');
const PushSubscription = require('../models/PushSubscription');
const User = require('../models/User');
const Reparation = require('../models/Reparation');
const Boutique = require('../models/Boutique');
const { critereRetard, rappelPour, sansObservationApresRetard } = require('./retardService');

// ============================================================
// ✅ NOTIFICATIONS PUSH — rappel des réparations en retard
// ------------------------------------------------------------
// Reçues même application fermée (PC : navigateur en arrière-plan ; Android ;
// iPhone si Safiteck est ajouté à l'écran d'accueil).
// Clés VAPID dans .env (générer une fois : npx web-push generate-vapid-keys) :
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:contact@… ou https://…)
// Réglages facultatifs :
//   PUSH_RETARD=false            désactive le rappel
//   PUSH_RETARD_DEBUT=9          première heure (incluse)
//   PUSH_RETARD_FIN=18           dernière heure (18 h 00 incluse, rien après)
//   PUSH_RETARD_INTERVALLE=30    minutes entre deux rappels
//   PUSH_FUSEAU=Africa/Tunis
// ============================================================

const nombre = (v, def) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : def);
const reglages = () => ({
  debut: nombre(process.env.PUSH_RETARD_DEBUT, 9),
  fin: nombre(process.env.PUSH_RETARD_FIN, 18),
  intervalle: Math.max(5, nombre(process.env.PUSH_RETARD_INTERVALLE, 30)),
  fuseau: process.env.PUSH_FUSEAU || 'Africa/Tunis',
});

let configure = null;
/** true si les clés VAPID sont présentes (sinon les notifications push sont désactivées). */
const pushActif = () => {
  if (configure !== null) return configure;
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    configure = false;
    return configure;
  }
  try {
    webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:contact@safiteck.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    configure = true;
  } catch (e) {
    logger.error(`Notifications push : clés VAPID invalides (${e.message})`);
    configure = false;
  }
  return configure;
};

const clePublique = () => (pushActif() ? process.env.VAPID_PUBLIC_KEY : null);

/** Heure et minute locales (fuseau de la boutique). */
const heureLocale = (date, fuseau) => {
  const p = new Intl.DateTimeFormat('fr-FR', { timeZone: fuseau, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(date);
  const v = (t) => Number(p.find((x) => x.type === t)?.value || 0);
  return { h: v('hour'), m: v('minute') };
};

/** Dans la plage d'envoi ? de DEBUT h 00 à FIN h 00 inclus (rien la nuit). */
const dansPlage = (date = new Date(), r = reglages()) => {
  const { h, m } = heureLocale(date, r.fuseau);
  const minutes = h * 60 + m;
  return minutes >= r.debut * 60 && minutes <= r.fin * 60;
};

/** Envoie une notification ; supprime l'abonnement s'il n'existe plus chez le navigateur. */
const envoyer = async (sub, payload) => {
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload), { TTL: 20 * 60 });
    return true;
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) {
      await PushSubscription.deleteOne({ _id: sub._id });
    } else {
      logger.warn(`Notification push non envoyée (${e.statusCode || e.message})`);
    }
    return false;
  }
};

/** Nombre de réparations en retard SANS observation par boutique (toutes sociétés). */
const retardsParBoutique = async () => {
  const critere = await critereRetard();
  if (!critere) return new Map();
  const groupes = await Reparation.aggregate([
    { $match: { isDeleted: false, ...critere, ...sansObservationApresRetard() } },
    { $group: { _id: '$boutique', n: { $sum: 1 } } },
  ]);
  return new Map(groupes.map((g) => [String(g._id), g.n]));
};

/** Un tour de rappel : chaque abonné désigné dans Paramètres → Atelier (rappel des retards) et ayant des retards reçoit une notification. */
const rappelRetards = ({ forcer = false } = {}) => runAsSystem(async () => {
  if (!pushActif()) return { envoyees: 0, raison: 'désactivé' };
  if (!forcer && !dansPlage()) return { envoyees: 0, raison: 'hors plage' };

  const subs = await PushSubscription.find().lean();
  if (subs.length === 0) return { envoyees: 0 };

  const users = await User.find({
    _id: { $in: [...new Set(subs.map((s) => String(s.user)))] },
    isActive: { $ne: false },
    role: { $ne: 'SUPER_ADMIN' },
  }).select('role boutiques isOwner organisation').lean();
  if (users.length === 0) return { envoyees: 0 };

  const parBoutique = await retardsParBoutique();
  // Réglage de chaque boutique (Paramètres → Atelier) : employés choisis
  const retardsDe = new Map();
  for (const u of users) {
    const boutiques = u.isOwner
      ? (await Boutique.find({ organisation: u.organisation, isActive: true }).select('_id').lean()).map((b) => b._id)
      : (u.boutiques || []);
    const { boutiques: concernees } = await rappelPour(u, boutiques);
    retardsDe.set(String(u._id), concernees.reduce((t, b) => t + (parBoutique.get(String(b)) || 0), 0));
  }

  let envoyees = 0;
  for (const sub of subs) {
    const n = retardsDe.get(String(sub.user)) || 0;
    if (n === 0) continue;
    const ok = await envoyer(sub, {
      title: `⚠️ ${n} réparation${n > 1 ? 's' : ''} en retard`,
      body: 'Observation obligatoire : ouvrez Safiteck et écrivez pour chaque réparation pourquoi ce retard et quel est le problème.',
      url: '/',
      tag: 'safiteck-retards',
    });
    if (ok) {
      envoyees++;
      await PushSubscription.updateOne({ _id: sub._id }, { $set: { dernierEnvoi: new Date() } });
    }
  }
  return { envoyees };
});

/** Planifie le rappel aux heures rondes (9 h 00, 9 h 30, …, 18 h 00). */
const demarrerRappelsRetards = () => {
  if (process.env.NODE_ENV === 'test' || String(process.env.PUSH_RETARD).toLowerCase() === 'false') return;
  if (!pushActif()) {
    logger.info('🔕 Notifications push désactivées (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY absentes du .env)');
    return;
  }
  const { intervalle, debut, fin } = reglages();
  const pas = intervalle * 60 * 1000;
  const tourner = () => rappelRetards()
    .then((r) => { if (r.envoyees) logger.info(`🔔 Rappel retards : ${r.envoyees} notification(s) envoyée(s)`); })
    .catch((e) => logger.error(`Rappel retards : ${e.message}`));
  // Aligné sur l'horloge (ex. toutes les 30 min : à h 00 et h 30)
  const attente = pas - (Date.now() % pas) + 1000;
  setTimeout(() => { tourner(); setInterval(tourner, pas).unref(); }, attente).unref();
  logger.info(`🔔 Rappel des retards par notification : toutes les ${intervalle} min, de ${debut} h à ${fin} h`);
};

module.exports = { pushActif, clePublique, dansPlage, rappelRetards, demarrerRappelsRetards, envoyer };
