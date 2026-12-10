const mongoose = require('mongoose');
const EcritureRemuneration = require('../models/EcritureRemuneration');
const Famille = require('../models/Famille');
const { getTenant } = require('../config/tenantContext');
const { toM, fromM } = require('../utils/money');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ PRIMES SUR BÉNÉFICE
// Une prime (écriture « prime » validée, non annulée) réduit le bénéfice des
// statistiques à sa DATE :
//  - source famille  → bénéfice de cette famille
//  - source occasion → bénéfice de la vente occasion (toute, au prorata du CA de ses
//    catégories ; ou d'une catégorie : vente GSM occasion, vente PC occasion…)
//  - source total ou prime ordinaire (sans source) → bénéfice total
// Les salaires et ajustements ne sont pas déduits. Une prime annulée (contre-écriture)
// ne compte plus : le bénéfice est rétabli.
// ============================================================

const bornes = (from, to) => [
  from instanceof Date ? from : new Date(from),
  to instanceof Date ? to : new Date(`${to}T23:59:59.999Z`),
];

/** Boutiques des statistiques (même périmètre que les autres données). */
const filtreBoutique = (filtre = {}) => {
  if (filtre.boutique) return { boutique: filtre.boutique };
  const ctx = getTenant();
  if (!ctx || ctx.system) return {};
  return { boutique: { $in: ctx.boutiques || [] } };
};

/** Primes actives (validées, ni contre-écriture ni annulées) datées dans la période. */
const primesActives = async (periode, filtre = {}, extra = {}) => {
  const primes = await EcritureRemuneration.find({
    type: 'prime', statut: 'validee', annule: null,
    date: { $gte: periode[0], $lte: periode[1] },
    ...filtreBoutique(filtre), ...extra,
  }).select('montant sourceBenefice date reparateur libelle').lean();
  if (!primes.length) return [];
  const contre = await EcritureRemuneration.find({ annule: { $in: primes.map((p) => p._id) } }).select('annule').lean();
  const annulees = new Set(contre.map((x) => String(x.annule)));
  return primes.filter((p) => !annulees.has(String(p._id)));
};

/**
 * Primes de la période par source (millimes) :
 * { familles: Map(idFamille → M), occasionM (toute l'occasion), occasionCats: Map(idCatégorie → M), totalM, nb }
 */
const primesParSource = async (from, to, filtre = {}) => {
  const primes = await primesActives(bornes(from, to), filtre);
  const familles = new Map();
  const occasionCats = new Map();
  let occasionM = 0;
  let totalM = 0;
  for (const p of primes) {
    const m = toM(p.montant);
    const s = p.sourceBenefice;
    if (s?.cible === 'famille' && s.famille) {
      const k = String(s.famille);
      familles.set(k, (familles.get(k) || 0) + m);
    } else if (s?.cible === 'occasion' && s.categorie) {
      const k = String(s.categorie);
      occasionCats.set(k, (occasionCats.get(k) || 0) + m);
    } else if (s?.cible === 'occasion') occasionM += m;
    else totalM += m;
  }
  return { familles, occasionM, occasionCats, totalM, nb: primes.length };
};

const sommeFamillesM = (p) => [...p.familles.values()].reduce((t, m) => t + m, 0);

// ------------------------------------------------------------
// Aperçu : bénéfice net réel d'une source sur [du, au] (primes déjà données déduites)
// ------------------------------------------------------------
const CIBLES = ['famille', 'occasion', 'total'];
const isJour = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

const lireSource = async ({ cible, famille, categorie }) => {
  if (!CIBLES.includes(cible)) throw new AppError('Source : famille, occasion ou total');
  if (cible === 'occasion' && categorie) {
    // ✅ Une catégorie de la vente occasion (vente GSM occasion, vente PC occasion…)
    if (!mongoose.isValidObjectId(categorie)) throw new AppError('Catégorie occasion invalide');
    const c = await require('../utils/categoriesOccasion').categorieOccasion(categorie);
    if (!c) throw new AppError('Catégorie occasion introuvable', 404);
    return { cible, famille: null, categorie: c._id, nom: c.nom };
  }
  if (cible !== 'famille') return { cible, famille: null, categorie: null, nom: cible === 'occasion' ? 'Vente occasion' : 'Bénéfice total' };
  if (!mongoose.isValidObjectId(famille)) throw new AppError('Famille invalide');
  const f = await Famille.findById(famille).select('nom').lean();
  if (!f) throw new AppError('Famille introuvable', 404);
  return { cible, famille: f._id, nom: f.nom };
};

