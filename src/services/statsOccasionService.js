const VenteOccasion = require('../models/VenteOccasion');
const Depense = require('../models/Depense');
const Stock = require('../models/Stock');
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

// ============================================================
// ✅ BÉNÉFICE OCCASION (même règle partout : onglet Vente occasion, Bénéfices,
//    Bénéfice détaillé, Vue d'ensemble)
//  - une vente compte le jour où l'appareil est REMIS au client (statut vendu, dateVente)
//  - marge = prix − coût de l'appareil (achat + frais avant vente) − frais après vente
//  - ventes sans prix d'achat saisi : coût 0 (tout le prix est bénéfice, comme une
//    réparation sans pièce) — comptées à part pour information (nb_sans_cout)
//  - dépenses de l'occasion (publicité, transport… : Dépense OCCASION « GENERALE ») :
//    déduites du bénéfice de LEUR catégorie (vente GSM / PC occasion) ; anciennes
//    dépenses sans catégorie : réparties au prorata du CA
//  - primes sur bénéfice : « occasion » (tout) au prorata du CA, ou d'une catégorie
//  - les dépenses générales de l'atelier restent sur les réparations
// ============================================================
const aCout = (v) => v.cout?.total !== null && v.cout?.total !== undefined;
const fraisApresM = (v) => (v.frais || []).reduce((t, f) => t + toM(f.montant), 0);
const coutTotalM = (v) => toM(v.cout?.total) + fraisApresM(v); // prix d'achat inconnu = 0
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

/** Dépenses de l'occasion (hors achats d'appareils et frais d'appareils) sur la période. */
/** { m: total, n, parCat: Map(idCatégorie → M), communM : sans catégorie (anciennes) } */
const depensesOccasion = async (periode, filtre = {}) => {
  const lignes = await Depense.aggregate([
    { $match: { ...filtre, isDeleted: false, type: 'OCCASION', 'occasion.categorie': 'GENERALE', statut: { $nin: ['annulee', 'brouillon'] }, dateDepense: { $gte: periode[0], $lte: periode[1] } } },
    { $group: { _id: '$occasion.categorieVente', t: { $sum: '$montant' }, n: { $sum: 1 } } },
  ]);
  const parCat = new Map();
  let m = 0; let n = 0; let communM = 0;
  for (const l of lignes) {
    const x = toM(l.t);
    m += x; n += l.n;
    if (l._id) parCat.set(String(l._id), x); else communM += x;
  }
  return { m, n, parCat, communM };
};

/** Agrégat d'un groupe de ventes remises (millimes). */
const agreger = (ventes) => {
  const x = { nb: 0, caM: 0, coutM: 0, fraisM: 0, payeM: 0, nbSansCout: 0, caSansCoutM: 0 };
  for (const v of ventes) {
    // ✅ Prix d'achat non saisi : coût 0 → la vente compte dans le bénéfice (info : nbSansCout)
    if (!aCout(v)) { x.nbSansCout += 1; x.caSansCoutM += toM(v.prix); }
    x.nb += 1; x.caM += toM(v.prix); x.coutM += toM(v.cout?.total); x.fraisM += fraisApresM(v); x.payeM += payeM(v);
  }
  return x;
};
/** Ligne de bénéfice (depM : part des dépenses occasion de ce groupe). */
const ligneBenefice = (x, depM = 0, primesM = 0) => {
  const margeM = x.caM - x.coutM - x.fraisM;
  const beneficeM = margeM - depM - primesM;
  return {
    nb: x.nb,
    ca: fromM(x.caM),
    cout_appareils: fromM(x.coutM),
    frais_apres_vente: fromM(x.fraisM),
    marge: fromM(margeM),
    taux_marge: pct(margeM, x.caM),
    depenses: fromM(depM),
    primes: fromM(primesM), // ✅ primes sur bénéfice occasion (Rémunération)
    benefice: fromM(beneficeM),
    taux_benefice: pct(beneficeM, x.caM),
    encaisse: fromM(x.payeM),
    reste: fromM(Math.max(0, x.caM - x.payeM)),
    nb_sans_cout: x.nbSansCout,
    ca_sans_cout: fromM(x.caSansCoutM),
  };
};

/** Ventes remises au client dans la période. */
const ventesRemises = (periode, filtre = {}) => VenteOccasion.find({
  ...filtre, isDeleted: { $ne: true }, statut: 'vendu', dateVente: { $gte: periode[0], $lte: periode[1] },
}).populate({ path: 'categorie', select: 'nom famille', populate: { path: 'famille', select: 'nom' } })
  .populate('client', 'nom phone').populate('marque', 'nom').populate('modele', 'nom').lean();

/**
 * ✅ Date de CLÔTURE d'une vente occasion : vendue (appareil remis) ET soldée (reste 0).
 * = la plus tardive des deux dates (remise, paiement qui solde). null si pas encore les deux.
 */
