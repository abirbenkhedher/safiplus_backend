const express = require('express');
const logger = require('../config/logger');
const { systemContext } = require('../config/tenantContext');
const SmsAppareil = require('../models/SmsAppareil');
const Organisation = require('../models/Organisation');
const Boutique = require('../models/Boutique');
const sms = require('../services/smsService');

// ============================================================
// ✅ API DU TÉLÉPHONE SMS (appli Android « Safiteck SMS »)
//
//  Authentification : Authorization: Bearer <jeton du téléphone> (QR code), jamais un compte utilisateur.
//  Un téléphone ne voit QUE les SMS de sa boutique.
//
//  POST /api/sms-passerelle/signal       { batterie, enCharge, reseau, modele, versionApp }
//  POST /api/sms-passerelle/a-envoyer    { max, ...signal }  → { data: [{ id, telephone, message, parties }] }
//  POST /api/sms-passerelle/resultats    { resultats: [{ id, statut: envoye|delivre|echec, erreur }] }
//
//  Réponses d'arrêt (le téléphone affiche le motif et cesse d'envoyer) :
//   401 JETON_INVALIDE  : téléphone supprimé, désactivé ou jeton faux → re-scanner un QR code
//   403 SMS_INACTIF     : option SMS coupée pour la société, ou société / boutique désactivée
// ============================================================
const router = express.Router();

router.use(systemContext);

const authAppareil = async (req, res, next) => {
  try {
    const m = /^Bearer\s+(sms_[a-f0-9]{64})$/.exec(String(req.headers.authorization || '').trim());
    const appareil = m
      ? await SmsAppareil.findOne({ jetonEmpreinte: SmsAppareil.empreinte(m[1]), actif: true }).lean()
      : null;
    if (!appareil) {
      return res.status(401).json({ success: false, code: 'JETON_INVALIDE', message: 'Téléphone non reconnu : scannez à nouveau le QR code dans Safiteck.' });
    }
    const [org, boutique] = await Promise.all([
      Organisation.findById(appareil.organisation).select('isActive sms.actif').lean(),
      Boutique.findById(appareil.boutique).select('isActive nom').lean(),
    ]);
    if (!org?.isActive || !org?.sms?.actif || !boutique?.isActive) {
      return res.status(403).json({ success: false, code: 'SMS_INACTIF', message: 'Les SMS ne sont pas actifs pour cette boutique.' });
    }
    req.appareil = appareil;
    req.boutiqueNom = boutique.nom;
    return next();
  } catch (error) {
    logger.error(`Passerelle SMS (auth) : ${error.message}`);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
};

router.use(authAppareil);

const gerer = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    logger.error(`Passerelle SMS ${req.path} : ${error.message}`);
    res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
};

router.post('/signal', gerer(async (req, res) => {
  await sms.enregistrerSignal(req.appareil, req.body || {});
  res.json({ success: true, data: { boutique: req.boutiqueNom, nom: req.appareil.nom } });
}));

router.post('/a-envoyer', gerer(async (req, res) => {
  await sms.enregistrerSignal(req.appareil, req.body || {});
  const data = await sms.prendreAEnvoyer(req.appareil, req.body?.max);
  res.json({ success: true, data });
}));

router.post('/resultats', gerer(async (req, res) => {
  await sms.enregistrerSignal(req.appareil, {});
  const n = await sms.enregistrerResultats(req.appareil, req.body?.resultats);
  res.json({ success: true, data: { misAJour: n } });
}));

module.exports = router;
