const mongoose = require('mongoose');
const Organisation = require('../models/Organisation');
const Depense = require('../models/Depense');
const DocumentVente = require('../models/DocumentVente');
const { getTenant } = require('../config/tenantContext');
const { toM, fromM } = require('../utils/money');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ RÉSULTAT PAR ACTIVITÉ (cahier Commerce déc. 2026, Parties I et II)
//
// Commerce : CA = lignes des factures / tickets hors réparation, nettes des avoirs (avoir =
//   négatif) ; coût = coût figé à la sortie (CMUP / FIFO) des articles vendus, moins celui des
//   articles revenus en stock ; marge brute = CA HT − coût ; dépenses = affectation COMMERCE
//   (dépenses simples + lignes HORS stock des factures d'achat, coût HT) ; primes = primes sur
//   bénéfice « Commerce ». Les achats de marchandises ne sont jamais des dépenses.
//
// Charges communes (affectation COMMUNE) : règle de la société, par MOIS (historique conservé) :
//   aucune : pas de répartition → déduites seulement du résultat global
//   fixe   : % Atelier choisi (le reste au Commerce)
//   ca     : au prorata du CA HT (Atelier = réparations réalisées + vente occasion)
//   marge  : au prorata de la marge brute positive (à défaut du CA, à défaut 50 / 50)
// Le prorata (ca / marge) est calculé sur toute la période consultée.
// ============================================================
const MODES = ['aucune', 'fixe', 'ca', 'marge'];
const LIBELLES_MODES = {
  aucune: 'Sans répartition (résultat global seulement)',
  fixe: 'Pourcentages fixes',
  ca: 'Au prorata du chiffre d\'affaires',
  marge: 'Au prorata de la marge brute',
};
const REGLE_DEFAUT = { depuis: '2000-01', mode: 'aucune', pctAtelier: null };

const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const bornes = (from, to) => [
  from instanceof Date ? from : new Date(from),
  to instanceof Date ? to : new Date(`${to}T23:59:59.999Z`),
];
const orgId = () => {
  const o = getTenant()?.organisation;
  return o ? new mongoose.Types.ObjectId(String(o)) : null;
};
const moisDe = (d) => new Date(d).toISOString().slice(0, 7);

// ------------------------------------------------------------
// Règle de répartition (historique par mois)
// ------------------------------------------------------------
const lireRegles = async () => {
  const id = orgId();
  const org = id ? await Organisation.findById(id).select('repartitionActivites').lean() : null;
  const historique = (org?.repartitionActivites || [])
    .filter((x) => MODES.includes(x.mode) && /^\d{4}-\d{2}$/.test(x.depuis || ''))
    .sort((a, b) => a.depuis.localeCompare(b.depuis));
  return historique;
};
/** Règle applicable à un mois (AAAA-MM). */
const regleDuMois = (historique, mois) => {
  let r = REGLE_DEFAUT;
  for (const x of historique) if (x.depuis <= mois) r = x;
  return r;
};
const lire = async () => {
  const historique = await lireRegles();
  const actuelle = regleDuMois(historique, moisDe(new Date()));
  return {
    mode: actuelle.mode, pctAtelier: actuelle.pctAtelier ?? null, depuis: actuelle.depuis === REGLE_DEFAUT.depuis ? null : actuelle.depuis,
    libelle: LIBELLES_MODES[actuelle.mode],
    historique: historique.map((x) => ({ depuis: x.depuis, mode: x.mode, pctAtelier: x.pctAtelier ?? null, libelle: LIBELLES_MODES[x.mode], le: x.le || null, par: x.par || null })).reverse(),
  };
};

