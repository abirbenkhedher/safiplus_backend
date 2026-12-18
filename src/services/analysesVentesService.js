const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const DocumentVente = require('../models/DocumentVente');
const NoeudCatalogue = require('../models/NoeudCatalogue');
const Stock = require('../models/Stock');
const Boutique = require('../models/Boutique');
const User = require('../models/User');
const { toM, fromM } = require('../utils/money');
const { AppError } = require('../utils/appError');
const { parametres } = require('./catalogueService');

// ============================================================
// ✅ ANALYSES COMMERCIALES (cahier Commerce déc. 2026, Parties IV et V)
// Une vente est comptée une seule fois, comme partout ailleurs :
//  - factures et tickets validés, moins les avoirs ; lignes de réparation exclues (Atelier) ;
//  - quantité et coût nets des RETOURS (avoir avec retour en stock) ; un avoir « argent seulement »
//    réduit le CA, pas la quantité ni le coût ;
//  - coût = coût moyen (CMUP / FIFO) figé à la vente.
// Axes : article, rayon / famille / catégorie / sous-catégorie (niveaux 1 à 4 du classement),
// client, vendeur (commercial de la vente, à défaut son auteur), boutique. Filtres combinables, avec inclusion ET exclusion
// de niveaux du classement.
// ============================================================
const AXES = ['article', 'niveau1', 'niveau2', 'niveau3', 'niveau4', 'client', 'vendeur', 'boutique'];
const TRIS = ['qte', 'ca', 'marge', 'taux'];
const SANS = '__sans__';
const HORS = '__hors_articles__';
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const liste = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : String(v).split(','))
  .map((x) => String(x).trim()).filter(Boolean);
const ids = (v) => liste(v).filter((x) => mongoose.isValidObjectId(x));
const oids = (v) => ids(v).map((x) => new mongoose.Types.ObjectId(x));

/** Coûts, marges et valeurs de stock : seulement pour les personnes autorisées. */
const voitMarges = (user) => ['ADMIN', 'SUPER_ADMIN'].includes(user?.role)
  || (user?.permissions || []).some((p) => ['voir_marges', 'statistiques', 'rapports', 'rapport_commercial'].includes(p));
const CHAMPS_SENSIBLES = ['cout', 'marge', 'taux_marge', 'valeur_stock'];
const masquer = (o) => { if (o) for (const k of CHAMPS_SENSIBLES) delete o[k]; return o; };

/** Filtres lus dans la requête. */
const lireFiltres = (q = {}) => ({
  boutiques: oids(q.boutiques || q.boutique),
  inclure: ids(q.inclure),
  exclure: ids(q.exclure),
  articles: liste(q.articles), // id ou référence
  clients: oids(q.clients || q.client),
  vendeurs: oids(q.vendeurs || q.vendeur),
  typeDoc: ['FACTURE', 'TICKET'].includes(q.typeDoc) ? q.typeDoc : null,
  nonClasses: q.nonClasses === 'true' || q.nonClasses === true,
});

// ------------------------------------------------------------
// Classement (arbre) : chaîne des niveaux de chaque nœud
// ------------------------------------------------------------
const chargerArbre = async () => {
  const [noeuds, params] = await Promise.all([NoeudCatalogue.find({}).select('nom chemin niveau ancetres parent isActive').lean(), parametres()]);
  const parId = new Map(noeuds.map((n) => [String(n._id), n]));
  const chaine = (id) => {
    const n = id ? parId.get(String(id)) : null;
    if (!n) return [];
    return [...(n.ancetres || []).map(String), String(n._id)];
  };
  return { noeuds, parId, chaine, niveaux: params.niveaux };
};

/** L'article passe-t-il les filtres de classement ? (chaîne = ids des niveaux de son nœud) */
const passeClassement = (ch, f) => {
  if (f.nonClasses && ch.length) return false;
  if (f.inclure.length && !ch.some((x) => f.inclure.includes(x))) return false;
  if (f.exclure.length && ch.some((x) => f.exclure.includes(x))) return false;
  return true;
};

