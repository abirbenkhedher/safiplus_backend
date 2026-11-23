const mongoose = require('mongoose');

// ============================================================
// ✅ Compteurs atomiques (numéros de réparation, codes client...)
// Clé ex: "reparation:<boutiqueId>:2026"
// ============================================================
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

const Counter = mongoose.model('Counter', counterSchema);

/**
 * Renvoie le prochain numéro pour une clé.
 * Si le compteur n'existe pas encore, il est initialisé avec initFn()
 * (ex : nombre de documents existants) pour rester compatible avec
 * les données déjà présentes.
 */
Counter.next = async function (key, initFn) {
  const exists = await Counter.exists({ _id: key });
  if (!exists && typeof initFn === 'function') {
    const initial = Number(await initFn()) || 0;
    try {
      await Counter.create({ _id: key, seq: initial });
    } catch (err) {
      if (err.code !== 11000) throw err; // créé en parallèle : OK
    }
  }
  const doc = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return doc.seq;
};

/**
 * Plus grand numéro déjà utilisé dans une collection (lecture brute : inclut
 * les éléments supprimés logiquement, sans filtre tenant).
 * `regex` doit capturer la partie numérique en groupe 1, ex : /^(?:[^-]+-)?R2026(\d+)$/
 * → un nouveau compteur continue la suite existante au lieu de repartir à 0.
 */
Counter.maxExisting = async function (collection, filter, field, regex) {
  const docs = await collection
    .find({ ...filter, [field]: { $regex: regex } }, { projection: { [field]: 1 } })
    .toArray();
  let max = 0;
  for (const d of docs) {
    const m = regex.exec(String(d[field]));
    if (m) max = Math.max(max, Number(m[1]) || 0);
  }
  return max;
};

/** Regex des numéros de réparation d'une année (anciens "R2026…" et nouveaux "BP-R2026…"). */
Counter.regexReparation = (year) => new RegExp(`^(?:[^-]+-)?R${year}(\\d+)$`);
/** Regex des numéros de dépense boutique d'une année ("DEP-2026-0001"). */
Counter.regexDepense = (year) => new RegExp(`^DEP-${year}-(\\d+)$`);

module.exports = Counter;
