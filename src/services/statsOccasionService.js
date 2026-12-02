const VenteOccasion = require('../models/VenteOccasion');
const { toM, fromM } = require('../utils/money');

// ============================================================
// ✅ STATISTIQUES — VENTE OCCASION
// Période [from, to] (AAAA-MM-JJ, même convention que les autres statistiques) :
//  - ventes de la période : créées dans la période, hors annulées (nombre, CA = prix)
//  - encaissé : paiements datés dans la période (acomptes + tranches − remboursements)
//  - vendues : remises au client (dateVente) dans la période
// Situation actuelle (indépendante de la période) : réservés en cours, reste à
// encaisser, échéances dépassées.
// ============================================================
// Dates « AAAA-MM-JJ » (statistiques) ou objets Date déjà bornés (vue globale)
const bornes = (from, to) => [new Date(from), to instanceof Date ? to : new Date(`${to}T23:59:59.999Z`)];
const dans = (d, [a, b]) => d && new Date(d) >= a && new Date(d) <= b;
const jour = (d) => new Date(d).toISOString().slice(0, 10);
const variation = (cur, prev) => {
  if (!prev && !cur) return 0;
  if (!prev) return 100;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
};
const periodePrecedente = (from, to) => {
  const a = new Date(from); const b = new Date(to);
  const jours = Math.round((b - a) / 864e5);
  const pTo = new Date(a); pTo.setDate(pTo.getDate() - 1);
  const pFrom = new Date(pTo); pFrom.setDate(pFrom.getDate() - jours);
  return [pFrom.toISOString().slice(0, 10), pTo.toISOString().slice(0, 10)];
};
const payeM = (v) => (v.paiements || []).reduce((t, p) => t + toM(p.montant), 0);
const resteM = (v) => (v.statut === 'annule' ? 0 : Math.max(0, toM(v.prix) - payeM(v)));

/** Chiffres de base d'une période (sur une liste de ventes déjà chargée). */
const chiffres = (ventes, periode) => {
  const creees = ventes.filter((v) => dans(v.createdAt, periode) && v.statut !== 'annule');
  let encM = 0;
  for (const v of ventes) for (const p of v.paiements || []) if (dans(p.date, periode)) encM += toM(p.montant);
  return {
    nb_ventes: creees.length,
    ca: fromM(creees.reduce((t, v) => t + toM(v.prix), 0)),
    encaisse: fromM(encM),
    nb_vendus: ventes.filter((v) => v.statut === 'vendu' && dans(v.dateVente, periode)).length,
  };
};

/** Résumé court (vue d'ensemble, vue globale). */
const resume = async (from, to, filtre = {}) => {
  const periode = bornes(from, to);
  const ventes = await VenteOccasion.find({
    ...filtre,
    isDeleted: { $ne: true },
    $or: [{ createdAt: { $gte: periode[0], $lte: periode[1] } }, { 'paiements.date': { $gte: periode[0], $lte: periode[1] } }],
  }).select('prix statut createdAt dateVente paiements.montant paiements.date').lean();
  return chiffres(ventes, periode);
};

