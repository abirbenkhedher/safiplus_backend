const User = require('../models/User');

// ============================================================
// ✅ Langue de l'interface (français / arabe / anglais) : réglage PAR UTILISATEUR,
//    retrouvé sur tous ses appareils à la connexion.
// ============================================================
const LANGUES = ['fr', 'ar', 'en'];

// PUT /api/auth/langue { langue: 'fr' | 'ar' | 'en' }
exports.enregistrer = async (req, res) => {
  const langue = String(req.body?.langue || '').trim();
  if (!LANGUES.includes(langue)) {
    return res.status(400).json({ success: false, message: 'Langue inconnue (fr, ar ou en)' });
  }
  await User.updateOne({ _id: req.user.id || req.user._id }, { $set: { langue } });
  res.json({ success: true, data: { langue } });
};
