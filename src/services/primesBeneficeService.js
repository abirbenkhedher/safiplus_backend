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

/**
 * ✅ Filtre « imputé dans la période » d'une écriture de rémunération : sa date de RÉFÉRENCE
 * (mois concerné), à défaut la fin de période de la prime sur bénéfice, à défaut sa date.
 * Une prime de novembre donnée le 5 décembre est déduite du bénéfice de novembre.
 */
const filtreImputation = (d0, d1) => ({
  $or: [
    { dateReference: { $gte: d0, $lte: d1 } },
    { dateReference: null, 'sourceBenefice.au': { $gte: d0, $lte: d1 } },
    { dateReference: null, sourceBenefice: null, date: { $gte: d0, $lte: d1 } },
  ],
});
/** Date d'imputation d'une écriture (même règle). */
const dateImputation = (e) => e.dateReference || e.sourceBenefice?.au || e.date;

/** Primes actives (validées, ni contre-écriture ni annulées) imputées dans la période. */
const primesActives = async (periode, filtre = {}, extra = {}) => {
  const primes = await EcritureRemuneration.find({
    type: 'prime', statut: 'validee', annule: null,
    ...filtreImputation(periode[0], periode[1]),
    ...filtreBoutique(filtre), ...extra,
  }).select('montant sourceBenefice date dateReference reparateur libelle activite typePrime').lean();
  if (!primes.length) return [];
  const contre = await EcritureRemuneration.find({ annule: { $in: primes.map((p) => p._id) } }).select('annule').lean();
  const annulees = new Set(contre.map((x) => String(x.annule)));
  return primes.filter((p) => !annulees.has(String(p._id)));
};

/**
 * Primes de la période par source (millimes) :
 * { familles: Map(idFamille → M), categoriesRep: Map(idCatégorie → { famille, nom, m }),
 *   occasionM (toute l'occasion), occasionCats: Map(idCatégorie → M), totalM, nb }
 * Une prime « sélection » (plusieurs familles / catégories) est répartie selon sa repartition.
 */
/** Commissions « règles communes » de la période, part Atelier / Commerce (millimes). */
const commissionsReglesParActivite = async (from, to, filtre = {}) => {
  const [d0, d1] = bornes(from, to);
  const coms = await require('../models/Commission').find({
    sourceType: 'REGLE', statut: { $in: ['calculee', 'validee'] }, dateSource: { $gte: d0, $lte: d1 },
    ...(filtre.boutique ? { boutique: filtre.boutique } : {}),
  }).select('montant details').lean();
  let atelierM = 0; let commerceM = 0;
  for (const c of coms) {
    const m = toM(c.montant);
    const a = c.details?.parActivite;
    const aM = a ? toM(a.ATELIER) : ((c.details?.activites || ['ATELIER']).includes('COMMERCE') ? 0 : m);
    atelierM += aM; commerceM += m - aM;
  }
  return { atelierM, commerceM, nb: coms.length };
};

const primesParSource = async (from, to, filtre = {}) => {
  const primes = await primesActives(bornes(from, to), filtre);
  const familles = new Map();
  const categoriesRep = new Map();
  const occasionCats = new Map();
  let occasionM = 0;
  let totalM = 0;
  let commerceM = 0; // ✅ primes sur bénéfice du Commerce : hors bénéfice de l'atelier
  const ajouter = (map, k, m) => map.set(k, (map.get(k) || 0) + m);
  for (const p of primes) {
    const m = toM(p.montant);
    const s = p.sourceBenefice;
    if (s?.cible === 'selection' && Array.isArray(s.repartition) && s.repartition.length) {
      let reste = m;
      s.repartition.forEach((e, i) => {
        const part = i === s.repartition.length - 1 ? reste : Math.round(m * (Number(e.part) || 0));
        reste -= part;
        if (e.type === 'famille') ajouter(familles, String(e.id), part);
        else if (e.type === 'categorie') {
          const x = categoriesRep.get(String(e.id)) || { famille: String(e.famille), nom: e.nom, m: 0 };
          x.m += part;
          categoriesRep.set(String(e.id), x);
        } else if (e.type === 'occasionCategorie') ajouter(occasionCats, String(e.id), part);
        else if (e.type === 'occasion') occasionM += part;
        else totalM += part;
      });
    } else if (s?.cible === 'famille' && s.famille) {
      ajouter(familles, String(s.famille), m);
    } else if (s?.cible === 'occasion' && s.categorie) {
      ajouter(occasionCats, String(s.categorie), m);
    } else if (s?.cible === 'occasion') occasionM += m;
    else if (s?.cible === 'commerce') commerceM += m;
    else if (!s && p.activite === 'COMMERCE') commerceM += m; // ✅ prime saisie pour le Commerce
    else totalM += m;
  }
  // ✅ Commissions des règles communes Atelier & Commerce (calculées / validées, mois de référence) :
  //    comptées UNE fois, chaque activité porte sa part (details.parActivite)
  const reg = await commissionsReglesParActivite(from, to, filtre);
  totalM += reg.atelierM;
  commerceM += reg.commerceM;
  return { familles, categoriesRep, occasionM, occasionCats, totalM, commerceM, nb: primes.length, reglesAtelierM: reg.atelierM, reglesCommerceM: reg.commerceM };
};