const statistiques = async (from, to) => {
  const periode = bornes(from, to);
  const [pFrom, pTo] = periodePrecedente(from, to);
  const precedente = bornes(pFrom, pTo);
  const now = new Date();

  // Ventes utiles : touchées par la période ou la précédente, plus toutes celles encore ouvertes
  const ventes = await VenteOccasion.find({
    isDeleted: { $ne: true },
    $or: [
      { createdAt: { $gte: precedente[0], $lte: periode[1] } },
      { 'paiements.date': { $gte: precedente[0], $lte: periode[1] } },
      { dateVente: { $gte: precedente[0], $lte: periode[1] } },
      { 'annulation.date': { $gte: periode[0], $lte: periode[1] } },
      { statut: { $ne: 'annule' } },
    ],
  })
    .populate('client', 'nom phone').populate('categorie', 'nom').populate('marque', 'nom').populate('modele', 'nom')
    .lean();

  const cur = chiffres(ventes, periode);
  const prev = chiffres(ventes, precedente);

  // Situation actuelle
  const ouvertes = ventes.filter((v) => v.statut !== 'annule');
  const echues = [];
  for (const v of ouvertes) {
    for (const e of v.echeances || []) {
      const duM = toM(e.montant) - toM(e.montantPaye);
      if (duM > 0 && new Date(e.date) <= now) {
        echues.push({
          vente: v._id, numero: v.numero, client: v.client?.nom || '—', telephone: v.client?.phone || '',
          appareil: [v.marque?.nom, v.modele?.nom].filter(Boolean).join(' ') || '—',
          date: e.date, du: fromM(duM), jours: Math.floor((now - new Date(e.date)) / 864e5),
        });
      }
    }
  }
  echues.sort((a, b) => new Date(a.date) - new Date(b.date));

  // Répartitions (ventes de la période)
  const creees = ventes.filter((v) => dans(v.createdAt, periode) && v.statut !== 'annule');
  const grouper = (cle) => {
    const m = new Map();
    for (const v of creees) {
      const k = cle(v) || '—';
      const x = m.get(k) || { nom: k, nb: 0, caM: 0 };
      x.nb += 1; x.caM += toM(v.prix);
      m.set(k, x);
    }
    return [...m.values()].map((x) => ({ nom: x.nom, nb: x.nb, ca: fromM(x.caM) })).sort((a, b) => b.ca - a.ca || b.nb - a.nb);
  };

  // Évolution journalière : CA des ventes créées + encaissements
  const evo = new Map();
  const ligne = (d) => evo.get(d) || evo.set(d, { date: d, caM: 0, encM: 0 }).get(d);
  for (const v of creees) ligne(jour(v.createdAt)).caM += toM(v.prix);
  const parModeM = {};
  for (const v of ventes) {
    for (const p of v.paiements || []) {
      if (!dans(p.date, periode)) continue;
      ligne(jour(p.date)).encM += toM(p.montant);
      parModeM[p.mode || 'ESPECES'] = (parModeM[p.mode || 'ESPECES'] || 0) + toM(p.montant);
    }
  }
  const annulees = ventes.filter((v) => v.statut === 'annule' && dans(v.annulation?.date, periode));

  return {
    ...cur,
    variations: {
      nb_ventes: variation(cur.nb_ventes, prev.nb_ventes),
      ca: variation(cur.ca, prev.ca),
      encaisse: variation(cur.encaisse, prev.encaisse),
      nb_vendus: variation(cur.nb_vendus, prev.nb_vendus),
    },
    panier_moyen: cur.nb_ventes ? fromM(Math.round(toM(cur.ca) / cur.nb_ventes)) : 0,
    annulees: { nb: annulees.length, rembourse: fromM(annulees.reduce((t, v) => t + toM(v.annulation?.rembourse), 0)) },
    actuel: {
      reserves: ouvertes.filter((v) => v.statut === 'reserve').length,
      reste_a_encaisser: fromM(ouvertes.reduce((t, v) => t + resteM(v), 0)),
      echeances_depassees: echues.length,
      montant_echu: fromM(echues.reduce((t, e) => t + toM(e.du), 0)),
    },
    evolution: [...evo.values()].sort((a, b) => a.date.localeCompare(b.date))
      .map((x) => ({ date: x.date, ca: fromM(x.caM), encaisse: fromM(x.encM) })),
    par_mode: Object.entries(parModeM).map(([mode, m]) => ({ mode, montant: fromM(m) })).sort((a, b) => b.montant - a.montant),
    par_categorie: grouper((v) => (v.categorie?.nom || '').replace(/^VENTE\s+/i, '')),
    par_marque: grouper((v) => v.marque?.nom).slice(0, 10),
    par_appareil: grouper((v) => [v.marque?.nom, v.modele?.nom].filter(Boolean).join(' ')).slice(0, 10),
    par_etat: grouper((v) => v.etat),
    echeances_depassees: echues.slice(0, 50),
  };
};

module.exports = { statistiques, resume };