/** Nouvelle règle à partir d'un mois (remplace celle du même mois ; les mois précédents gardent la leur). */
const enregistrer = async (body = {}, userId = null) => {
  const id = orgId();
  if (!id) throw new AppError('Société inconnue', 400);
  const mode = String(body.mode || '');
  if (!MODES.includes(mode)) throw new AppError('Mode invalide : aucune, fixe, ca ou marge');
  const depuis = body.depuis ? String(body.depuis) : moisDe(new Date());
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(depuis)) throw new AppError('Mois de départ invalide (AAAA-MM)');
  let pctAtelier = null;
  if (mode === 'fixe') {
    pctAtelier = Math.round(Number(body.pctAtelier) * 100) / 100;
    if (!(pctAtelier >= 0 && pctAtelier <= 100)) throw new AppError('Part de l\'Atelier invalide (entre 0 et 100 %)');
  }
  const historique = (await lireRegles()).filter((x) => x.depuis !== depuis);
  historique.push({ depuis, mode, pctAtelier, le: new Date(), par: userId || null });
  historique.sort((a, b) => a.depuis.localeCompare(b.depuis));
  await Organisation.updateOne({ _id: id }, { $set: { repartitionActivites: historique } });
  return lire();
};

// ------------------------------------------------------------
// Dépenses d'une affectation (exploitation seulement)
// ------------------------------------------------------------
const MATCH_VALIDE = { isDeleted: false, statut: { $nin: ['annulee', 'brouillon'] } };

/** Lignes { mois, jour, type, total, count } des dépenses d'une affectation (COMMERCE / COMMUNE). */
const depensesAffectation = async (affectation, from, to, boutique = null) => {
  const [d0, d1] = bornes(from, to);
  const parBoutique = boutique ? { boutique: new mongoose.Types.ObjectId(String(boutique)) } : {}; // commissions : une boutique
  const jour = { $dateToString: { format: '%Y-%m-%d', date: '$dateDepense' } };
  const [simples, achats] = await Promise.all([
    Depense.aggregate([
      { $match: { ...MATCH_VALIDE, ...parBoutique, affectation, type: { $in: ['DIVERSE', 'REPARATION'] }, dateDepense: { $gte: d0, $lte: d1 } } },
      { $group: { _id: { jour }, total: { $sum: '$montant' }, count: { $sum: 1 } } },
    ]),
    Depense.aggregate([
      { $match: { ...MATCH_VALIDE, ...parBoutique, affectation, type: 'ACHAT', statut: 'validee', dateDepense: { $gte: d0, $lte: d1 } } },
      { $unwind: '$lignes' },
      { $match: { 'lignes.stock': null } },
      { $group: { _id: { jour, d: '$_id' }, total: { $sum: { $ifNull: ['$lignes.coutHT', { $ifNull: ['$lignes.montant', 0] }] } } } },
      { $group: { _id: { jour: '$_id.jour' }, total: { $sum: '$total' }, count: { $sum: 1 } } },
    ]),
  ]);
  return [
    ...simples.map((x) => ({ jour: x._id.jour, mois: x._id.jour.slice(0, 7), type: 'DIVERSE', total: x.total, count: x.count })),
    ...achats.map((x) => ({ jour: x._id.jour, mois: x._id.jour.slice(0, 7), type: 'ACHAT_HORS_STOCK', total: x.total, count: x.count })),
  ];
};

// ------------------------------------------------------------
// Ventes du Commerce (hors lignes de réparation, comptées par l'Atelier)
// ------------------------------------------------------------
const ventesCommerce = async (from, to, { details = false } = {}) => {
  const [d0, d1] = bornes(from, to);
  const docs = await DocumentVente.find({ type: { $in: ['FACTURE', 'TICKET', 'AVOIR'] }, statut: 'valide', isDeleted: false, date: { $gte: d0, $lte: d1 } })
    .select('type numero date clientSnapshot lignes').sort({ date: 1 }).lean();
  let htM = 0; let ttcM = 0; let coutM = 0; let nbDocs = 0; let sansCout = 0;
  const lignes = [];
  for (const d of docs) {
    const s = d.type === 'AVOIR' ? -1 : 1;
    let dHt = 0; let dTtc = 0; let dCout = 0; let utile = false;
    for (const l of d.lignes || []) {
      if (l.type === 'reparation') continue;
      utile = true;
      dHt += toM(l.montantHT); dTtc += toM(l.montantTTC);
      if (l.type !== 'article') continue;
      if (d.type === 'AVOIR' && !l.retourStock) continue; // avoir d'argent : pas de retour en stock
      if (l.coutUnitaire === null || l.coutUnitaire === undefined) { sansCout += 1; continue; }
      dCout += Math.round(toM(l.coutUnitaire) * Number(l.quantite));
    }
    if (!utile) continue;
    nbDocs += 1;
    htM += s * dHt; ttcM += s * dTtc; coutM += s * dCout;
    if (details) {
      lignes.push({
        _id: d._id, type: d.type, numero: d.numero, date: d.date, client: d.clientSnapshot?.nom || '',
        ht: fromM(s * dHt), ttc: fromM(s * dTtc), cout: fromM(s * dCout), marge: fromM(s * (dHt - dCout)),
      });
    }
  }
  // ✅ Pertes sur articles défectueux (refusés par le fournisseur, jetés, remboursés en partie) :
  //    comptées dans le coût des ventes à la date de la décision
  const pertes = await require('./defectueuxService').pertesPeriode(d0, d1);
  coutM += pertes.perteM;
  if (details && pertes.perteM) {
    lignes.push({ _id: 'pertes-defectueux', type: 'PERTE_DEFECTUEUX', numero: 'Pertes sur défectueux', date: d1, client: `${pertes.quantite} article(s)`, ht: 0, ttc: 0, cout: fromM(pertes.perteM), marge: fromM(-pertes.perteM) });
  }
  return {
    nb_documents: nbDocs, ca_ttc: fromM(ttcM), ca: fromM(htM), cout: fromM(coutM), marge: fromM(htM - coutM),
    pertes_defectueux: fromM(pertes.perteM),
    lignes_sans_cout: sansCout, ...(details ? { documents: lignes } : {}),
  };
};

