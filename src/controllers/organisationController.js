const mongoose = require('mongoose');
const Organisation = require('../models/Organisation');
const Boutique = require('../models/Boutique');
const User = require('../models/User');
const logger = require('../config/logger');
const { generateBoutiqueCode } = require('./boutiqueController');
const { etatAbonnement, finDeJournee, OFFRES } = require('../utils/abonnement');

/** Applique { offre, dateFin (AAAA-MM-JJ ou null), note } et l'historise. Retourne un message d'erreur ou null. */
/** Modules envoyés par le backoffice (booléens seulement ; absent = valeur actuelle, sinon actif). */
const modulesDepuis = (body, actuels = {}) => {
  const { MODULES } = require('../middleware/modules');
  return Object.fromEntries(MODULES.map((m) => [m, typeof body?.[m] === 'boolean' ? body[m] : actuels?.[m] !== false]));
};

/** Option SMS envoyée par le backoffice : { smsActif, smsFacturation, smsQuotaMensuel, smsPasserelle }. Retourne une erreur ou null. */
const appliquerSms = (org, body = {}) => {
  if (typeof body.smsActif === 'boolean') org.set('sms.actif', body.smsActif);
  if (body.smsFacturation !== undefined) {
    if (!['payant', 'offert'].includes(body.smsFacturation)) return 'Facturation SMS inconnue';
    org.set('sms.facturation', body.smsFacturation);
  }
  if (body.smsQuotaMensuel !== undefined) {
    const q = Number(body.smsQuotaMensuel);
    if (!Number.isInteger(q) || q < 0) return 'Quota SMS : nombre entier positif (0 = illimité)';
    org.set('sms.quotaMensuel', q);
  }
  if (body.smsPasserelle !== undefined) {
    if (!['telephone', 'textbee'].includes(body.smsPasserelle)) return 'Passerelle SMS inconnue';
    org.set('sms.passerelle', body.smsPasserelle);
  }
  return null;
};

/** Utilisation des SMS par société : mois en cours + téléphones (backoffice). */
const usageSms = (ids) => require('../config/tenantContext').runAsSystem(async () => {
  const SmsMessage = require('../models/SmsMessage');
  const SmsAppareil = require('../models/SmsAppareil');
  const debut = new Date(); debut.setDate(1); debut.setHours(0, 0, 0, 0);
  const [messages, appareils] = await Promise.all([
    SmsMessage.aggregate([
      { $match: { organisation: { $in: ids }, createdAt: { $gte: debut } } },
      { $group: { _id: { org: '$organisation', statut: '$statut' }, n: { $sum: 1 }, parties: { $sum: '$parties' } } },
    ]),
    SmsAppareil.find({ organisation: { $in: ids }, actif: true }).select('organisation boutique nom dernierSignal batterie').lean(),
  ]);
  const parOrg = {};
  const de = (id) => (parOrg[String(id)] ||= { envoyes: 0, enAttente: 0, echecs: 0, parties: 0, telephones: 0, telephonesConnectes: 0 });
  for (const m of messages) {
    const u = de(m._id.org);
    if (['envoye', 'delivre'].includes(m._id.statut)) { u.envoyes += m.n; u.parties += m.parties; }
    else if (m._id.statut === 'echec') u.echecs += m.n;
    else u.enAttente += m.n;
  }
  for (const a of appareils) {
    const u = de(a.organisation);
    u.telephones += 1;
    if (SmsAppareil.estConnecte(a)) u.telephonesConnectes += 1;
  }
  return parOrg;
});

