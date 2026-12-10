const express = require('express');
const mongoose = require('mongoose');
const QRCode = require('qrcode');
const logger = require('../config/logger');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const SmsAppareil = require('../models/SmsAppareil');
const SmsMessage = require('../models/SmsMessage');
const Status = require('../models/Status');
const Reparation = require('../models/Reparation');
const sms = require('../services/smsService');
const { VARIABLES, EXEMPLE, DEFAUTS, normalizeStatus, modeleDuStatut, rendre, infosLongueur } = require('../utils/smsModeles');
const { identiteBoutique } = require('../services/identiteBoutique');

// ============================================================
// ✅ SMS DE LA BOUTIQUE (Paramètres → SMS) — option SMS de la société obligatoire
//
//  Administrateur :
//   GET    /api/sms/etat                  quota du mois + téléphones (voyant, batterie)
//   POST   /api/sms/telephones            lier un téléphone à la boutique active → QR code (remplace l'ancien)
//   DELETE /api/sms/telephones/:id        délier un téléphone
//   GET    /api/sms/messages              historique (statut, période, recherche, pages)
//   POST   /api/sms/messages/:id/renvoyer renvoyer un SMS en échec
//   GET    /api/sms/modeles               modèles par statut (+ variables)
//   PUT    /api/sms/modeles/:statusId     { actif, texte } (texte vide = texte par défaut)
//   POST   /api/sms/test                  { texte, telephone } : essai réel (variables d'exemple)
//  Permission « réparations » :
//   GET    /api/sms/reparations/:id       modèles prêts pour CETTE réparation (variables remplies)
//   POST   /api/sms/reparations/:id       { message } : SMS libre au client de la réparation
// ============================================================
const router = express.Router();

router.use(requireAuth);
// Société sans l'option : la fonction n'existe pas pour elle
router.use((req, res, next) => {
  if (req.tenant?.system) return res.status(400).json({ success: false, message: 'Choisissez une boutique.' });
  if (req.tenant?.modules?.sms !== true) {
    return res.status(403).json({ success: false, code: 'SMS_INACTIF', message: "Les SMS ne sont pas activés pour votre société. Contactez le support Safiteck." });
  }
  return next();
});