/** Dernière prime (non annulée) sur cette source : la période suivante commence le lendemain. */
const derniereFin = async (source) => {
  const extra = { 'sourceBenefice.cible': source.cible };
  if (source.famille) extra['sourceBenefice.famille'] = source.famille;
  // Occasion : chaque catégorie a sa propre suite de périodes (null = toute l'occasion)
  if (source.cible === 'occasion') extra['sourceBenefice.categorie'] = source.categorie || null;
  const primes = await primesActives([new Date(0), new Date(8.64e15)], {}, extra);
  const fins = primes.map((p) => p.sourceBenefice?.au).filter(Boolean).map((d) => new Date(d).getTime());
  return fins.length ? new Date(Math.max(...fins)) : null;
};

const apercu = async ({ cible, famille, categorie, du, au }) => {
  const source = await lireSource({ cible, famille, categorie });
  const fin = await derniereFin(source);
  const lendemain = fin ? new Date(fin.getTime() + 864e5).toISOString().slice(0, 10) : null;
  if (!isJour(du) || !isJour(au)) {
    // ✅ Catégories de la vente occasion (choix : vente GSM occasion, vente PC occasion…)
    const categoriesOccasion = await require('../utils/categoriesOccasion').categoriesOccasion('nom');
    return { source, derniere_fin: fin ? fin.toISOString().slice(0, 10) : null, du_conseille: lendemain, categories_occasion: categoriesOccasion };
  }
  if (du > au) throw new AppError('La date « du » doit précéder la date « au »');

  const stats = await require('./statistiquesService').getBeneficeFamilles(du, au);
  let ligne;
  if (cible === 'famille') {
    ligne = stats.familles.find((f) => f.cle === String(source.famille)) || null;
  } else if (cible === 'occasion' && source.categorie) {
    ligne = (stats.famille_occasion?.categories || []).find((c) => c.cle === String(source.categorie)) || null;
  } else if (cible === 'occasion') {
    ligne = stats.famille_occasion || null;
  } else {
    ligne = stats.totaux_avec_occasion || stats.totaux;
  }
  // ✅ Bénéfice FINAL CLÔTURÉ : réparations sorties réparées et payées dans la période
  //    (occasion : appareils vendus = remis au client), après les commissions imputables
  //    et les primes déjà données (marge − charges − primes et commissions)
  const v = (k) => Number(ligne?.[k]) || 0;
  const detail = {
    base: 'cloture',
    nb: ligne?.nb_cloturees || 0,
    ca: v('ca_cloture'),
    marge_directe: v('marge_cloture'),
    depenses: v('depenses_cloture'),
    benefice_net: v('benefice_cloture'),
    primes_deja: v('primes_commissions_cloture'), // primes déjà données + commissions imputables
    benefice: v('benefice_final_cloture'),
  };
  return {
    source, du, au, ...detail,
    derniere_fin: fin ? fin.toISOString().slice(0, 10) : null,
    du_conseille: lendemain,
  };
};

// ------------------------------------------------------------
// Calcul des montants (même règle côté écran et côté serveur)
// ------------------------------------------------------------
const MODES = ['pct_chacun', 'pct_partage', 'fixe'];

/** Montants par personne (millimes) — pct_partage : reste d'arrondi sur les premiers. */
const repartir = ({ mode, taux, montant, benefice, nb }) => {
  if (!MODES.includes(mode)) throw new AppError('Mode : % chacun, % partagé ou montant fixe');
  if (!nb) throw new AppError('Choisissez au moins un bénéficiaire');
  if (mode === 'fixe') {
    const m = toM(montant);
    if (!(m > 0)) throw new AppError('Montant invalide');
    return Array(nb).fill(m);
  }
  const t = Number(taux);
  if (!(t > 0) || t > 100) throw new AppError('Pourcentage invalide (entre 0 et 100)');
  const baseM = Math.round(toM(benefice) * t / 100);
  if (mode === 'pct_chacun') return Array(nb).fill(baseM);
  const part = Math.floor(baseM / nb);
  let reste = baseM - part * nb;
  return Array.from({ length: nb }, () => part + (reste-- > 0 ? 1 : 0));
};

const fmtJour = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
const fmtTaux = (t) => String(Number(t)).replace('.', ',');
const libelleDe = ({ mode, taux, nom, du, au, nb }) => {
  const periode = `du ${fmtJour(du)} au ${fmtJour(au)}`;
  if (mode === 'fixe') return `Prime sur bénéfice ${nom} ${periode}`;
  if (mode === 'pct_partage') return `Prime ${fmtTaux(taux)} % bénéfice ${nom} partagé (${nb}) ${periode}`;
  return `Prime ${fmtTaux(taux)} % bénéfice ${nom} ${periode}`;
};

module.exports = {
  bornes, primesParSource, sommeFamillesM, apercu, repartir, libelleDe, lireSource, fromM,
};