// ------------------------------------------------------------
// Lignes de vente de la période
// ------------------------------------------------------------
const lignesVentes = async (from, to, f, arbre) => {
  const match = { type: { $in: ['FACTURE', 'TICKET', 'AVOIR'] }, statut: 'valide', isDeleted: false, date: { $gte: from, $lte: to } };
  if (f.boutiques.length) match.boutique = { $in: f.boutiques };
  if (f.clients.length) match.client = { $in: f.clients };
  // ✅ Vendeur = commercial de la vente (anciens documents sans commercial : leur auteur)
  if (f.vendeurs.length) match.$or = [{ commercial: { $in: f.vendeurs } }, { commercial: null, createdBy: { $in: f.vendeurs } }];
  // Type de vente : facture ou ticket (les avoirs suivent le type de la vente d'origine inconnue → gardés)
  if (f.typeDoc) match.type = { $in: [f.typeDoc, 'AVOIR'] };
  const docs = await DocumentVente.find(match)
    .select('type numero date boutique client clientSnapshot createdBy commercial lignes.type lignes.stock lignes.quantite lignes.montantHT lignes.montantTTC lignes.coutUnitaire lignes.retourStock lignes.designation')
    .lean();
  const stockIds = [...new Set(docs.flatMap((d) => (d.lignes || []).filter((l) => l.stock).map((l) => String(l.stock))))];
  const stocks = await Stock.find({ _id: { $in: stockIds } })
    .select('designation reference code catalogue typeArticle marque modele qualite boutique')
    .populate('typeArticle marque modele qualite', 'nom').lean();
  const stockDe = new Map(stocks.map((s) => [String(s._id), s]));
  const filtreArticles = f.articles.length ? new Set(f.articles) : null;
  const classementActif = f.inclure.length || f.exclure.length || f.nonClasses;

  const out = [];
  for (const d of docs) {
    const s = d.type === 'AVOIR' ? -1 : 1;
    for (const l of d.lignes || []) {
      if (l.type === 'reparation') continue;
      const st = l.stock ? stockDe.get(String(l.stock)) : null;
      const ch = st ? arbre.chaine(st.catalogue) : [];
      if (filtreArticles && !(st && (filtreArticles.has(String(st._id)) || (st.reference && filtreArticles.has(st.reference))))) continue;
      if (classementActif && (!st || !passeClassement(ch, f))) continue;
      const retour = d.type !== 'AVOIR' || (l.type === 'article' && l.retourStock);
      const avecCout = l.type === 'article' && retour && l.coutUnitaire !== null && l.coutUnitaire !== undefined;
      out.push({
        doc: d._id, type: d.type, date: d.date, boutique: d.boutique,
        client: d.client ? String(d.client) : null, clientNom: d.clientSnapshot?.nom || 'Client',
        vendeur: d.commercial || d.createdBy ? String(d.commercial || d.createdBy) : null,
        st, ch,
        qte: retour ? s * Number(l.quantite || 0) : 0,
        htM: s * toM(l.montantHT), ttcM: s * toM(l.montantTTC),
        coutM: avecCout ? s * Math.round(toM(l.coutUnitaire) * Number(l.quantite)) : 0,
        sansCout: l.type === 'article' && retour && !avecCout,
        designation: l.designation || '',
      });
    }
  }
  return out;
};

/** Clé de regroupement d'un article : sa référence (fusion des boutiques), sinon sa fiche. */
const cleArticle = (st) => (st?.reference ? `ref:${st.reference}` : st ? `id:${st._id}` : HORS);

const cleDe = (axe, l) => {
  if (axe === 'article') return cleArticle(l.st);
  if (axe.startsWith('niveau')) {
    if (!l.st) return HORS;
    return l.ch[Number(axe.slice(6)) - 1] || SANS;
  }
  if (axe === 'client') return l.client || SANS;
  if (axe === 'vendeur') return l.vendeur || SANS;
  if (axe === 'boutique') return String(l.boutique || SANS);
  return SANS;
};

