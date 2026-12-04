const User = require('../models/User');

// ============================================================
// ✅ Colonnes affichées des tableaux : réglage PAR UTILISATEUR, retrouvé sur
//    tous ses appareils. Stocké comme « colonnes masquées » : une colonne ajoutée
//    plus tard dans l'application s'affiche donc par défaut.
// ============================================================
const MAX_TABLEAUX = 200;
const MAX_COLONNES = 60;
/** Clé de tableau sûre pour une Map Mongo (pas de « . » ni « $ »). */
const cle = (id) => String(id || '').trim().slice(0, 100).replace(/[^a-zA-Z0-9_\-:/?=]/g, '_').replace(/[.$]/g, '_');

// GET /api/auth/colonnes → { tableId: [colonnes masquées] }
exports.lire = async (req, res) => {
  const u = await User.findById(req.user.id || req.user._id).select('+colonnesMasquees').lean();
  res.json({ success: true, data: u?.colonnesMasquees || {} });
};

// PUT /api/auth/colonnes { tableau, masquees: [] } — [] = affichage d'origine
exports.enregistrer = async (req, res) => {
  const k = cle(req.body.tableau);
  if (!k) return res.status(400).json({ success: false, message: 'Tableau manquant' });
  const masquees = [...new Set((Array.isArray(req.body.masquees) ? req.body.masquees : [])
    .map((c) => String(c).trim().slice(0, 80)).filter(Boolean))].slice(0, MAX_COLONNES);
  const id = req.user.id || req.user._id;
  if (masquees.length) {
    const u = await User.findById(id).select('+colonnesMasquees').lean();
    const nb = Object.keys(u?.colonnesMasquees || {}).length;
    if (nb >= MAX_TABLEAUX && !(u.colonnesMasquees || {})[k]) {
      return res.status(400).json({ success: false, message: 'Trop de tableaux personnalisés' });
    }
    await User.updateOne({ _id: id }, { $set: { [`colonnesMasquees.${k}`]: masquees } });
  } else {
    await User.updateOne({ _id: id }, { $unset: { [`colonnesMasquees.${k}`]: 1 } });
  }
  res.json({ success: true, data: { tableau: k, masquees } });
};