const dateCloture = (v) => {
  if (v.statut !== 'vendu' || !v.dateVente) return null;
  const prixM = toM(v.prix);
  if (payeM(v) < prixM) return null; // reste à payer
  let cumul = 0;
  let solde = null;
  // (encaissement annulé + sa ligne d'annulation : comme s'ils n'avaient jamais existé)
  for (const p of [...(v.paiements || [])].filter((x) => !x.annuleLe && x.type !== 'annulation').sort((a, b) => new Date(a.date) - new Date(b.date))) {
    cumul += toM(p.montant);
    if (cumul >= prixM) { solde = new Date(p.date); break; }
  }
  const remise = new Date(v.dateVente);
  return !solde || solde < remise ? remise : solde;
};

/** Ventes CLÔTURÉES (vendues et soldées) dans la période. */
const ventesCloturees = async (periode, filtre = {}) => {
  const ventes = await VenteOccasion.find({
    ...filtre, isDeleted: { $ne: true }, statut: 'vendu', dateVente: { $lte: periode[1] },
    $or: [{ dateVente: { $gte: periode[0] } }, { 'paiements.date': { $gte: periode[0] } }],
  }).populate({ path: 'categorie', select: 'nom famille', populate: { path: 'famille', select: 'nom' } })
    .populate('client', 'nom phone').populate('marque', 'nom').populate('modele', 'nom').lean();
  return ventes.filter((v) => { const d = dateCloture(v); return d && d >= periode[0] && d <= periode[1]; });
};

/**
 * Bénéfice occasion de la période : total + par catégorie (vente GSM / PC occasion…).
 * mode « net » (défaut) : appareils remis au client dans la période ;
 * mode « cloture »     : ventes remises ET soldées (reste 0) dans la période.
 */
const beneficeParCategorie = async (from, to, filtre = {}, { mode = 'net' } = {}) => {
  const periode = bornes(from, to);
  const [ventes, dep, primes] = await Promise.all([
    mode === 'cloture' ? ventesCloturees(periode, filtre) : ventesRemises(periode, filtre), depensesOccasion(periode, filtre),
    require('./primesBeneficeService').primesParSource(periode[0], periode[1], filtre),
  ]);
  const primesCats = primes.occasionCats || new Map();
  const primesM = primes.occasionM + [...primesCats.values()].reduce((t, m) => t + m, 0);
  const total = agreger(ventes);
  const groupes = new Map();
  const groupe = (k, nom, famille) => {
    if (!groupes.has(k)) groupes.set(k, { cle: k, categorie: nom || 'Sans catégorie', famille: famille || 'VENTE OCCASION', ventes: [] });
    return groupes.get(k);
  };
  for (const v of ventes) groupe(String(v.categorie?._id || '—'), v.categorie?.nom, v.categorie?.famille?.nom).ventes.push(v);
  // Catégories avec dépenses ou primes mais sans vente remise dans la période
  const sansVente = [...new Set([...dep.parCat.keys(), ...primesCats.keys()])].filter((k) => !groupes.has(k));
  if (sansVente.length) {
    const Categorie = require('../models/Categorie');
    const cats = await Categorie.find({ _id: { $in: sansVente } }).select('nom').lean();
    const noms = new Map(cats.map((c) => [String(c._id), c.nom]));
    for (const k of sansVente) groupe(k, noms.get(k) || 'Catégorie supprimée');
  }
  // Part commune (dépenses sans catégorie, primes « occasion » globales) : au prorata du CA
  // (ou du nombre si CA nul) ; arrondi reporté sur la dernière ligne
  const lignes = [...groupes.values()].map((g) => ({ ...g, x: agreger(g.ventes) }));
  let resteDepM = dep.communM;
  let restePrimesM = primes.occasionM;
  lignes.sort((a, b) => b.x.caM - a.x.caM);
  const categories = lignes.map((l, i) => {
    const part = total.caM > 0 ? l.x.caM / total.caM : total.nb > 0 ? l.x.nb / total.nb : 1 / lignes.length;
    const dernier = i === lignes.length - 1;
    const depCommunM = dernier ? resteDepM : Math.round(dep.communM * part);
    const prCommunM = dernier ? restePrimesM : Math.round(primes.occasionM * part);
    resteDepM -= depCommunM;
    restePrimesM -= prCommunM;
    const depM = depCommunM + (dep.parCat.get(l.cle) || 0);
    const prM = prCommunM + (primesCats.get(l.cle) || 0);
    return { cle: l.cle, categorie: l.categorie.replace(/^VENTE\s+/i, ''), nom_complet: l.categorie, famille: l.famille, ...ligneBenefice(l.x, depM, prM) };
  });
  if (!lignes.length && (dep.m || primesM)) {
    categories.push({ cle: '—', categorie: 'Dépenses sans vente', nom_complet: '', famille: 'VENTE OCCASION', ...ligneBenefice(agreger([]), dep.m, primesM) });
  }
  return { totaux: { ...ligneBenefice(total, dep.m, primesM), nb_depenses: dep.n }, categories, ventes };
};