const vide = () => ({ qte: 0, htM: 0, ttcM: 0, coutM: 0, sansCout: 0, docs: new Set(), derniere: null });
const cumuler = (acc, l) => {
  acc.qte += l.qte; acc.htM += l.htM; acc.ttcM += l.ttcM; acc.coutM += l.coutM; if (l.sansCout) acc.sansCout += 1;
  acc.docs.add(String(l.doc));
  if (l.type !== 'AVOIR' && (!acc.derniere || l.date > acc.derniere)) acc.derniere = l.date;
};
const chiffres = (a) => ({
  qte: r3(a.qte), ca_ht: fromM(a.htM), ca_ttc: fromM(a.ttcM), cout: fromM(a.coutM), marge: fromM(a.htM - a.coutM),
  taux_marge: pct(a.htM - a.coutM, a.htM), nb_documents: a.docs.size, lignes_sans_cout: a.sansCout,
  derniere_vente: a.derniere,
});

// ------------------------------------------------------------
// Stocks actuels (pour l'article et chaque niveau du classement)
// ------------------------------------------------------------
const stocksActuels = async (f, arbre) => {
  const q = { isActive: { $ne: false } };
  if (f.boutiques.length) q.boutique = { $in: f.boutiques };
  const stocks = await Stock.find(q)
    .select('designation reference code catalogue quantite cmp coutUnitaire boutique typeArticle marque modele qualite')
    .populate('typeArticle marque modele qualite', 'nom').lean();
  const filtreArticles = f.articles.length ? new Set(f.articles) : null;
  return stocks.filter((st) => {
    if (filtreArticles && !(filtreArticles.has(String(st._id)) || (st.reference && filtreArticles.has(st.reference)))) return false;
    return passeClassement(arbre.chaine(st.catalogue), f);
  });
};
const valeurM = (st) => Math.round(Math.max(0, Number(st.quantite) || 0) * toM(st.cmp ?? st.coutUnitaire ?? 0));

// ------------------------------------------------------------
// Noms des clés
// ------------------------------------------------------------
const nommer = async (axe, cles, arbre, articles) => {
  const noms = new Map();
  if (axe === 'article') {
    for (const [k, st] of articles) noms.set(k, { nom: Stock.nomDe(st), reference: st.reference || '', code: st.code || '', chaine: arbre.chaine(st.catalogue) });
  } else if (axe.startsWith('niveau')) {
    for (const k of cles) {
      const n = arbre.parId.get(k);
      if (n) noms.set(k, { nom: n.nom, chemin: n.chemin, noeud: k, archive: n.isActive === false });
    }
    noms.set(SANS, { nom: `Sans ${String(arbre.niveaux[Number(axe.slice(6)) - 1] || 'niveau').toLowerCase()}` });
  } else if (axe === 'vendeur') {
    const us = await User.find({ _id: { $in: cles.filter((k) => mongoose.isValidObjectId(k)) } }).select('username firstName lastName').lean();
    us.forEach((u) => noms.set(String(u._id), { nom: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username }));
  } else if (axe === 'boutique') {
    const bs = await Boutique.find({ _id: { $in: cles.filter((k) => mongoose.isValidObjectId(k)) } }).select('nom code').lean();
    bs.forEach((b) => noms.set(String(b._id), { nom: b.nom }));
  }
  noms.set(HORS, { nom: 'Hors articles (services, lignes libres)' });
  if (!noms.has(SANS)) noms.set(SANS, { nom: axe === 'client' ? 'Client inconnu' : 'Non précisé' });
  return noms;
};

const comparer = (tri, ordre) => {
  const champ = { qte: 'qte', ca: 'ca_ht', marge: 'marge', taux: 'taux_marge' }[tri] || 'ca_ht';
  const s = ordre === 'asc' ? 1 : -1;
  return (a, b) => s * ((a[champ] ?? -Infinity) - (b[champ] ?? -Infinity)) || String(a.nom).localeCompare(String(b.nom));
};

