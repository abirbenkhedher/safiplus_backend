const Reparation = require('../models/Reparation');
const Commission = require('../models/Commission');
const EcritureRemuneration = require('../models/EcritureRemuneration');
const Depense = require('../models/Depense');
const Stock = require('../models/Stock');
const money = require('../utils/money');
const { getParametres } = require('./atelierService');
const { coutReference } = require('./valorisationService');
const { prixTotalReparation, toHT, ttcDe, coutTTCM } = require('./commissionService');

// ============================================================
// ✅ RENTABILITÉ (§8.2)
// Coût pièces = Σ quantités × coût unitaire figé
// Dossier : en TTC, comme les commissions (CA TTC, coût des pièces TTC)
// Marge avant commission = CA TTC − coûts directs TTC attribués
// Résultat après commission = marge − commissions liées
// Charges générales : jamais réparties artificiellement sur les dossiers.
// ============================================================

const sid = (v) => (v ? String(v._id || v) : null);

/** Rentabilité d'un dossier de réparation. */
const reparation = async (repOrId) => {
  const rep = repOrId?._id ? repOrId : await Reparation.findById(repOrId).lean();
  if (!rep) return null;
  const params = await getParametres(rep.boutique);
  const prix = prixTotalReparation(rep);
  const caTTC = ttcDe(params, prix);
  const caHT = toHT(params, prix);

  let estime = false;
  const lignes = [];
  for (const p of (rep.piecesStock || []).filter((x) => x.statut === 'consomme')) {
    const st = await Stock.findById(p.stock).select('cmp coutManuel tauxTVA').lean();
    let cout = p.coutTotal;
    if (cout === null || cout === undefined) {
      cout = money.mul(st ? coutReference(st).cout : 0, p.quantite);
      estime = true;
    }
    if (p.sourceCout === 'ESTIME') estime = true;
    // ✅ Coûts affichés en TTC (coût d'achat HT × (1 + TVA de l'article))
    const coutTotalTTC = money.fromM(coutTTCM(cout, st, params));
    const q = Number(p.quantite) || 0;
    lignes.push({
      source: 'reparation', designation: [p.snapshot?.typeArticle, p.snapshot?.marque, p.snapshot?.modele, p.snapshot?.qualite].filter(Boolean).join(' '),
      quantite: p.quantite,
      coutUnitaire: q > 0 ? money.round3(coutTotalTTC / q) : coutTotalTTC,
      coutTotal: coutTotalTTC, coutTotalHT: money.round3(cout), sourceCout: p.sourceCout || 'ESTIME',
    });
  }
  const coutPieces = money.sum(lignes.map((l) => l.coutTotal));
  // ✅ Dépenses directes rattachées au dossier (main-d'œuvre externe…), montants payés
  const depenses = await Depense.find({ reparation: rep._id, isDeleted: false, statut: { $ne: 'annulee' } })
    .select('numero montant designation fournisseur dateDepense perte').sort({ dateDepense: 1 }).lean();
  const autresCouts = money.sum(depenses.map((d) => d.montant));

  const coms = await Commission.find({ reparation: rep._id, statut: { $in: ['calculee', 'validee'] } })
    .select('montant statut reparateur sourceType').populate('reparateur', 'firstName lastName').lean();
  const commissions = money.sum(coms.map((c) => c.montant));
  const coutsDirects = money.sum([coutPieces, autresCouts]);
  const margeAvantCommission = money.sub(caTTC, coutsDirects);

  return {
    reparation: rep._id,
    numero: rep.numero,
    caTTC, caHT, coutPieces, autresCouts, coutsDirects,
    coutPiecesHT: money.sum(lignes.map((l) => l.coutTotalHT)), // comptabilité (statistiques en HT)
    margeAvantCommission,
    commissions,
    commissionsEnAttente: money.sum(coms.filter((c) => c.statut === 'calculee').map((c) => c.montant)),
    resultatApresCommission: money.sub(margeAvantCommission, commissions),
    tauxMarge: caTTC > 0 ? Math.round((margeAvantCommission / caTTC) * 10000) / 100 : null,
    ttc: true,
    coutEstime: estime,
    lignes,
    depensesDossier: depenses,
    detailCommissions: coms,
  };
};