/** Primes des familles de réparation (familles + catégories). */
const sommeFamillesM = (p) => [...p.familles.values()].reduce((t, m) => t + m, 0)
  + [...(p.categoriesRep || new Map()).values()].reduce((t, x) => t + x.m, 0);

// ------------------------------------------------------------
// Aperçu : bénéfice réel d'une source sur [du, au] (commissions et primes déjà données déduites)
// ------------------------------------------------------------
const CIBLES = ['famille', 'occasion', 'total', 'selection', 'commerce'];
const BASES = ['cloture', 'net'];
const OCC = 'VENTE_OCCASION';
const r3c = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const isJour = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const liste = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : String(v).split(',')).map(String).filter(Boolean);

const lireSource = async ({ cible, famille, categorie, familles, categories, base }) => {
  if (!CIBLES.includes(cible)) throw new AppError('Source : famille, occasion, total ou plusieurs familles / catégories');
  const b = BASES.includes(base) ? base : 'cloture';
  if (cible === 'selection') {
    // ✅ Plusieurs familles / catégories (réparations et vente occasion)
    const fams = [...new Set(liste(familles))];
    const cats = [...new Set(liste(categories))];
    if (!fams.length && !cats.length) throw new AppError('Choisissez au moins une famille ou une catégorie');
    const elements = [];
    const famIds = fams.filter((x) => x !== OCC);
    if (famIds.some((x) => !mongoose.isValidObjectId(x))) throw new AppError('Famille invalide');
    const famDocs = await Famille.find({ _id: { $in: famIds } }).select('nom').lean();
    if (famDocs.length !== famIds.length) throw new AppError('Famille introuvable', 404);
    for (const fd of famDocs) elements.push({ type: 'famille', id: String(fd._id), nom: fd.nom });
    if (fams.includes(OCC)) elements.push({ type: 'occasion', id: OCC, nom: 'Vente occasion' });
    if (cats.some((x) => !mongoose.isValidObjectId(x))) throw new AppError('Catégorie invalide');
    const { categorieOccasion } = require('../utils/categoriesOccasion');
    const Categorie = require('../models/Categorie');
    for (const id of cats) {
      const occ = await categorieOccasion(id);
      if (occ) {
        if (!fams.includes(OCC)) elements.push({ type: 'occasionCategorie', id: String(occ._id), nom: occ.nom }); // déjà comptée sinon
        continue;
      }
      const c = await Categorie.findById(id).select('nom famille').lean();
      if (!c) throw new AppError('Catégorie introuvable', 404);
      if (c.famille && famIds.includes(String(c.famille))) continue; // sa famille entière est déjà choisie
      elements.push({ type: 'categorie', id: String(c._id), nom: c.nom, famille: c.famille ? String(c.famille) : null });
    }
    const cleSelection = [b, ...elements.map((e) => `${e.type}:${e.id}`).sort()].join('|');
    return {
      cible, base: b, famille: null, categorie: null, elements, cleSelection,
      familles: fams, categories: cats, nom: elements.map((e) => e.nom).join(' + '),
    };
  }
  if (cible === 'occasion' && categorie) {
    // ✅ Une catégorie de la vente occasion (vente GSM occasion, vente PC occasion…)
    if (!mongoose.isValidObjectId(categorie)) throw new AppError('Catégorie occasion invalide');
    const c = await require('../utils/categoriesOccasion').categorieOccasion(categorie);
    if (!c) throw new AppError('Catégorie occasion introuvable', 404);
    return { cible, base: b, famille: null, categorie: c._id, nom: c.nom };
  }
  if (cible !== 'famille') return { cible, base: b, famille: null, categorie: null, nom: cible === 'occasion' ? 'Vente occasion' : cible === 'commerce' ? 'Commerce' : 'Bénéfice total' };
  if (!mongoose.isValidObjectId(famille)) throw new AppError('Famille invalide');
  const f = await Famille.findById(famille).select('nom').lean();
  if (!f) throw new AppError('Famille introuvable', 404);
  return { cible, base: b, famille: f._id, nom: f.nom };
};