// ------------------------------------------------------------
// ✅ PALMARÈS
// ------------------------------------------------------------
const palmares = async ({ from, to, query = {}, user }) => {
  const axe = AXES.includes(query.axe) ? query.axe : 'article';
  const marges = voitMarges(user);
  let tri = TRIS.includes(query.tri) ? query.tri : 'ca';
  if (!marges && (tri === 'marge' || tri === 'taux')) tri = 'ca';
  const ordre = query.ordre === 'asc' ? 'asc' : 'desc';
  const f = lireFiltres(query);
  const arbre = await chargerArbre();
  const [lignes, stocks] = await Promise.all([lignesVentes(from, to, f, arbre), stocksActuels(f, arbre)]);

  const groupes = new Map();
  const articles = new Map();
  for (const l of lignes) {
    const k = cleDe(axe, l);
    if (!groupes.has(k)) groupes.set(k, vide());
    cumuler(groupes.get(k), l);
    if (l.st && !articles.has(cleArticle(l.st))) articles.set(cleArticle(l.st), l.st);
    if (axe === 'client' && l.client && !articles.has(`client:${l.client}`)) articles.set(`client:${l.client}`, { nom: l.clientNom });
  }
  // Stock actuel et sa valeur : par article (toutes boutiques filtrées) et par niveau
  const stockPar = new Map();
  const ajouterStock = (k, st) => {
    const x = stockPar.get(k) || { q: 0, vM: 0 };
    x.q += Number(st.quantite) || 0; x.vM += valeurM(st);
    stockPar.set(k, x);
  };
  for (const st of stocks) {
    if (axe === 'article') {
      ajouterStock(cleArticle(st), st);
      if (!articles.has(cleArticle(st))) articles.set(cleArticle(st), st);
    } else if (axe.startsWith('niveau')) {
      ajouterStock(arbre.chaine(st.catalogue)[Number(axe.slice(6)) - 1] || SANS, st);
    }
  }
  const avecStock = axe === 'article' || axe.startsWith('niveau');
  // Article : ceux en stock sans vente apparaissent aussi (quantité 0) — utile aux « moins vendus »
  if (avecStock && query.avecInvendus !== 'false') {
    for (const k of stockPar.keys()) if (!groupes.has(k) && (stockPar.get(k).q > 0)) groupes.set(k, vide());
  }
  const noms = await nommer(axe, [...groupes.keys()], arbre, axe === 'article' ? articles : new Map());
  const totalHT = [...groupes.values()].reduce((t, g) => t + g.htM, 0);
  let rows = [...groupes.entries()].map(([k, g]) => {
    const n = axe === 'client' ? (articles.get(`client:${k}`) ? { nom: articles.get(`client:${k}`).nom } : noms.get(k)) : noms.get(k);
    const row = { cle: k, nom: n?.nom || '—', ...chiffres(g), part_ca: pct(g.htM, totalHT) };
    if (n?.reference !== undefined) row.reference = n.reference;
    if (n?.noeud) { row.noeud = n.noeud; row.chemin = n.chemin; row.archive = n.archive; }
    if (axe === 'article') {
      const ch = n?.chaine || [];
      row.classement = ch.map((id) => arbre.parId.get(id)?.nom).filter(Boolean);
      row.noeud_article = ch[ch.length - 1] || null;
    }
    if (avecStock) {
      const s = stockPar.get(k) || { q: 0, vM: 0 };
      row.stock = r3(s.q); row.valeur_stock = fromM(s.vM);
    }
    return marges ? row : masquer(row);
  });
  // Recherche rapide (nom / référence)
  const recherche = String(query.recherche || '').trim().toLowerCase();
  if (recherche) rows = rows.filter((r) => `${r.nom} ${r.reference || ''}`.toLowerCase().includes(recherche));
  rows.sort(comparer(tri, ordre));
  const limite = Math.min(2000, Math.max(1, Number(query.limite) || 500));
  const tout = vide();
  lignes.forEach((l) => cumuler(tout, l));
  const total = { ...chiffres(tout), ...(avecStock ? { stock: r3([...stockPar.values()].reduce((t, s) => t + s.q, 0)), valeur_stock: fromM([...stockPar.values()].reduce((t, s) => t + s.vM, 0)) } : {}) };
  return {
    periode: { from, to }, axe, tri, ordre, niveaux: arbre.niveaux, marges,
    total: marges ? total : masquer(total),
    nb: rows.length, lignes: rows.slice(0, limite),
  };
};