/** Résumé du bénéfice (Vue d'ensemble, Bénéfices). */
const beneficeResume = async (from, to, filtre = {}) => {
  const { totaux } = await beneficeParCategorie(from, to, filtre);
  return totaux;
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

  // ✅ Bénéfice : ventes REMISES au client dans la période (règle commune : beneficeParCategorie)
  const bp = await beneficeParCategorie(from, to);
  const vendues = bp.ventes;
  const enStock = await Stock.find({ usage: 'occasion', quantite: { $gt: 0 }, 'occasion.vente': null, 'occasion.annuleLe': null })
    .select('cmp quantite').lean();
  const t = bp.totaux;
  const benefice = {
    nb_vendues: vendues.length,
    ca_vendu: fromM(vendues.reduce((x, v) => x + toM(v.prix), 0)),
    nb_avec_cout: t.nb,
    ca_avec_cout: t.ca,
    cout_appareils: t.cout_appareils,
    frais_apres_vente: t.frais_apres_vente,
    marge_brute: t.marge,
    taux_marge: t.taux_marge,
    depenses_generales: t.depenses,
    nb_depenses_generales: t.nb_depenses,
    benefice_net: t.benefice,
    taux_benefice: t.taux_benefice,
    nb_sans_cout: t.nb_sans_cout,
    ca_sans_cout: t.ca_sans_cout,
    stock: { nb: enStock.length, valeur: fromM(enStock.reduce((x, st) => x + toM(st.cmp) * (st.quantite || 0), 0)) },
    par_categorie: bp.categories,
    ventes: vendues
      .map((v) => ({
        vente: v._id, numero: v.numero, client: v.client?.nom || '—',
        appareil: [v.marque?.nom, v.modele?.nom].filter(Boolean).join(' ') || '—',
        dateVente: v.dateVente, prix: v.prix,
        cout: v.cout?.total ?? null, source: v.cout?.source || null, frais: fromM(fraisApresM(v)),
        marge: fromM(toM(v.prix) - coutTotalM(v)), // prix d'achat inconnu = 0
      }))
      .sort((a, b) => new Date(b.dateVente) - new Date(a.dateVente))
      .slice(0, 200),
  };

  // ✅ Marge par catégorie / marque / modèle / état (ventes remises avec prix d'achat connu)
  const margePar = (cle) => {
    const m = new Map();
    for (const v of vendues) {
      const k = cle(v) || '—';
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(v);
    }
    return m;
  };
  const avecMarge = (lignes, cle) => {
    const m = margePar(cle);
    const out = lignes.map((l) => {
      const b = ligneBenefice(agreger(m.get(l.nom) || []));
      m.delete(l.nom);
      return { ...l, vendus: b.nb, ca_vendu: b.ca, cout: fromM(toM(b.cout_appareils) + toM(b.frais_apres_vente)), marge: b.marge, taux_marge: b.taux_marge, sans_cout: b.nb_sans_cout };
    });
    // Remises dans la période mais créées avant : lignes en plus (0 vente créée)
    for (const [nom, vs] of m) {
      const b = ligneBenefice(agreger(vs));
      out.push({ nom, nb: 0, ca: 0, vendus: b.nb, ca_vendu: b.ca, cout: fromM(toM(b.cout_appareils) + toM(b.frais_apres_vente)), marge: b.marge, taux_marge: b.taux_marge, sans_cout: b.nb_sans_cout });
    }
    return out;
  };
  const cleCat = (v) => (v.categorie?.nom || '').replace(/^VENTE\s+/i, '');
  const cleMarque = (v) => v.marque?.nom;
  const cleApp = (v) => [v.marque?.nom, v.modele?.nom].filter(Boolean).join(' ');
  const cleEtat = (v) => v.etat;

  return {
    ...cur,
    variations: {
      nb_ventes: variation(cur.nb_ventes, prev.nb_ventes),
      ca: variation(cur.ca, prev.ca),
      encaisse: variation(cur.encaisse, prev.encaisse),
      nb_vendus: variation(cur.nb_vendus, prev.nb_vendus),
    },
    panier_moyen: cur.nb_ventes ? fromM(Math.round(toM(cur.ca) / cur.nb_ventes)) : 0,
    benefice,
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
    par_categorie: avecMarge(grouper(cleCat), cleCat),
    par_marque: avecMarge(grouper(cleMarque), cleMarque).sort((a, b) => b.ca - a.ca || b.ca_vendu - a.ca_vendu).slice(0, 15),
    par_appareil: avecMarge(grouper(cleApp), cleApp).sort((a, b) => b.ca - a.ca || b.ca_vendu - a.ca_vendu).slice(0, 15),
    par_etat: avecMarge(grouper(cleEtat), cleEtat),
    echeances_depassees: echues.slice(0, 50),
  };
};

module.exports = { statistiques, resume, beneficeParCategorie, beneficeResume, dateCloture };
