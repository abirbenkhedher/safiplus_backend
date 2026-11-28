const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const PushSubscription = require('../models/PushSubscription');
const { clePublique } = require('../services/pushService');

// ============================================================
// ✅ Notifications push : clé publique + abonnement du navigateur
// ============================================================

// Clé publique VAPID (null = notifications push non configurées sur le serveur)
router.get('/cle-publique', requireAuth, (req, res) => {
  res.json({ success: true, data: { cle: clePublique() } });
});

const valide = (b) => b && typeof b.endpoint === 'string' && /^https:\/\//.test(b.endpoint)
  && b.endpoint.length < 1000 && b.keys && typeof b.keys.p256dh === 'string' && typeof b.keys.auth === 'string'
  && b.keys.p256dh.length < 200 && b.keys.auth.length < 100;

// Enregistre (ou rattache à l'utilisateur connecté) l'abonnement de ce navigateur
router.post('/abonnement', requireAuth, async (req, res, next) => {
  try {
    if (!valide(req.body)) return res.status(400).json({ success: false, message: 'Abonnement invalide' });
    const { endpoint, keys } = req.body;
    await PushSubscription.updateOne(
      { endpoint },
      { $set: { user: req.user._id, keys: { p256dh: keys.p256dh, auth: keys.auth }, userAgent: String(req.get('user-agent') || '').slice(0, 300) } },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (e) { next(e); }
});

// Retire l'abonnement de ce navigateur (seulement s'il appartient à l'utilisateur connecté)
router.delete('/abonnement', requireAuth, async (req, res, next) => {
  try {
    const endpoint = String(req.body?.endpoint || '');
    if (endpoint) await PushSubscription.deleteOne({ endpoint, user: req.user._id });
    res.json({ success: true });
  } catch (e) { next(e); }
});

module.exports = router;
