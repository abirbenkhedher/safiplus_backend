const Counter = require('../models/Counter');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ CODE-BARRES GÉNÉRÉ (§2.2 lot 3) : EAN-13 « interne »
//   200 + numéro sur 9 chiffres + clé de contrôle (ex. 2000000000015).
//   Les codes qui commencent par 2 sont réservés à l'usage interne d'un magasin :
//   ils ne peuvent pas entrer en conflit avec les codes des fabricants.
//   Compteur commun à la société ; un numéro déjà utilisé (code saisi à la main) est sauté.
// ============================================================
const PREFIXE = '200';

/** Clé de contrôle EAN-13 de 12 chiffres. */
const cleEan13 = (douze) => {
  const s = String(douze).split('').reduce((t, c, i) => t + Number(c) * (i % 2 ? 3 : 1), 0);
  return String((10 - (s % 10)) % 10);
};

const ean13Valide = (code) => /^\d{13}$/.test(code) && cleEan13(code.slice(0, 12)) === code[12];

const genererCodeBarre = async (Stock, organisation) => {
  const cle = `codebarre:${organisation}`;
  const re = new RegExp(`^${PREFIXE}(\\d{9})\\d$`);
  for (let i = 0; i < 50; i++) {
    const seq = await Counter.next(cle, () => Counter.maxExisting(Stock.collection, { organisation }, 'code', re));
    const douze = `${PREFIXE}${String(seq).padStart(9, '0')}`;
    const code = `${douze}${cleEan13(douze)}`;
    const pris = await Stock.collection.findOne({ organisation, $or: [{ code }, { reference: code }] }, { projection: { _id: 1 } });
    if (!pris) return code;
  }
  throw new AppError('Impossible de générer un code-barres libre : réessayez', 409);
};

module.exports = { cleEan13, ean13Valide, genererCodeBarre, PREFIXE };
