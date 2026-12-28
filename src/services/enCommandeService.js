// ============================================================
// ✅ EN COMMANDE (2026-12-28) : quantité commandée au fournisseur et pas encore reçue,
//   par article (bons de commande validés, non facturés en entier, moins les bons de
//   livraison non annulés). Sert à la liste du stock : ne pas commander deux fois.
// ============================================================
const mongoose = require('mongoose');
const CommandeFournisseur = require('../models/CommandeFournisseur');
const ReceptionFournisseur = require('../models/ReceptionFournisseur');

const Q = (x) => Math.round(Number(x || 0) * 1000);

/** Map id article → { quantite, numeros } (seulement les articles avec un reste > 0). */
const parStock = async (ids) => {
  const oids = (ids || []).filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(String(id)));
  const out = new Map();
  if (!oids.length) return out;
  const cmds = await CommandeFournisseur.find({ isDeleted: false, statut: 'valide', depense: null, 'lignes.stock': { $in: oids } })
    .select('numero lignes._id lignes.stock lignes.quantite').lean();
  if (!cmds.length) return out;
  const recu = new Map();
  (await ReceptionFournisseur.find({ commande: { $in: cmds.map((c) => c._id) }, statut: { $ne: 'annule' } }).select('lignes.ligneCommande lignes.quantite').lean())
    .forEach((r) => r.lignes.forEach((l) => { if (l.ligneCommande) recu.set(String(l.ligneCommande), (recu.get(String(l.ligneCommande)) || 0) + Q(l.quantite)); }));
  const voulus = new Set(oids.map(String));
  for (const c of cmds) {
    for (const l of c.lignes) {
      if (!l.stock || !voulus.has(String(l.stock))) continue;
      const reste = Q(l.quantite) - (recu.get(String(l._id)) || 0);
      if (reste <= 0) continue;
      const k = String(l.stock);
      const e = out.get(k) || { quantite: 0, numeros: [] };
      e.quantite += reste / 1000;
      if (c.numero && !e.numeros.includes(c.numero)) e.numeros.push(c.numero);
      out.set(k, e);
    }
  }
  return out;
};

module.exports = { parStock };
