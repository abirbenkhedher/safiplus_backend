const ExcelJS = require('exceljs');
const DocumentVente = require('../models/DocumentVente');
const MouvementStock = require('../models/MouvementStock');
const NoeudCatalogue = require('../models/NoeudCatalogue');
const Stock = require('../models/Stock');
const { toM, fromM } = require('../utils/money');
const { parametres } = require('./catalogueService');

// ============================================================
// ✅ STATISTIQUES PAR CATALOGUE (§2.3 lot 2)
//   Même règle que le rapport commercial (une vente comptée une seule fois) :
//   - vendus / CA HT / coût : lignes « article » des FACTURES et TICKETS validés
//     (un BL compte quand il est facturé), moins les lignes des bons de retour
//     (avoirs avec retour en stock). CA HT = après remises (ligne + globale).
//   - atelier : pièces consommées dans les réparations (mouvements de stock).
//   - couverture : stock ÷ (vendus + atelier) par jour sur la période.
//   Chaque nœud additionne tout ce qui est en dessous ; « Non classés » garde le total juste.
// ============================================================
const ALERTE_JOURS = 7;
const TYPES_ATELIER = ['RETRAIT_REPARATION', 'RESTAURATION_REPARATION', 'ANNULATION_CONSOMMATION'];

const vide = () => ({ vendusM: 0, caM: 0, coutM: 0, atelierM: 0, stock: 0, articles: 0 });
const Qm = (x) => Math.round(Number(x || 0) * 1000); // quantités au millième

const ajouter = (acc, x) => {
  acc.vendusM += x.vendusM; acc.caM += x.caM; acc.coutM += x.coutM; acc.atelierM += x.atelierM;
  acc.stock += x.stock; acc.articles += x.articles;
};

const finaliser = (x, jours) => {
  const vendus = x.vendusM / 1000;
  const atelier = x.atelierM / 1000;
  const parJour = jours > 0 ? (vendus + atelier) / jours : 0;
  const couverture = parJour > 0 ? Math.round((x.stock / parJour) * 10) / 10 : null;
  return {
    vendus, atelier, caHT: fromM(x.caM), cout: fromM(x.coutM), marge: fromM(x.caM - x.coutM),
    tauxMarge: x.caM > 0 ? Math.round(((x.caM - x.coutM) / x.caM) * 1000) / 10 : null,
    stock: x.stock, articles: x.articles, parJour: Math.round(parJour * 100) / 100,
    couverture, alerte: couverture !== null && couverture < ALERTE_JOURS,
  };
};

/**
 * Ventes nettes (factures + tickets − retours) et consommation atelier par article sur [from, to].
 * Partagé par les statistiques et la proposition d'achat. → Map(stockId → { vendusM, caM, coutM, atelierM, … })
 */
const mesurerPeriode = async ({ from, to }) => {
  const [docs, mvts] = await Promise.all([
    DocumentVente.aggregate([
      { $match: { type: { $in: ['FACTURE', 'TICKET', 'AVOIR'] }, statut: 'valide', isDeleted: false, date: { $gte: from, $lte: to } } },
      { $unwind: '$lignes' },
      { $match: { 'lignes.type': 'article', 'lignes.stock': { $ne: null } } },
      { $project: { type: 1, stock: '$lignes.stock', quantite: '$lignes.quantite', montantHT: '$lignes.montantHT', coutUnitaire: '$lignes.coutUnitaire', retourStock: '$lignes.retourStock' } },
    ]),
    MouvementStock.aggregate([
      { $match: { type: { $in: TYPES_ATELIER }, createdAt: { $gte: from, $lte: to } } },
      // Retraits − restaurations / annulations (valeurs absolues : indépendant du signe enregistré)
      { $group: { _id: '$stock', q: { $sum: { $cond: [{ $eq: ['$type', 'RETRAIT_REPARATION'] }, { $abs: '$quantite' }, { $multiply: [-1, { $abs: '$quantite' }] }] } } } },
    ]),
  ]);
  const parArticle = new Map();
  const de = (id) => {
    const k = String(id);
    if (!parArticle.has(k)) parArticle.set(k, vide());
    return parArticle.get(k);
  };
  for (const l of docs) {
    if (l.type === 'AVOIR' && !l.retourStock) continue; // avoir « argent seulement » : pas un retour d'article
    const sg = l.type === 'AVOIR' ? -1 : 1;
    const a = de(l.stock);
    a.vendusM += sg * Qm(l.quantite);
    a.caM += sg * toM(l.montantHT);
    if (l.coutUnitaire !== null && l.coutUnitaire !== undefined) a.coutM += sg * Math.round(toM(l.coutUnitaire) * Number(l.quantite));
  }
  // Atelier : consommation nette (retraits − restaurations / annulations)
  for (const m of mvts) de(m._id).atelierM += Qm(m.q);
  return parArticle;
};