const gerer = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    logger.error(`SMS ${req.method} ${req.path} : ${error.message}`);
    res.status(error.statusCode || 500).json({ success: false, message: error.statusCode ? error.message : 'Erreur serveur' });
  }
};
const boutiqueActive = (req, res) => {
  const b = req.tenant?.boutique;
  if (!b) res.status(400).json({ success: false, code: 'BOUTIQUE_REQUIRED', message: "Choisissez une boutique (en haut de l'écran)." });
  return b;
};
const echapper = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Adresse que le téléphone appelle (API_PUBLIC_URL, sinon l'adresse de cette requête). */
const urlPasserelle = (req) => {
  const base = String(process.env.API_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '').replace(/\/api$/, '');
  return `${base}/api/sms-passerelle`;
};

const versTelephone = (a) => ({
  _id: a._id, nom: a.nom, boutique: a.boutique, connecte: SmsAppareil.estConnecte(a), dernierSignal: a.dernierSignal,
  batterie: a.batterie, enCharge: a.enCharge, reseau: a.reseau, modele: a.modele, versionApp: a.versionApp, createdAt: a.createdAt,
});

// ------------------------------------------------------------
// État : quota + téléphones
// ------------------------------------------------------------
router.get('/etat', requireAdmin, gerer(async (req, res) => {
  const Organisation = require('../models/Organisation');
  const [org, utilises, telephones] = await Promise.all([
    Organisation.findById(req.tenant.organisation).select('sms.quotaMensuel sms.passerelle').lean(),
    sms.smsDuMois(req.tenant.organisation),
    SmsAppareil.find({ actif: true }).populate('boutique', 'nom').sort({ createdAt: -1 }).lean(),
  ]);
  // passerelle : « plateforme » (envoi par Safiteck, aucun téléphone à lier) ou « telephone »
  const passerelle = org?.sms?.passerelle === 'textbee' ? 'plateforme' : 'telephone';
  res.json({ success: true, data: { passerelle, quota: org?.sms?.quotaMensuel || 0, utilises, telephones: passerelle === 'telephone' ? telephones.map(versTelephone) : [] } });
}));

// ------------------------------------------------------------
// Téléphones
// ------------------------------------------------------------
router.post('/telephones', requireAdmin, gerer(async (req, res) => {
  const boutique = boutiqueActive(req, res);
  if (!boutique) return;
  const Organisation = require('../models/Organisation');
  const org = await Organisation.findById(req.tenant.organisation).select('sms.passerelle').lean();
  if (org?.sms?.passerelle === 'textbee') {
    return res.status(400).json({ success: false, code: 'PASSERELLE_PLATEFORME', message: 'Vos SMS sont déjà envoyés par Safiteck : aucun téléphone à lier.' });
  }
  const nom = String(req.body?.nom || '').trim().slice(0, 60) || 'Téléphone SMS';
  // Un téléphone par boutique : le nouveau remplace l'ancien (l'ancien jeton ne marche plus)
  const remplaces = await SmsAppareil.updateMany({ boutique, actif: true }, { $set: { actif: false } }).exec();
  const { appareil, jeton } = await SmsAppareil.creer({ organisation: req.tenant.organisation, boutique, nom, creePar: req.user._id });
  const config = { safiteck: 'sms', v: 1, url: urlPasserelle(req), jeton };
  const qr = await QRCode.toDataURL(JSON.stringify(config), { width: 320, margin: 1, errorCorrectionLevel: 'M' });
  logger.info(`📱 Téléphone SMS lié : boutique ${boutique} par ${req.user.username}${remplaces.modifiedCount ? ' (ancien remplacé)' : ''}`);
  res.status(201).json({ success: true, data: { telephone: versTelephone(appareil.toObject()), config, qr, remplace: remplaces.modifiedCount > 0 } });
}));

router.delete('/telephones/:id', requireAdmin, gerer(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Téléphone introuvable' });
  const a = await SmsAppareil.findOneAndUpdate({ _id: req.params.id, actif: true }, { $set: { actif: false } }).exec();
  if (!a) return res.status(404).json({ success: false, message: 'Téléphone introuvable' });
  res.json({ success: true, message: 'Téléphone délié : il ne peut plus envoyer de SMS.' });
}));

// ------------------------------------------------------------
// Historique
// ------------------------------------------------------------
router.get('/messages', requireAdmin, gerer(async (req, res) => {
  const { statut, du, au, q } = req.query;
  const filtre = {};
  if (statut === 'en_cours') filtre.statut = { $in: ['en_attente', 'reserve'] };
  else if (statut === 'envoye') filtre.statut = { $in: ['envoye', 'delivre'] };
  else if (SmsMessage.STATUTS.includes(statut)) filtre.statut = statut;
  const jour = (s, fin) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? new Date(`${s}T${fin ? '23:59:59.999' : '00:00:00'}`) : null);
  if (jour(du) || jour(au)) filtre.createdAt = { ...(jour(du) ? { $gte: jour(du) } : {}), ...(jour(au, true) ? { $lte: jour(au, true) } : {}) };
  const texte = String(q || '').trim().slice(0, 60);
  if (texte) {
    const re = new RegExp(echapper(texte), 'i');
    filtre.$or = [{ telephone: re }, { clientNom: re }, { 'origine.numero': re }, { message: re }];
  }
  const limite = Math.min(100, Math.max(1, Number(req.query.limite) || 50));
  const page = Math.max(1, Number(req.query.page) || 1);
  const [data, total] = await Promise.all([
    SmsMessage.find(filtre).sort({ createdAt: -1 }).skip((page - 1) * limite).limit(limite)
      .populate('boutique', 'nom').populate('creePar', 'username firstName lastName').lean(),
    SmsMessage.countDocuments(filtre),
  ]);
  res.json({ success: true, data, total, page, pages: Math.max(1, Math.ceil(total / limite)) });
}));