/** Dernière prime (non annulée) sur cette source et cette base : la période suivante commence le lendemain. */
const derniereFin = async (source) => {
  const extra = { 'sourceBenefice.cible': source.cible };
  extra['sourceBenefice.base'] = source.base === 'net' ? 'net' : { $in: [null, 'cloture'] };
  if (source.famille) extra['sourceBenefice.famille'] = source.famille;
  // Occasion : chaque catégorie a sa propre suite de périodes (null = toute l'occasion)
  if (source.cible === 'occasion') extra['sourceBenefice.categorie'] = source.categorie || null;
  if (source.cible === 'selection') extra['sourceBenefice.cleSelection'] = source.cleSelection;
  const primes = await primesActives([new Date(0), new Date(8.64e15)], {}, extra);
  const fins = primes.map((p) => p.sourceBenefice?.au).filter(Boolean).map((d) => new Date(d).getTime());
  return fins.length ? new Date(Math.max(...fins)) : null;
};

// Champs du Bénéfice détaillé selon la base
const CHAMPS = {
  cloture: { nb: 'nb_cloturees', ca: 'ca_cloture', marge: 'marge_cloture', depenses: 'depenses_cloture', net: 'benefice_cloture', deja: 'primes_commissions_cloture', final: 'benefice_final_cloture' },
  net: { nb: 'nb_reparations', ca: 'ca', marge: 'marge_directe', depenses: 'depenses_total', net: 'benefice', deja: 'primes_commissions', final: 'benefice_final' },
};

const apercu = async (q) => {
  const { du, au } = q;
  const source = await lireSource(q);
  const fin = await derniereFin(source);
  const lendemain = fin ? new Date(fin.getTime() + 864e5).toISOString().slice(0, 10) : null;
  if (!isJour(du) || !isJour(au)) {
    // ✅ Catégories de la vente occasion (choix : vente GSM occasion, vente PC occasion…)
    const categoriesOccasion = await require('../utils/categoriesOccasion').categoriesOccasion('nom');
    return { source, derniere_fin: fin ? fin.toISOString().slice(0, 10) : null, du_conseille: lendemain, categories_occasion: categoriesOccasion };
  }
  if (du > au) throw new AppError('La date « du » doit précéder la date « au »');

  // ✅ Commerce : bénéfice du Commerce (ventes d'articles − coût − dépenses − part des charges
  //    communes − primes déjà données) ; une vente est acquise à sa date : clôturé = net
  if (source.cible === 'commerce') {
    const f = await require('./resultatActivitesService').financier(du, au);
    const c = f.commerce;
    return {
      source, du, au, base: source.base, nb: c.nb_documents || 0, ca: c.ca, marge_directe: c.marge_brute,
      depenses: r3c(c.depenses_affectees + c.charges_communes), benefice_net: c.benefice_net,
      primes_deja: c.primes_commissions, benefice: c.benefice_final,
      elements: [{ type: 'commerce', id: 'COMMERCE', benefice: c.benefice_final, nb: c.nb_documents || 0 }],
      derniere_fin: fin ? fin.toISOString().slice(0, 10) : null, du_conseille: lendemain,
    };
  }
  const stats = await require('./statistiquesService').getBeneficeFamilles(du, au);
  // Lignes du Bénéfice détaillé concernées
  const ligneDe = (e) => {
    if (e.type === 'famille') return stats.familles.find((f) => f.cle === e.id) || null;
    if (e.type === 'occasion') return stats.famille_occasion || null;
    if (e.type === 'occasionCategorie') return (stats.famille_occasion?.categories || []).find((c) => c.cle === e.id) || null;
    if (e.type === 'categorie') {
      const f = stats.familles.find((x) => x.cle === (e.famille || '__sans_famille__'));
      return (f?.categories || []).find((c) => c.categorie === e.nom) || null;
    }
    return null;
  };
  let elements;
  if (source.cible === 'selection') elements = source.elements;
  else if (source.cible === 'famille') elements = [{ type: 'famille', id: String(source.famille) }];
  else if (source.cible === 'occasion' && source.categorie) elements = [{ type: 'occasionCategorie', id: String(source.categorie) }];
  else if (source.cible === 'occasion') elements = [{ type: 'occasion', id: OCC }];
  else elements = null; // total
  const lignes = elements ? elements.map((e) => ({ e, l: ligneDe(e) })) : [{ e: { type: 'total' }, l: stats.totaux_avec_occasion || stats.totaux }];

  // ✅ Base : bénéfice net clôturé (réparations sorties réparées et payées ; occasion : appareils
  //    remis au client) ou bénéfice net (réparations réalisées) — après commissions et primes déjà données
  const C = CHAMPS[source.base] || CHAMPS.cloture;
  const somme = (k) => Math.round(lignes.reduce((t, x) => t + (Number(x.l?.[k]) || 0), 0) * 1000) / 1000;
  const detail = {
    base: source.base,
    nb: lignes.reduce((t, x) => t + (Number(x.l?.[C.nb]) || 0), 0),
    ca: somme(C.ca),
    marge_directe: somme(C.marge),
    depenses: somme(C.depenses),
    benefice_net: somme(C.net),
    primes_deja: somme(C.deja), // primes déjà données + commissions imputables
    benefice: somme(C.final),
    // Poids de chaque élément (bénéfice positif) : répartition de la prime dans les statistiques
    elements: lignes.map(({ e, l }) => ({ ...e, benefice: Number(l?.[C.final]) || 0, nb: Number(l?.[C.nb]) || 0 })),
  };
  return {
    source, du, au, ...detail,
    derniere_fin: fin ? fin.toISOString().slice(0, 10) : null,
    du_conseille: lendemain,
  };
};

