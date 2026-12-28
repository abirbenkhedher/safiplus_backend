// ✅ 2026-12-28 : destination d'un document d'achat ('' = non précisée)
const { AppError } = require('./appError');

const DESTINATIONS = ['', 'vente', 'reparation', 'mixte'];
const lireDestination = (v) => {
  const d = v === undefined || v === null ? '' : String(v).trim();
  if (!DESTINATIONS.includes(d)) throw new AppError('Destination invalide (produits de vente, pièces atelier ou les deux)');
  return d;
};
/** Destination commune de plusieurs documents (sinon '' ; mélange vente + atelier = mixte). */
const destinationCommune = (docs) => {
  const s = new Set((docs || []).map((d) => d?.destination || ''));
  if (s.size === 1) return [...s][0];
  s.delete('');
  if (s.size === 1) return [...s][0];
  return s.size ? 'mixte' : '';
};

module.exports = { DESTINATIONS, lireDestination, destinationCommune };