router.post('/messages/:id/renvoyer', requireAdmin, gerer(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'SMS introuvable' });
  const ancien = await SmsMessage.findById(req.params.id).lean();
  if (!ancien) return res.status(404).json({ success: false, message: 'SMS introuvable' });
  if (ancien.statut !== 'echec') return res.status(400).json({ success: false, message: 'Seul un SMS en échec peut être renvoyé.' });
  const r = await sms.mettreEnFile({
    organisation: ancien.organisation, boutique: ancien.boutique, telephone: ancien.telephone, message: ancien.message,
    clientNom: ancien.clientNom, origine: ancien.origine, userId: req.user._id,
  });
  if (!r.sms) return res.status(400).json({ success: false, message: r.erreur });
  // Réparation : le renvoi apparaît dans son historique
  if (ancien.origine?.reparation) {
    await Reparation.updateOne({ _id: ancien.origine.reparation }, { $push: { smsEnvoyes: {
      statut: ancien.origine.statut || 'Renvoi', message: ancien.message, telephone: r.telephone, clientNom: ancien.clientNom,
      envoyePar: req.user._id, envoyeLe: new Date(), statutEnvoi: r.statut === 'en_attente' ? 'en_attente' : r.ok ? 'succes' : 'echec', sms: r.sms._id,
    } } }).exec();
  }
  res.json({ success: true, message: r.statut === 'en_attente' ? 'SMS remis en file : il part dans quelques secondes.' : r.ok ? 'SMS renvoyé.' : `Échec : ${r.erreur}`, data: r.sms });
}));

// ------------------------------------------------------------
// Modèles par statut
// ------------------------------------------------------------
router.get('/modeles', requireAdmin, gerer(async (req, res) => {
  const statuts = await Status.find().sort({ order: 1, label: 1 }).lean();
  res.json({
    success: true,
    data: {
      statuts: statuts.map((s) => ({ _id: s._id, label: s.label, color: s.color, ...modeleDuStatut(s), choix: typeof s.sms?.actif === 'boolean' ? s.sms.actif : null })),
      variables: VARIABLES.map(([cle, libelle, exemple]) => ({ cle, libelle, exemple })),
    },
  });
}));

router.put('/modeles/:statusId', requireAdmin, gerer(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.statusId)) return res.status(404).json({ success: false, message: 'Statut introuvable' });
  const status = await Status.findById(req.params.statusId).lean();
  if (!status) return res.status(404).json({ success: false, message: 'Statut introuvable' });
  const set = {};
  if (req.body?.actif === null || typeof req.body?.actif === 'boolean') set['sms.actif'] = req.body.actif;
  if (req.body?.texte !== undefined) {
    const texte = String(req.body.texte || '').trim();
    if (texte.length > 640) return res.status(400).json({ success: false, message: 'Message trop long (640 caractères au plus, soit 4 SMS).' });
    const inconnues = [...texte.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]).filter((k) => !VARIABLES.some(([c]) => c === k));
    if (inconnues.length) return res.status(400).json({ success: false, message: `Variable inconnue : {${inconnues[0]}}` });
    // Identique au texte par défaut : on garde « par défaut » (suivra les améliorations futures)
    set['sms.texte'] = texte === (DEFAUTS[normalizeStatus(status.label)] || '') ? '' : texte;
  }
  if (!Object.keys(set).length) return res.status(400).json({ success: false, message: 'Rien à modifier' });
  if (set['sms.actif'] === true && !modeleDuStatut({ label: status.label, sms: { ...status.sms, texte: set['sms.texte'] ?? status.sms?.texte } }).texte) {
    return res.status(400).json({ success: false, message: 'Écrivez le message avant d\'activer le SMS pour ce statut.' });
  }
  await Status.updateOne({ _id: status._id }, { $set: set }).exec();
  const maj = await Status.findById(status._id).lean();
  res.json({ success: true, message: 'Modèle enregistré', data: { _id: maj._id, label: maj.label, color: maj.color, ...modeleDuStatut(maj), choix: typeof maj.sms?.actif === 'boolean' ? maj.sms.actif : null } });
}));