/** Part de chaque élément (au prorata du bénéfice positif, sinon des unités, sinon égale). */
const repartitionDe = (elements) => {
  if (!elements?.length) return null;
  const essais = [(e) => Math.max(0, e.benefice), (e) => Math.max(0, e.nb), () => 1];
  let poids = [];
  for (const p of essais) { poids = elements.map(p); if (poids.some((x) => x > 0)) break; }
  const tot = poids.reduce((t, x) => t + x, 0);
  return elements.map((e, i) => ({ type: e.type, id: e.id, famille: e.famille || null, nom: e.nom || '', part: poids[i] / tot }));
};

// ------------------------------------------------------------
// Calcul des montants (même règle côté écran et côté serveur)
// ------------------------------------------------------------
const MODES = ['pct_chacun', 'pct_partage', 'fixe', 'unite_chacun', 'unite_partage'];

/** Montants par personne (millimes) — partagé : reste d'arrondi sur les premiers. */
const repartir = ({ mode, taux, montant, benefice, nb, unites = 0 }) => {
  if (!MODES.includes(mode)) throw new AppError('Mode : % chacun, % partagé, montant fixe ou montant par unité');
  if (!nb) throw new AppError('Choisissez au moins un bénéficiaire');
  const partager = (totM) => {
    const part = Math.floor(totM / nb);
    let reste = totM - part * nb;
    return Array.from({ length: nb }, () => part + (reste-- > 0 ? 1 : 0));
  };
  if (mode === 'fixe') {
    const m = toM(montant);
    if (!(m > 0)) throw new AppError('Montant invalide');
    return Array(nb).fill(m);
  }
  if (mode === 'unite_chacun' || mode === 'unite_partage') {
    // ✅ Montant fixe par unité éligible (réparation clôturée / reçue, appareil vendu)
    const m = toM(montant);
    if (!(m > 0)) throw new AppError('Montant par unité invalide');
    if (!(unites > 0)) throw new AppError('Aucune unité (réparation ou appareil vendu) sur cette période');
    const totM = m * unites;
    return mode === 'unite_chacun' ? Array(nb).fill(totM) : partager(totM);
  }
  const t = Number(taux);
  if (!(t > 0) || t > 100) throw new AppError('Pourcentage invalide (entre 0 et 100)');
  const baseM = Math.round(toM(benefice) * t / 100);
  if (mode === 'pct_chacun') return Array(nb).fill(baseM);
  return partager(baseM);
};

const fmtJour = (s) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
const fmtTaux = (t) => String(Number(t)).replace('.', ',');
const libelleDe = ({ mode, taux, montant, unites, nom, du, au, nb, base }) => {
  const periode = `du ${fmtJour(du)} au ${fmtJour(au)}`;
  const quel = base === 'net' ? 'bénéfice net' : 'bénéfice';
  if (mode === 'fixe') return `Prime sur ${quel} ${nom} ${periode}`;
  if (mode === 'unite_chacun') return `Prime ${fmtTaux(montant)} DT × ${unites} ${nom} ${periode}`;
  if (mode === 'unite_partage') return `Prime ${fmtTaux(montant)} DT × ${unites} ${nom} partagé (${nb}) ${periode}`;
  if (mode === 'pct_partage') return `Prime ${fmtTaux(taux)} % ${quel} ${nom} partagé (${nb}) ${periode}`;
  return `Prime ${fmtTaux(taux)} % ${quel} ${nom} ${periode}`;
};

module.exports = {
  bornes, filtreImputation, dateImputation, primesParSource, sommeFamillesM, apercu, repartir, repartitionDe, libelleDe, lireSource, fromM, OCC,
};