/** Primes sur bénéfice « Commerce » imputées dans la période (millimes). */
const primesCommerceM = async (from, to) => (await require('./primesBeneficeService').primesParSource(from, to)).commerceM || 0;

/** Résultat du Commerce avant charges communes. */
const resultatCommerceBrut = async (from, to) => {
  const [v, dep, primesM] = await Promise.all([ventesCommerce(from, to), depensesAffectation('COMMERCE', from, to), primesCommerceM(from, to)]);
  const depM = dep.reduce((t, x) => t + toM(x.total), 0);
  return { ...v, depenses_affectees: fromM(depM), nb_depenses: dep.reduce((t, x) => t + x.count, 0), primes_commissions: fromM(primesM) };
};

// ------------------------------------------------------------
// Atelier : chiffres servant au prorata (sans charges communes, pour éviter la boucle)
// ------------------------------------------------------------
const chiffresAtelier = async (from, to) => {
  const stats = require('./statistiquesService');
  const [base, occ] = await Promise.all([
    stats._baseBenefice(from, to, 'realise', { sansCommunes: true }),
    require('./statsOccasionService').beneficeResume(from, to),
  ]);
  const ca = base.reps.reduce((t, r) => t + (r.ca || 0), 0);
  const marge = base.reps.reduce((t, r) => t + (r.ca || 0) - (r.coutPieces || 0) - (r.depDossier || 0), 0);
  return { ca: r3(ca + (occ?.ca || 0)), marge: r3(marge + (occ?.marge || 0)) };
};

const partDe = (a, b) => {
  const x = Math.max(0, a || 0); const y = Math.max(0, b || 0);
  return x + y > 0 ? x / (x + y) : null;
};

// Cache limité à la REQUÊTE en cours (une page calcule le réalisé, le clôturé… sur la même
// période) : jamais de chiffre périmé après une saisie.
const cacheRequete = () => {
  const ctx = getTenant();
  if (!ctx) return null;
  if (!ctx.__quotePart) Object.defineProperty(ctx, '__quotePart', { value: new Map(), enumerable: false });
  return ctx.__quotePart;
};

/**
 * ✅ Quote-part des charges communes de la période :
 * { total, atelier, commerce, non_reparti, lignesAtelier: [{ jour, type, total, count }],
 *   mois: [{ mois, mode, pctAtelier, part_atelier, total }], ratios: { ca, marge } }
 */
const quotePart = (from, to) => {
  const cache = cacheRequete();
  const k = `${from instanceof Date ? from.toISOString() : from}|${to instanceof Date ? to.toISOString() : to}`;
  if (cache?.has(k)) return cache.get(k);
  const p = calculerQuotePart(from, to);
  if (cache) { cache.set(k, p); p.catch(() => cache.delete(k)); }
  return p;
};