const appliquerAbonnement = (org, ab, userId) => {
  const actuel = org.abonnement || {};
  const offre = ab.offre !== undefined ? ab.offre : actuel.offre;
  if (offre && !OFFRES[offre]) return 'Offre inconnue';
  let dateFin = actuel.dateFin || null;
  if (ab.dateFin !== undefined) {
    dateFin = ab.dateFin ? finDeJournee(ab.dateFin) : null;
    if (ab.dateFin && !dateFin) return 'Date de fin invalide';
  }
  const note = ab.note !== undefined ? String(ab.note || '').trim() : (actuel.note || '');
  const change = offre !== actuel.offre || String(dateFin || '') !== String(actuel.dateFin || '') || note !== (actuel.note || '');
  if (!change && org.abonnement?.offre) return null;
  org.set('abonnement.offre', offre || 'atelier_commerce');
  org.set('abonnement.dateFin', dateFin);
  org.set('abonnement.note', note);
  org.abonnement.historique.push({ date: new Date(), par: userId, offre: offre || 'atelier_commerce', dateFin, note });
  return null;
};

// ============================================================
// ✅ ORGANISATIONS — réservé au SUPER_ADMIN
// ============================================================

// GET /api/organisations
exports.getAll = async (req, res) => {
  try {
    const orgs = await Organisation.find().sort({ createdAt: -1 }).lean();
    const ids = orgs.map((o) => o._id);

    const [boutiques, owners, usersCount, sms] = await Promise.all([
      Boutique.find({ organisation: { $in: ids } }).select('organisation nom code isActive').lean(),
      User.find({ organisation: { $in: ids }, isOwner: true })
        .select('organisation username firstName lastName email phone isActive')
        .lean(),
      User.aggregate([
        { $match: { organisation: { $in: ids } } },
        { $group: { _id: '$organisation', count: { $sum: 1 } } },
      ]),
      usageSms(ids),
    ]);

    const data = orgs.map((o) => {
      const id = String(o._id);
      return {
        ...o,
        etatAbonnement: etatAbonnement(o),
        boutiques: boutiques.filter((b) => String(b.organisation) === id),
        owners: owners.filter((u) => String(u.organisation) === id),
        usersCount: usersCount.find((u) => String(u._id) === id)?.count || 0,
        smsUsage: sms[id] || { envoyes: 0, enAttente: 0, echecs: 0, parties: 0, telephones: 0, telephonesConnectes: 0 },
      };
    });

    res.json({ success: true, data });
  } catch (error) {
    logger.error('Erreur getAll organisations:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la récupération' });
  }
};

