// ============================================================
// ✅ PIÈCES COMMANDÉES POUR UNE RÉPARATION (2026-12-28)
//   Une ligne de bon de commande fournisseur peut porter « pour la réparation n° … ».
//   Le dossier affiche alors chaque pièce : en préparation (bon en brouillon), commandée,
//   arrivée en partie ou arrivée (bons de livraison reçus, ou facture d'achat validée
//   créée directement depuis le bon de commande). Calculé à la demande : rien n'est
//   recopié dans la réparation.
// ============================================================
const mongoose = require('mongoose');
const CommandeFournisseur = require('../models/CommandeFournisseur');
const ReceptionFournisseur = require('../models/ReceptionFournisseur');
const Depense = require('../models/Depense');
const { AppError } = require('../utils/appError');

const Q = (x) => Math.round(Number(x || 0) * 1000);

const pourReparation = async (reparationId) => {
  if (!mongoose.isValidObjectId(reparationId)) throw new AppError('Réparation invalide');
  const id = new mongoose.Types.ObjectId(String(reparationId));
  const cmds = await CommandeFournisseur.find({ isDeleted: false, statut: { $ne: 'annulee' }, 'lignes.reparation': id })
    .select('numero statut date dateLivraisonPrevue fournisseur fournisseurRef depense lignes')
    .populate('fournisseurRef', 'nom').sort({ date: 1 }).lean();
  if (!cmds.length) return [];
  const lignesIds = cmds.flatMap((c) => c.lignes.filter((l) => String(l.reparation) === String(id)).map((l) => l._id));
  const recs = await ReceptionFournisseur.find({ statut: { $ne: 'annule' }, 'lignes.ligneCommande': { $in: lignesIds } })
    .select('numero date lignes.ligneCommande lignes.quantite').lean();
  const recu = new Map();
  const derniere = new Map();
  recs.forEach((r) => r.lignes.forEach((l) => {
    if (!l.ligneCommande) return;
    const k = String(l.ligneCommande);
    recu.set(k, (recu.get(k) || 0) + Q(l.quantite));
    if (!derniere.has(k) || new Date(r.date) > new Date(derniere.get(k).date)) derniere.set(k, { numero: r.numero, date: r.date });
  }));
  // Bon de commande facturé directement (sans bon de livraison) : arrivé quand la facture est validée
  const factures = new Map((await Depense.find({ _id: { $in: cmds.map((c) => c.depense).filter(Boolean) } }).select('statut numero valideeLe').lean())
    .map((d) => [String(d._id), d]));

  const out = [];
  for (const c of cmds) {
    const fac = c.depense ? factures.get(String(c.depense)) : null;
    for (const l of c.lignes) {
      if (String(l.reparation) !== String(id)) continue;
      const k = String(l._id);
      let qRecue = recu.get(k) || 0;
      let arrivee = derniere.get(k) || null;
      if (!qRecue && c.statut === 'recue' && fac?.statut === 'validee') { qRecue = Q(l.quantite); arrivee = { numero: fac.numero, date: fac.valideeLe }; }
      const statut = c.statut === 'brouillon' ? 'preparation'
        : qRecue >= Q(l.quantite) ? 'arrivee'
          : qRecue > 0 ? 'partielle' : 'commandee';
      out.push({
        designation: l.designation, quantite: l.quantite, quantiteRecue: qRecue / 1000, statut,
        commande: { _id: c._id, numero: c.numero || '(brouillon)', date: c.date, dateLivraisonPrevue: c.dateLivraisonPrevue },
        fournisseur: c.fournisseurRef?.nom || c.fournisseur || '',
        arrivee,
      });
    }
  }
  return out;
};

module.exports = { pourReparation };