router.post('/test', requireAdmin, gerer(async (req, res) => {
  const boutique = boutiqueActive(req, res);
  if (!boutique) return;
  const texte = String(req.body?.texte || '').trim();
  if (!texte) return res.status(400).json({ success: false, message: 'Message vide' });
  const id = await identiteBoutique({ boutique, organisation: req.tenant.organisation });
  const message = rendre(texte, { ...EXEMPLE, boutique: id.nom || EXEMPLE.boutique, telephone_boutique: String(id.telephone || '').split('\n')[0] || EXEMPLE.telephone_boutique });
  const r = await sms.mettreEnFile({
    organisation: req.tenant.organisation, boutique, telephone: req.body?.telephone, message,
    clientNom: 'Essai', origine: { type: 'test' }, userId: req.user._id,
  });
  if (!r.sms) return res.status(400).json({ success: false, message: r.erreur });
  res.json({
    success: true,
    message: r.statut === 'en_attente' ? 'SMS d\'essai en file : il part dans quelques secondes.' : r.ok ? 'SMS d\'essai envoyé.' : `Échec : ${r.erreur}`,
    data: { message, ...infosLongueur(message) },
  });
}));

// ------------------------------------------------------------
// SMS libre au client d'une réparation
// ------------------------------------------------------------
const chargerReparation = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(404).json({ success: false, message: 'Réparation introuvable' }); return null; }
  const rep = await Reparation.findById(req.params.id).populate('client', 'nom phone').exec();
  if (!rep) res.status(404).json({ success: false, message: 'Réparation introuvable' });
  return rep;
};

router.get('/reparations/:id', requirePermission('reparations'), gerer(async (req, res) => {
  const rep = await chargerReparation(req, res);
  if (!rep) return;
  const [vars, statuts] = await Promise.all([sms.variablesReparation(rep), Status.find().sort({ order: 1, label: 1 }).lean()]);
  const modeles = statuts.map((s) => ({ statusId: s._id, label: s.label, ...modeleDuStatut(s) }))
    .filter((m) => m.actif)
    .map((m) => ({ statusId: m.statusId, label: m.label, message: rendre(m.texte, vars), actuel: String(m.statusId) === String(rep.status) }));
  res.json({
    success: true,
    data: { telephone: rep.client?.phone || '', numeroValide: !sms.isDefaultPhone(rep.client?.phone), client: rep.client?.nom || '', modeles },
  });
}));

router.post('/reparations/:id', requirePermission('reparations'), gerer(async (req, res) => {
  const rep = await chargerReparation(req, res);
  if (!rep) return;
  const message = String(req.body?.message || '').trim();
  if (!message) return res.status(400).json({ success: false, message: 'Message vide' });
  if (message.length > 640) return res.status(400).json({ success: false, message: 'Message trop long (640 caractères au plus).' });
  const info = await sms.envoyerPourReparation(rep, message, { statut: 'Message', userId: req.user._id, type: 'manuel' });
  if (!info.skip) {
    rep.smsEnvoyes = [...(rep.smsEnvoyes || []), info];
    await rep.save();
  }
  const ok = !info.skip && info.statutEnvoi !== 'echec';
  res.status(ok ? 200 : 400).json({
    success: ok,
    message: info.statutEnvoi === 'en_attente' ? 'SMS en cours d\'envoi.' : ok ? 'SMS envoyé.' : `SMS non envoyé : ${info.erreur}`,
    data: info,
  });
}));

module.exports = router;