const statsCatalogue = async ({ from, to }) => {
  const jours = Math.max(1, Math.round((to - from) / 86400000));
  const [parArticle, stocks, noeuds, params] = await Promise.all([
    mesurerPeriode({ from, to }),
    Stock.find({}).select('designation reference code quantite catalogue typeArticle marque modele qualite isActive boutique')
      .populate('typeArticle marque modele qualite', 'nom').lean(),
    NoeudCatalogue.find({}).sort({ chemin: 1 }).lean(),
    parametres(),
  ]);

  const noeudIds = new Set(noeuds.map((n) => String(n._id)));
  const articles = [];
  for (const st of stocks) {
    const a = parArticle.get(String(st._id)) || vide();
    a.stock = Number(st.quantite) || 0;
    a.articles = 1;
    if (!a.vendusM && !a.atelierM && !a.caM && a.stock <= 0) continue; // ni activité ni stock
    const cat = st.catalogue && noeudIds.has(String(st.catalogue)) ? String(st.catalogue) : null;
    articles.push({ st, a, cat });
  }

  // Additionner vers chaque nœud et ses ancêtres
  const parNoeud = new Map(noeuds.map((n) => [String(n._id), vide()]));
  const ancetres = new Map(noeuds.map((n) => [String(n._id), (n.ancetres || []).map(String)]));
  const nonClasses = vide();
  const total = vide();
  for (const { a, cat } of articles) {
    ajouter(total, a);
    if (!cat) { ajouter(nonClasses, a); continue; }
    for (const id of [...ancetres.get(cat), cat]) ajouter(parNoeud.get(id), a);
  }

  return {
    periode: { from, to, jours },
    niveaux: params.niveaux,
    alerteJours: ALERTE_JOURS,
    noeuds: noeuds
      .filter((n) => parNoeud.get(String(n._id)).articles > 0)
      .map((n) => ({ _id: n._id, nom: n.nom, chemin: n.chemin, niveau: n.niveau, parent: n.parent, ...finaliser(parNoeud.get(String(n._id)), jours) })),
    articles: articles.map(({ st, a, cat }) => ({
      _id: st._id, nom: Stock.nomDe(st), reference: st.reference || '', code: st.code || '', catalogue: cat, boutique: st.boutique,
      ...finaliser(a, jours),
    })).sort((x, y) => y.vendus - x.vendus),
    nonClasses: finaliser(nonClasses, jours),
    total: finaliser(total, jours),
  };
};

/** Export Excel : arbre aplati (niveaux en retrait), puis les articles. */
const excelCatalogue = (r) => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Ventes par catalogue');
  ws.columns = [
    { header: 'Catalogue / article', width: 50 }, { header: 'Référence', width: 14 }, { header: 'Vendus', width: 10 },
    { header: 'Atelier', width: 10 }, { header: 'CA HT', width: 14 }, { header: 'Coût', width: 14 }, { header: 'Marge', width: 14 },
    { header: 'Marge %', width: 10 }, { header: 'Stock', width: 10 }, { header: 'Couverture (jours)', width: 18 }, { header: 'À recommander', width: 14 },
  ];
  ws.getRow(1).font = { bold: true };
  const ligne = (nom, ref, x, gras = false) => {
    const row = ws.addRow([nom, ref, x.vendus, x.atelier, x.caHT, x.cout, x.marge, x.tauxMarge ?? '', x.stock, x.couverture ?? '', x.alerte ? 'Oui' : '']);
    if (gras) row.font = { bold: true };
  };
  const enfants = (parent) => r.noeuds.filter((n) => String(n.parent || '') === String(parent || ''));
  const parcourir = (parent, prof) => {
    for (const n of enfants(parent)) {
      ligne(`${'    '.repeat(prof)}${n.nom}`, '', n, prof === 0);
      parcourir(n._id, prof + 1);
      for (const a of r.articles.filter((x) => String(x.catalogue) === String(n._id))) ligne(`${'    '.repeat(prof + 1)}• ${a.nom}`, a.reference, a);
    }
  };
  parcourir(null, 0);
  if (r.nonClasses.articles) {
    ligne('Non classés', '', r.nonClasses, true);
    for (const a of r.articles.filter((x) => !x.catalogue)) ligne(`    • ${a.nom}`, a.reference, a);
  }
  ligne('TOTAL', '', r.total, true);
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return wb;
};

module.exports = { statsCatalogue, excelCatalogue, mesurerPeriode, ALERTE_JOURS };