/** Rentabilité globale de la (des) boutique(s) visible(s) sur une période. */
const boutique = async ({ from, to }) => {
  const reps = await Reparation.find({ isDeleted: { $ne: true }, dateCloture: { $gte: from, $lte: to } })
    .select('_id prix diagnosticImprevus boutique piecesStock').lean();
  const paramsCache = new Map();
  const params = async (b) => {
    if (!paramsCache.has(sid(b))) paramsCache.set(sid(b), await getParametres(b));
    return paramsCache.get(sid(b));
  };

  let caHTm = 0;
  for (const r of reps) caHTm += money.toM(toHT(await params(r.boutique), prixTotalReparation(r)));
  const caHT = money.fromM(caHTm);

  // Coût des pièces consommées dans la période (dossiers de réparation)
  const [piecesAgg] = await Reparation.aggregate([
    { $match: { isDeleted: { $ne: true } } },
    { $unwind: '$piecesStock' },
    { $match: { 'piecesStock.statut': 'consomme', 'piecesStock.dateConsommation': { $gte: from, $lte: to } } },
    { $group: { _id: null, c: { $sum: { $ifNull: ['$piecesStock.coutTotal', 0] } } } },
  ]);
  const coutPieces = money.round3(piecesAgg?.c || 0);

  const depAgg = await Depense.aggregate([
    // ✅ les dépenses d'un dossier suivent le dossier (ci-dessous), pas leur date de paiement
    { $match: { isDeleted: false, statut: { $nin: ['annulee', 'brouillon'] }, dateDepense: { $gte: from, $lte: to }, reparation: null, affectation: { $nin: ['COMMERCE', 'COMMUNE'] } } },
    { $group: { _id: '$type', total: { $sum: '$montant' } } },
  ]);
  const [dosAgg] = reps.length ? await Depense.aggregate([
    { $match: { isDeleted: false, statut: { $ne: 'annulee' }, reparation: { $in: reps.map((r) => r._id) }, 'perte.date': null } },
    { $group: { _id: null, t: { $sum: '$montant' } } },
  ]) : [];
  // ✅ Pertes constatées (réparations abandonnées) : au mois du constat
  const [perteAgg] = await Depense.aggregate([
    { $match: { isDeleted: false, statut: { $ne: 'annulee' }, reparation: { $ne: null }, 'perte.date': { $gte: from, $lte: to } } },
    { $group: { _id: null, t: { $sum: '$montant' } } },
  ]);
  const dep = (t) => (depAgg.find((d) => d._id === t)?.total || 0) + (t === 'REPARATION' ? (dosAgg?.t || 0) + (perteAgg?.t || 0) : 0);

  const [comAgg] = await Commission.aggregate([
    { $match: { statut: 'validee', dateSource: { $gte: from, $lte: to } } },
    { $group: { _id: null, t: { $sum: '$montant' } } },
  ]);
  const ecrAgg = await EcritureRemuneration.aggregate([
    { $match: { statut: 'validee', date: { $gte: from, $lte: to } } },
    { $group: { _id: '$type', t: { $sum: '$montant' } } },
  ]);
  const commissions = money.round3(comAgg?.t || 0);
  const salaires = money.round3(ecrAgg.find((e) => e._id === 'salaire')?.t || 0);
  const primes = money.sum(ecrAgg.filter((e) => e._id !== 'salaire').map((e) => e.t));

  const coutsDirects = money.sum([coutPieces, dep('REPARATION')]);
  const margeBrute = money.sub(caHT, coutsDirects);
  const remunerations = money.sum([commissions, salaires, primes]);
  // ✅ + quote-part de l'Atelier dans les charges communes (règle de la société)
  const communes = await require('./resultatActivitesService').quotePart(from, to);
  const chargesGenerales = money.round3(dep('DIVERSE') + (communes.atelier || 0));
  const resultatNet = money.sub(margeBrute, money.sum([remunerations, chargesGenerales]));

  return {
    periode: { from, to },
    nbReparations: reps.length,
    caHT,
    coutsDirects: { total: coutsDirects, pieces: coutPieces, depensesReparation: money.round3(dep('REPARATION')) },
    margeBrute,
    remunerations: { total: remunerations, commissions, salaires, primesAjustements: primes },
    chargesGenerales,
    resultatNet,
    achatsStock: money.round3(dep('ACHAT')), // information : valorisés via les consommations
  };
};

module.exports = { reparation, boutique };