// ------------------------------------------------------------
// ✅ SANTÉ DES ARTICLES (rotation) — décision d'achat, promotion, déstockage
// ------------------------------------------------------------
const SEUILS = { reappro: 7, forte: 30, faible: 90 }; // jours de stock restants (couverture)
const OBSERVATIONS = {
  dormant: 'Stock dormant',
  reappro: 'Réapprovisionnement à étudier',
  forte: 'Forte rotation',
  normale: 'Rotation normale',
  faible: 'Faible rotation',
  rupture: 'Vendu, plus en stock',
};
const sante = async ({ from, to, query = {}, user }) => {
  const marges = voitMarges(user);
  const f = lireFiltres(query);
  const arbre = await chargerArbre();
  const jours = Math.max(1, Math.round((to - from) / 86400000));
  const [lignes, stocks] = await Promise.all([lignesVentes(from, to, f, arbre), stocksActuels(f, arbre)]);
  // Consommation de l'atelier (pièces posées) : une pièce utilisée en réparation n'est pas dormante
  const { mesurerPeriode } = require('./statsCatalogueService');
  const atelier = await mesurerPeriode({ from, to });

  const par = new Map();
  const de = (st) => {
    const k = cleArticle(st);
    if (!par.has(k)) par.set(k, { st, v: vide(), stock: 0, vM: 0, atelier: 0, ids: [] });
    return par.get(k);
  };
  for (const st of stocks) {
    const x = de(st);
    x.stock += Number(st.quantite) || 0; x.vM += valeurM(st); x.ids.push(String(st._id));
    x.atelier += (atelier.get(String(st._id))?.atelierM || 0) / 1000;
  }
  for (const l of lignes) if (l.st) cumuler(de(l.st).v, l);

  // Dernière vente, toutes périodes confondues (un article dormant depuis quand ?)
  const tousIds = [...par.values()].flatMap((x) => x.ids).map((id) => new mongoose.Types.ObjectId(id));
  const derniere = tousIds.length ? await DocumentVente.aggregate([
    { $match: { type: { $in: ['FACTURE', 'TICKET'] }, statut: 'valide', isDeleted: false, 'lignes.stock': { $in: tousIds } } },
    { $unwind: '$lignes' },
    { $match: { 'lignes.stock': { $in: tousIds } } },
    { $group: { _id: '$lignes.stock', d: { $max: '$date' } } },
  ]) : [];
  const derniereDe = new Map(derniere.map((x) => [String(x._id), x.d]));

  const articles = [];
  for (const [k, x] of par) {
    const c = chiffres(x.v);
    const sorties = Math.max(0, c.qte) + Math.max(0, x.atelier);
    if (x.stock <= 0 && sorties <= 0 && c.ca_ht === 0) continue; // ni stock ni mouvement
    const parJour = sorties / jours;
    const couverture = parJour > 0 ? Math.round((Math.max(0, x.stock) / parJour) * 10) / 10 : null;
    let obs;
    if (sorties <= 0) obs = 'dormant';
    else if (x.stock <= 0) obs = 'rupture';
    else if (couverture < SEUILS.reappro) obs = 'reappro';
    else if (couverture < SEUILS.forte) obs = 'forte';
    else if (couverture < SEUILS.faible) obs = 'normale';
    else obs = 'faible';
    const dates = x.ids.map((id) => derniereDe.get(id)).filter(Boolean);
    const ch = arbre.chaine(x.st.catalogue);
    const row = {
      cle: k, nom: Stock.nomDe(x.st), reference: x.st.reference || '', classement: ch.map((id) => arbre.parId.get(id)?.nom).filter(Boolean),
      stock: r3(x.stock), valeur_stock: fromM(x.vM), vendus: c.qte, atelier: r3(x.atelier), ca_ttc: c.ca_ttc, ca_ht: c.ca_ht, cout: c.cout, marge: c.marge, taux_marge: c.taux_marge,
      couverture_jours: couverture, derniere_vente: dates.length ? new Date(Math.max(...dates.map((d) => new Date(d).getTime()))) : null,
      observation: obs, libelle: OBSERVATIONS[obs],
      a_perte: c.qte > 0 && c.marge < 0,
    };
    articles.push(marges ? row : masquer(row));
  }
  articles.sort((a, b) => b.vendus - a.vendus || String(a.nom).localeCompare(String(b.nom)));
  const compte = (pred) => articles.filter(pred).length;
  return {
    periode: { from, to, jours }, marges, seuils: SEUILS, observations: OBSERVATIONS, niveaux: arbre.niveaux,
    resume: {
      articles: articles.length,
      ...Object.fromEntries(Object.keys(OBSERVATIONS).map((o) => [o, compte((a) => a.observation === o)])),
      a_perte: compte((a) => a.a_perte),
      ...(marges ? { valeur_dormante: fromM(articles.filter((a) => a.observation === 'dormant').reduce((t, a) => t + toM(a.valeur_stock), 0)) } : {}),
    },
    articles,
  };
};