// GET /api/organisations/:id
exports.getOne = async (req, res) => {
  try {
    const org = await Organisation.findById(req.params.id).lean();
    if (!org) return res.status(404).json({ success: false, message: 'Organisation non trouvée' });

    const [boutiques, users] = await Promise.all([
      Boutique.find({ organisation: org._id }).sort({ nom: 1 }).lean(),
      User.find({ organisation: org._id })
        .select('username firstName lastName email phone role isOwner isActive boutiques')
        .lean(),
    ]);

    res.json({ success: true, data: { ...org, etatAbonnement: etatAbonnement(org), boutiques, users } });
  } catch (error) {
    logger.error('Erreur getOne organisation:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};

// POST /api/organisations
// body: { nom, telephone, email, adresse, maxBoutiques,
//         boutique: { nom, code, adresse, telephone },
//         owner: { username, password, firstName, lastName, email, phone } }
exports.create = async (req, res) => {
  const { nom, telephone, email, adresse, maxBoutiques, boutique = {}, owner = {} } = req.body || {};

  if (!nom || !owner.username || !owner.password || !owner.firstName || !owner.lastName) {
    return res.status(400).json({
      success: false,
      message: "Nom de l'organisation et compte propriétaire (identifiant, mot de passe, prénom, nom) obligatoires",
    });
  }

  let org = null;
  let shop = null;
  try {
    const usernameEscaped = String(owner.username).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const existingUser = await User.findOne({
      username: { $regex: `^${usernameEscaped}$`, $options: 'i' },
    });
    if (existingUser) {
      return res.status(400).json({ success: false, message: "Ce nom d'utilisateur est déjà utilisé" });
    }

    org = new Organisation({
      nom, telephone, email, adresse, maxBoutiques,
      maxUtilisateurs: req.body?.maxUtilisateurs || 0,
      // ✅ Formule : modules Atelier / Ventes / Achats (défaut : tous)
      modules: { ...modulesDepuis(req.body?.modules), copiesInternes: req.body?.modules?.copiesInternes === true },
    });
    // ✅ Option SMS : inactive sauf si le super admin la coche à la création
    const errSms = appliquerSms(org, req.body || {});
    if (errSms) { org = null; return res.status(400).json({ success: false, message: errSms }); }
    if (!org.modules.atelier && !org.modules.commercial) {
      org = null;
      return res.status(400).json({ success: false, message: 'Activez au moins le module Atelier ou le module Ventes' });
    }
    if (req.body?.abonnement) {
      const err = appliquerAbonnement(org, req.body.abonnement, req.user.id);
      if (err) { org = null; return res.status(400).json({ success: false, message: err }); }
    }
    await org.save();

    const boutiqueNom = boutique.nom || nom;
    shop = await Boutique.create({
      organisation: org._id,
      nom: boutiqueNom,
      code: boutique.code || (await generateBoutiqueCode(boutiqueNom)),
      adresse: boutique.adresse || adresse || '',
      telephone: boutique.telephone || telephone || '',
    });

    const user = await User.create({
      username: owner.username,
      password: owner.password,
      firstName: owner.firstName,
      lastName: owner.lastName,
      email: owner.email || undefined,
      phone: owner.phone || '',
      role: 'ADMIN',
      isOwner: true,
      organisation: org._id,
      boutiques: [shop._id],
    });

    logger.info(`Organisation créée: ${org.nom} (propriétaire ${user.username}) par ${req.user.username}`);

    res.status(201).json({
      success: true,
      message: 'Organisation créée avec succès',
      data: { organisation: org, boutique: shop, owner: { _id: user._id, username: user.username } },
    });
  } catch (error) {
    // Nettoyage en cas d'échec partiel
    if (shop) await Boutique.deleteOne({ _id: shop._id }).catch(() => {});
    if (org) await Organisation.deleteOne({ _id: org._id }).catch(() => {});
    logger.error('Erreur create organisation:', error);
    const message = error.code === 11000 ? 'Nom ou code déjà utilisé' : error.message;
    res.status(400).json({ success: false, message });
  }
};

// PUT /api/organisations/:id
exports.update = async (req, res) => {
  try {
    const org = await Organisation.findById(req.params.id);
    if (!org) return res.status(404).json({ success: false, message: 'Organisation non trouvée' });

    const fields = ['nom', 'telephone', 'email', 'adresse', 'maxBoutiques', 'maxUtilisateurs', 'isActive'];
    for (const f of fields) {
      if (req.body[f] !== undefined) org[f] = req.body[f];
    }
    // ✅ Option SMS (abonnement) : actif, offert / payant, quota mensuel
    const errSms = appliquerSms(org, req.body);
    if (errSms) return res.status(400).json({ success: false, message: errSms });
    // ✅ Abonnement : offre / date de fin / note, chaque changement est historisé
    const ab = req.body.abonnement;
    if (ab && typeof ab === 'object') {
      const err = appliquerAbonnement(org, ab, req.user.id);
      if (err) return res.status(400).json({ success: false, message: err });
    }
    // ✅ Modules souscrits (super admin)
    if (req.body.modules && typeof req.body.modules === 'object') {
      const m = { ...require('../middleware/modules').modulesOf(org), ...modulesDepuis(req.body.modules, org.modules) };
      if (!m.atelier && !m.commercial) return res.status(400).json({ success: false, message: 'Activez au moins le module Atelier ou le module Ventes' });
      delete m.copiesInternes; // calculé par modulesOf : la case est enregistrée telle quelle ci-dessous
      Object.entries(m).forEach(([k, v]) => org.set(`modules.${k}`, v));
      if (typeof req.body.modules.copiesInternes === 'boolean') org.set('modules.copiesInternes', req.body.modules.copiesInternes);
    }
    await org.save();

    res.json({ success: true, message: 'Organisation modifiée', data: org });
  } catch (error) {
    logger.error('Erreur update organisation:', error);
    const message = error.code === 11000 ? 'Ce nom est déjà utilisé' : error.message;
    res.status(400).json({ success: false, message });
  }
};

// PATCH /api/organisations/:id/status
exports.toggleStatus = async (req, res) => {
  try {
    const org = await Organisation.findById(req.params.id);
    if (!org) return res.status(404).json({ success: false, message: 'Organisation non trouvée' });

    org.isActive = !org.isActive;
    await org.save();

    res.json({
      success: true,
      message: `Organisation ${org.isActive ? 'activée' : 'désactivée'}`,
      data: { _id: org._id, isActive: org.isActive },
    });
  } catch (error) {
    logger.error('Erreur toggleStatus organisation:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};

// POST /api/organisations/:id/owners — ajouter un propriétaire
exports.addOwner = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID invalide' });
    }
    const org = await Organisation.findById(req.params.id);
    if (!org) return res.status(404).json({ success: false, message: 'Organisation non trouvée' });

    const { username, password, firstName, lastName, email, phone } = req.body || {};
    const existing = await User.findOne({ username });
    if (existing) return res.status(400).json({ success: false, message: "Nom d'utilisateur déjà utilisé" });

    const user = await User.create({
      username, password, firstName, lastName,
      email: email || undefined,
      phone: phone || '',
      role: 'ADMIN',
      isOwner: true,
      organisation: org._id,
    });

    res.status(201).json({ success: true, message: 'Propriétaire ajouté', data: { _id: user._id, username } });
  } catch (error) {
    logger.error('Erreur addOwner:', error);
    res.status(400).json({ success: false, message: error.message });
  }
};

// ============================================================
// ✅ INSCRIPTIONS EN LIGNE : validation par le super admin
// ============================================================
const validationInscription = require('../services/validationInscriptionService');

// GET /api/organisations/demandes/compte
exports.compterDemandes = async (req, res) => {
  try {
    const enAttente = await Organisation.countDocuments({ 'validation.statut': 'en_attente' });
    res.json({ success: true, data: { enAttente } });
  } catch (error) {
    logger.error('Erreur compterDemandes:', error);
    res.status(500).json({ success: false, message: 'Erreur' });
  }
};

// POST /api/organisations/:id/valider
exports.valider = async (req, res) => {
  try {
    const r = await validationInscription.validerDemande(req.params.id, req.user.id);
    if (r.erreur) return res.status(r.status || 400).json({ success: false, message: r.erreur });
    const message = r.sms.ok
      ? 'Société validée : essai démarré, le client a été prévenu par SMS.'
      : `Société validée : essai démarré. SMS au client non envoyé (${r.sms.erreur}) : prévenez-le par téléphone.`;
    res.json({ success: true, message, data: { _id: r.org._id, validation: r.org.validation, abonnement: r.org.abonnement, smsEnvoye: r.sms.ok, messageClient: r.messageClient } });
  } catch (error) {
    logger.error('Erreur validation société:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la validation' });
  }
};

// POST /api/organisations/:id/refuser  body: { motif }
exports.refuser = async (req, res) => {
  try {
    const r = await validationInscription.refuserDemande(req.params.id, req.user.id, req.body?.motif);
    if (r.erreur) return res.status(r.status || 400).json({ success: false, message: r.erreur });
    res.json({ success: true, message: 'Demande refusée. Elle sera supprimée automatiquement dans 30 jours.', data: { _id: r.org._id, validation: r.org.validation } });
  } catch (error) {
    logger.error('Erreur refus société:', error);
    res.status(500).json({ success: false, message: 'Erreur lors du refus' });
  }
};