const calculerQuotePart = async (from, to) => {
  const lignes = await depensesAffectation('COMMUNE', from, to);
  const vide = { total: 0, atelier: 0, commerce: 0, non_reparti: 0, lignesAtelier: [], mois: [], ratios: null };
  if (!lignes.length) return vide;
  const historique = await lireRegles();
  const regles = new Map([...new Set(lignes.map((l) => l.mois))].map((m) => [m, regleDuMois(historique, m)]));
  let ratios = null;
  if ([...regles.values()].some((r) => r.mode === 'ca' || r.mode === 'marge')) {
    const [at, co] = await Promise.all([chiffresAtelier(from, to), ventesCommerce(from, to)]);
    const parCa = partDe(at.ca, co.ca);
    const parMarge = partDe(at.marge, co.marge);
    ratios = {
      ca: parCa ?? 0.5, marge: parMarge ?? parCa ?? 0.5,
      ca_atelier: at.ca, ca_commerce: co.ca, marge_atelier: at.marge, marge_commerce: co.marge,
    };
  }
  const partAtelier = (r) => {
    if (r.mode === 'fixe') return (Number(r.pctAtelier) || 0) / 100;
    if (r.mode === 'ca') return ratios.ca;
    if (r.mode === 'marge') return ratios.marge;
    return null; // aucune
  };
  let totM = 0; let atM = 0; let coM = 0; let nrM = 0;
  const lignesAtelier = [];
  const parMois = new Map();
  for (const l of lignes) {
    const r = regles.get(l.mois);
    const part = partAtelier(r);
    const m = toM(l.total);
    totM += m;
    const pm = parMois.get(l.mois) || { mois: l.mois, mode: r.mode, pctAtelier: r.pctAtelier ?? null, part_atelier: part, totalM: 0, atelierM: 0 };
    pm.totalM += m;
    if (part === null) nrM += m;
    else {
      const a = Math.round(m * part);
      atM += a; coM += m - a; pm.atelierM += a;
      if (a) lignesAtelier.push({ jour: l.jour, type: l.type, total: fromM(a), count: l.count });
    }
    parMois.set(l.mois, pm);
  }
  return {
    total: fromM(totM), atelier: fromM(atM), commerce: fromM(coM), non_reparti: fromM(nrM), lignesAtelier,
    mois: [...parMois.values()].sort((a, b) => a.mois.localeCompare(b.mois))
      .map((x) => ({ mois: x.mois, mode: x.mode, libelle: LIBELLES_MODES[x.mode], pctAtelier: x.pctAtelier, part_atelier: x.part_atelier, total: fromM(x.totalM), atelier: fromM(x.atelierM), commerce: x.part_atelier === null ? 0 : fromM(x.totalM - x.atelierM) })),
    ratios,
  };
};

// ------------------------------------------------------------
// Tableau de bord financier : Atelier / Commerce / Global
// ------------------------------------------------------------
const colonne = ({ ca, ca_ttc = null, marge, depenses, communes, primes }) => {
  const net = ca === null ? null : marge - depenses - communes;
  const fin = net - primes;
  return {
    ca: r3(ca), ca_ttc: ca_ttc === null ? null : r3(ca_ttc), couts_directs: r3(ca - marge), marge_brute: r3(marge), taux_marge: pct(marge, ca),
    depenses_affectees: r3(depenses), resultat_avant_communes: r3(marge - depenses), charges_communes: r3(communes),
    benefice_net: r3(net), primes_commissions: r3(primes), benefice_final: r3(fin), taux_rentabilite: pct(fin, ca),
  };
};