// ------------------------------------------------------------
// ✅ ÉVOLUTION (graphique) : CA HT / marge / quantités par jour, semaine ou mois
// ------------------------------------------------------------
const cleTemps = (d, pas) => {
  const x = new Date(d);
  if (pas === 'mois') return x.toISOString().slice(0, 7);
  if (pas === 'semaine') {
    const j = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()));
    j.setUTCDate(j.getUTCDate() - ((j.getUTCDay() + 6) % 7)); // lundi
    return j.toISOString().slice(0, 10);
  }
  return x.toISOString().slice(0, 10);
};
const evolution = async ({ from, to, query = {}, user }) => {
  const marges = voitMarges(user);
  const pas = ['jour', 'semaine', 'mois'].includes(query.pas) ? query.pas : (to - from > 62 * 864e5 ? 'mois' : 'jour');
  const f = lireFiltres(query);
  const arbre = await chargerArbre();
  const lignes = await lignesVentes(from, to, f, arbre);
  const m = new Map();
  for (const l of lignes) {
    const k = cleTemps(l.date, pas);
    if (!m.has(k)) m.set(k, vide());
    cumuler(m.get(k), l);
  }
  const points = [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, a]) => {
    const c = chiffres(a);
    const p = { periode: k, qte: c.qte, ca_ttc: c.ca_ttc, ca_ht: c.ca_ht, marge: c.marge };
    return marges ? p : masquer(p);
  });
  return { pas, marges, points };
};

// ------------------------------------------------------------
// ✅ COMPARAISON DE DEUX PÉRIODES (A = référence, B = comparée ; évolution = (B − A) / A)
// ------------------------------------------------------------
const evol = (a, b) => (a ? Math.round(((b - a) / Math.abs(a)) * 1000) / 10 : b ? null : 0);
const comparaison = async ({ a, b, query = {}, user, financier = null }) => {
  const marges = voitMarges(user);
  const [pa, pb] = await Promise.all([
    palmares({ from: a[0], to: a[1], query: { ...query, avecInvendus: 'false', limite: 2000, recherche: '' }, user }),
    palmares({ from: b[0], to: b[1], query: { ...query, avecInvendus: 'false', limite: 2000, recherche: '' }, user }),
  ]);
  const cles = new Map();
  for (const r of pa.lignes) cles.set(r.cle, { cle: r.cle, nom: r.nom, reference: r.reference, noeud: r.noeud, a: r, b: null });
  for (const r of pb.lignes) {
    const x = cles.get(r.cle) || { cle: r.cle, nom: r.nom, reference: r.reference, noeud: r.noeud, a: null };
    x.b = r; cles.set(r.cle, x);
  }
  const champs = marges ? ['qte', 'ca_ttc', 'ca_ht', 'marge'] : ['qte', 'ca_ttc', 'ca_ht']; // CA TTC mis en avant (HT gardé)
  const bloc = (r) => Object.fromEntries(champs.map((c) => [c, r ? r[c] || 0 : 0]));
  let lignes = [...cles.values()].map((x) => {
    const A = bloc(x.a); const B = bloc(x.b);
    return { cle: x.cle, nom: x.nom, reference: x.reference, noeud: x.noeud, a: A, b: B, evolution: Object.fromEntries(champs.map((c) => [c, evol(A[c], B[c])])), ecart: Object.fromEntries(champs.map((c) => [c, r3(B[c] - A[c])])) };
  });
  const recherche = String(query.recherche || '').trim().toLowerCase();
  if (recherche) lignes = lignes.filter((r) => `${r.nom} ${r.reference || ''}`.toLowerCase().includes(recherche));
  lignes.sort((x, y) => Math.abs(y.ecart.ca_ttc) - Math.abs(x.ecart.ca_ttc));
  const totA = bloc(pa.total); const totB = bloc(pb.total);
  // Indicateurs financiers (CA, marge, dépenses, bénéfice) : seulement avec le droit « statistiques »
  let indicateurs = null;
  if (financier) {
    const col = financier.colonne;
    const [fa, fb] = [financier.a[col], financier.b[col]];
    const ind = (cle, libelle, x, y) => ({ cle, libelle, a: x, b: y, ecart: r3(y - x), evolution: evol(x, y) });
    indicateurs = [
      ind('ca', "Chiffre d'affaires HT", fa.ca, fb.ca),
      ind('marge', 'Marge brute', fa.marge_brute, fb.marge_brute),
      ind('depenses', 'Dépenses (affectées + charges communes)', r3(fa.depenses_affectees + fa.charges_communes), r3(fb.depenses_affectees + fb.charges_communes)),
      ind('benefice_net', 'Bénéfice net', fa.benefice_net, fb.benefice_net),
      ind('benefice_final', 'Bénéfice final', fa.benefice_final, fb.benefice_final),
    ];
  }
  return {
    axe: pa.axe, marges, a: { from: a[0], to: a[1] }, b: { from: b[0], to: b[1] },
    total: { a: totA, b: totB, evolution: Object.fromEntries(champs.map((c) => [c, evol(totA[c], totB[c])])) },
    indicateurs, nb: lignes.length, lignes: lignes.slice(0, Math.min(2000, Number(query.limite) || 500)),
  };
};

