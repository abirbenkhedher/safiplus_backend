const User = require('../models/User');

// ============================================================
// ✅ Nouveautés : identifiants déjà lus par l'utilisateur (gardés sur son compte,
//    retrouvés sur tous ses appareils). La liste des nouveautés est dans le
//    frontend (src/utils/nouveautes.js).
// ============================================================
const MAX = 300;
const idValide = (x) => /^[a-z0-9-]{1,60}$/.test(String(x || ''));

// GET /api/auth/nouveautes → { vues: [ids] }
exports.lire = async (req, res) => {
  const u = await User.findById(req.user.id || req.user._id).select('+nouveautesVues').lean();
  res.json({ success: true, data: { vues: u?.nouveautesVues || [] } });
};

// POST /api/auth/nouveautes/vues { ids: [] }
exports.marquerVues = async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String))].filter(idValide).slice(0, 50);
  if (!ids.length) return res.status(400).json({ success: false, message: 'Aucune nouveauté' });
  const id = req.user.id || req.user._id;
  await User.updateOne({ _id: id }, { $addToSet: { nouveautesVues: { $each: ids } } });
  // Liste bornée : on garde les plus récentes
  const u = await User.findById(id).select('+nouveautesVues').lean();
  if ((u?.nouveautesVues || []).length > MAX) {
    await User.updateOne({ _id: id }, { $set: { nouveautesVues: u.nouveautesVues.slice(-MAX) } });
  }
  res.json({ success: true, data: { vues: (u?.nouveautesVues || []).slice(-MAX) } });
};