const financier = async (from, to) => {
  const stats = require('./statistiquesService');
  const [F, co, qp, regle] = await Promise.all([
    stats.getBeneficeFamilles(from, to), resultatCommerceBrut(from, to), quotePart(from, to), lire(),
  ]);
  const A = F.totaux_avec_occasion || F.totaux;
  // Atelier = réparations + vente occasion, tel que le Bénéfice détaillé (part des communes incluse)
  const atelier = colonne({
    ca: A.ca || 0, marge: A.marge_directe || 0,
    depenses: (A.charges_hors_commissions || 0) - qp.atelier, communes: qp.atelier,
    primes: A.primes_commissions || 0,
  });
  // Contrôle : même bénéfice que le Bénéfice détaillé
  atelier.ecart_benefice_detaille = r3(atelier.benefice_final - (A.benefice_final || 0));
  const commerce = colonne({
    ca: co.ca, ca_ttc: co.ca_ttc, marge: co.marge, depenses: co.depenses_affectees, communes: qp.commerce, primes: co.primes_commissions,
  });
  commerce.nb_documents = co.nb_documents;
  commerce.pertes_defectueux = co.pertes_defectueux || 0;
  commerce.lignes_sans_cout = co.lignes_sans_cout;
  const g = colonne({
    ca: atelier.ca + commerce.ca, marge: atelier.marge_brute + commerce.marge_brute,
    depenses: atelier.depenses_affectees + commerce.depenses_affectees,
    communes: qp.total, primes: atelier.primes_commissions + commerce.primes_commissions,
  });
  g.charges_communes_reparties = r3(qp.atelier + qp.commerce);
  g.charges_communes_non_reparties = r3(qp.non_reparti);
  g.ca_ttc = null;
  // ✅ §2.6 Salaires (rémunérations = charges, choix de l'utilisateur) : déduits du résultat GLOBAL
  //    (les colonnes Atelier / Commerce restent égales au Bénéfice détaillé / au rapport commercial)
  const [salM, stockValeur] = await Promise.all([salairesM(from, to), valeurStock()]);
  g.salaires = fromM(salM);
  g.benefice_final = r3(g.benefice_final - fromM(salM));
  g.taux_rentabilite = pct(g.benefice_final, g.ca);
  return {
    periode: { from, to },
    regle,
    communes: { total: qp.total, atelier: qp.atelier, commerce: qp.commerce, non_reparti: qp.non_reparti, mois: qp.mois, ratios: qp.ratios },
    atelier, commerce, global: g,
    // ✅ §2.6 Pour information : le stock restant n'est jamais déduit (achats stockés ≠ charges)
    stock_valeur: stockValeur,
    avertissement: 'Résultat de gestion simplifié : ce n\'est pas le bénéfice net comptable officiel.',
  };
};

/** ✅ §2.6 Salaires validés de la période (contre-écritures déduites). */
const salairesM = async (from, to) => {
  const EcritureRemuneration = require('../models/EcritureRemuneration');
  const [d0, d1] = bornes(from, to);
  // Écritures « par société » : vue d'une boutique = salaires rattachés à cette boutique ; vue globale = tous
  const ctx = getTenant() || {};
  const parBoutique = !ctx.globalView && ctx.boutiques?.length ? { boutique: { $in: ctx.boutiques } } : {};
  const sal = await EcritureRemuneration.find({ type: 'salaire', statut: 'validee', date: { $gte: d0, $lte: d1 }, ...parBoutique }).select('montant').lean();
  return sal.reduce((t, s) => t + toM(s.montant), 0);
};

/** ✅ §2.6 Valeur du stock restant (quantité × coût moyen) — information, jamais déduite. */
const valeurStock = async () => {
  const Stock = require('../models/Stock');
  const st = await Stock.find({ quantite: { $gt: 0 } }).select('quantite cmp dernierCoutAchat').lean();
  return fromM(st.reduce((t, x) => t + Math.round(Number(x.quantite) * toM(x.cmp ?? x.dernierCoutAchat ?? 0)), 0));
};

// ------------------------------------------------------------
// Détail d'un indicateur (opérations qui le composent)
// ------------------------------------------------------------
const listeDepenses = async (affectation, from, to) => {
  const [d0, d1] = bornes(from, to);
  const deps = await Depense.find({ ...MATCH_VALIDE, affectation, type: { $in: ['DIVERSE', 'REPARATION', 'ACHAT'] }, dateDepense: { $gte: d0, $lte: d1 } })
    .select('numero type dateDepense designation categorieDiverse motifDiverse fournisseur montant lignes statut boutique').sort({ dateDepense: 1 }).lean();
  return deps.map((d) => {
    // Facture d'achat : seulement les lignes hors stock (les marchandises vont au coût des ventes)
    const montant = d.type === 'ACHAT'
      ? fromM((d.lignes || []).filter((l) => !l.stock).reduce((t, l) => t + toM(l.coutHT ?? l.montant ?? 0), 0))
      : d.montant;
    return {
      _id: d._id, numero: d.numero, type: d.type, date: d.dateDepense, boutique: d.boutique,
      libelle: d.designation || [d.categorieDiverse, d.motifDiverse].filter(Boolean).join(' — ') || d.fournisseur || '',
      montant,
    };
  }).filter((d) => d.montant !== 0);
};