// ------------------------------------------------------------
// ✅ EXPORT EXCEL : exactement les lignes affichées (mêmes filtres, même tri)
// ------------------------------------------------------------
const feuille = (wb, titre, colonnes, lignes, totaux = null) => {
  const ws = wb.addWorksheet(titre.slice(0, 31));
  ws.columns = colonnes.map((c) => ({ header: c.label, key: c.key, width: c.width || (c.key === 'nom' ? 42 : 14) }));
  ws.getRow(1).font = { bold: true };
  for (const l of lignes) ws.addRow(colonnes.map((c) => (typeof c.v === 'function' ? c.v(l) : l[c.key] ?? '')));
  if (totaux) { const r = ws.addRow(colonnes.map((c, i) => (i === 0 ? 'Total' : typeof c.t === 'function' ? c.t(totaux) : ''))); r.font = { bold: true }; }
  colonnes.forEach((c, i) => { if (c.num) ws.getColumn(i + 1).numFmt = c.num; });
  return ws;
};
const DT = '#,##0.000';
const dateFr = (d) => (d ? new Date(d).toLocaleDateString('fr-FR') : '');

const excelPalmares = (r) => {
  const wb = new ExcelJS.Workbook();
  const cols = [
    { key: 'nom', label: 'Libellé' },
    ...(r.axe === 'article' ? [{ key: 'reference', label: 'Référence' }, { key: 'classement', label: 'Classement', width: 36, v: (l) => (l.classement || []).join(' › ') }] : []),
    { key: 'qte', label: 'Qté vendue nette', t: (t) => t.qte },
    { key: 'ca_ht', label: 'CA HT', num: DT, t: (t) => t.ca_ht },
    { key: 'ca_ttc', label: 'CA TTC', num: DT, t: (t) => t.ca_ttc },
    ...(r.marges ? [
      { key: 'cout', label: 'Coût HT', num: DT, t: (t) => t.cout },
      { key: 'marge', label: 'Marge brute', num: DT, t: (t) => t.marge },
      { key: 'taux_marge', label: 'Marge %', t: (t) => t.taux_marge },
    ] : []),
    { key: 'part_ca', label: 'Part du CA %' },
    ...('stock' in (r.total || {}) ? [{ key: 'stock', label: 'Stock', t: (t) => t.stock }, ...(r.marges ? [{ key: 'valeur_stock', label: 'Valeur du stock', num: DT, t: (t) => t.valeur_stock }] : [])] : []),
    { key: 'derniere_vente', label: 'Dernière vente', v: (l) => dateFr(l.derniere_vente) },
  ];
  feuille(wb, 'Palmarès', cols, r.lignes, r.total);
  return wb;
};
/**
 * ✅ Vues de « Santé des articles » (écran et Excel) :
 *  plus / moins rentables classés par marge brute en DT (critere 'marge') ou par taux de marge (critere 'taux').
 */