const INDICATEURS = ['ventes', 'depenses_commerce', 'communes', 'primes_commerce'];
const detail = async (indicateur, from, to) => {
  if (!INDICATEURS.includes(indicateur)) throw new AppError('Indicateur inconnu');
  if (indicateur === 'ventes') {
    const v = await ventesCommerce(from, to, { details: true });
    return { indicateur, total: v.ca, lignes: v.documents };
  }
  if (indicateur === 'depenses_commerce') {
    const l = await listeDepenses('COMMERCE', from, to);
    return { indicateur, total: fromM(l.reduce((t, x) => t + toM(x.montant), 0)), lignes: l };
  }
  if (indicateur === 'communes') {
    const [l, qp] = await Promise.all([listeDepenses('COMMUNE', from, to), quotePart(from, to)]);
    const parMois = new Map(qp.mois.map((m) => [m.mois, m]));
    return {
      indicateur, total: qp.total, repartition: qp.mois, ratios: qp.ratios,
      lignes: l.map((x) => {
        const m = parMois.get(moisDe(x.date));
        const part = m?.part_atelier;
        const at = part === null || part === undefined ? null : r3(x.montant * part);
        return { ...x, part_atelier: at, part_commerce: at === null ? null : r3(x.montant - at), regle: m?.libelle || LIBELLES_MODES.aucune };
      }),
    };
  }
  // primes_commerce
  const EcritureRemuneration = require('../models/EcritureRemuneration');
  const primesSvc = require('./primesBeneficeService');
  const [d0, d1] = primesSvc.bornes(from, to);
  const primes = await EcritureRemuneration.find({
    type: 'prime', statut: 'validee', annule: null, ...primesSvc.filtreImputation(d0, d1),
    $or: [{ 'sourceBenefice.cible': 'commerce' }, { sourceBenefice: null, activite: 'COMMERCE' }],
  })
    .select('montant libelle date dateReference reparateur').populate('reparateur', 'username firstName lastName').lean();
  const contre = await EcritureRemuneration.find({ annule: { $in: primes.map((p) => p._id) } }).select('annule').lean();
  const annulees = new Set(contre.map((x) => String(x.annule)));
  const l = primes.filter((p) => !annulees.has(String(p._id))).map((p) => ({
    _id: p._id, date: primesSvc.dateImputation(p), libelle: p.libelle,
    beneficiaire: p.reparateur ? `${p.reparateur.firstName || ''} ${p.reparateur.lastName || ''}`.trim() || p.reparateur.username : '',
    montant: p.montant,
  }));
  // ✅ Commissions des règles communes : part Commerce
  const coms = await require('../models/Commission').find({ sourceType: 'REGLE', statut: { $in: ['calculee', 'validee'] }, dateSource: { $gte: d0, $lte: d1 } })
    .select('montant details dateSource statut reparateur').populate('reparateur', 'username firstName lastName').lean();
  for (const c of coms) {
    const part = c.details?.parActivite ? toM(c.details.parActivite.COMMERCE) : 0;
    if (!part) continue;
    l.push({
      _id: c._id, date: c.dateSource, libelle: `Commission « ${c.details?.regle || 'règle'} »${c.statut === 'calculee' ? ' (calculée, non validée)' : ''}`,
      beneficiaire: c.reparateur ? `${c.reparateur.firstName || ''} ${c.reparateur.lastName || ''}`.trim() || c.reparateur.username : '',
      montant: fromM(part),
    });
  }
  return { indicateur, total: fromM(l.reduce((t, x) => t + toM(x.montant), 0)), lignes: l };
};

module.exports = {
  MODES, LIBELLES_MODES, lire, enregistrer, regleDuMois,
  ventesCommerce, depensesAffectation, resultatCommerceBrut, quotePart, financier, detail,
};