const filtrerSante = (articles, vue, critere = 'marge') => {
  const l = articles.slice();
  const val = (a) => Number(critere === 'taux' ? a.taux_marge : a.marge) || 0;
  if (vue === 'plus_vendus') return l.filter((a) => a.vendus > 0).sort((a, b) => b.vendus - a.vendus);
  if (vue === 'moins_vendus') return l.filter((a) => a.stock > 0).sort((a, b) => a.vendus - b.vendus || b.stock - a.stock);
  if (vue === 'plus_rentables') return l.filter((a) => a.vendus > 0).sort((a, b) => val(b) - val(a) || (b.marge || 0) - (a.marge || 0));
  if (vue === 'moins_rentables') return l.filter((a) => a.vendus > 0).sort((a, b) => val(a) - val(b) || (a.marge || 0) - (b.marge || 0));
  if (vue === 'a_perte') return l.filter((a) => a.a_perte).sort((a, b) => (a.marge || 0) - (b.marge || 0));
  if (!vue || vue === 'tous') return l;
  return l.filter((a) => a.observation === vue);
};

const excelSante = (r, lignes) => {
  const wb = new ExcelJS.Workbook();
  feuille(wb, 'Santé des articles', [
    { key: 'nom', label: 'Article' }, { key: 'reference', label: 'Référence' },
    { key: 'classement', label: 'Classement', width: 36, v: (l) => (l.classement || []).join(' › ') },
    { key: 'stock', label: 'Stock actuel' }, ...(r.marges ? [{ key: 'valeur_stock', label: 'Valeur du stock', num: DT }] : []),
    { key: 'vendus', label: `Vendus (${r.periode.jours} j)` }, { key: 'atelier', label: 'Atelier' }, { key: 'ca_ttc', label: 'CA TTC', num: DT }, { key: 'ca_ht', label: 'CA HT', num: DT },
    ...(r.marges ? [{ key: 'marge', label: 'Marge brute', num: DT }, { key: 'taux_marge', label: 'Marge %' }] : []),
    { key: 'couverture_jours', label: 'Jours de stock' }, { key: 'derniere_vente', label: 'Dernière vente', v: (l) => dateFr(l.derniere_vente) },
    { key: 'libelle', label: 'Observation', width: 30 },
  ], lignes);
  return wb;
};
const excelComparaison = (r) => {
  const wb = new ExcelJS.Workbook();
  const per = (p) => `${dateFr(p.from)} – ${dateFr(p.to)}`;
  if (r.indicateurs) {
    feuille(wb, 'Indicateurs', [
      { key: 'libelle', label: 'Indicateur', width: 36 }, { key: 'a', label: `A : ${per(r.a)}`, num: DT, width: 22 }, { key: 'b', label: `B : ${per(r.b)}`, num: DT, width: 22 },
      { key: 'ecart', label: 'Écart', num: DT }, { key: 'evolution', label: 'Évolution %' },
    ], r.indicateurs);
  }
  const champs = r.marges ? [['qte', 'Qté'], ['ca_ttc', 'CA TTC'], ['marge', 'Marge']] : [['qte', 'Qté'], ['ca_ttc', 'CA TTC']];
  feuille(wb, 'Détail', [
    { key: 'nom', label: 'Libellé' },
    ...champs.flatMap(([c, l]) => [
      { key: `a_${c}`, label: `${l} A`, v: (x) => x.a[c], ...(c !== 'qte' ? { num: DT } : {}) },
      { key: `b_${c}`, label: `${l} B`, v: (x) => x.b[c], ...(c !== 'qte' ? { num: DT } : {}) },
      { key: `e_${c}`, label: `${l} évol. %`, v: (x) => x.evolution[c] ?? '' },
    ]),
  ], r.lignes);
  return wb;
};

module.exports = {
  AXES, voitMarges, palmares, sante, evolution, comparaison, excelPalmares, filtrerSante, excelSante, excelComparaison, OBSERVATIONS, SEUILS,
};
