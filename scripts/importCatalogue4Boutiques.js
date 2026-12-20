/* eslint-disable no-console, no-await-in-loop, no-continue */
// ============================================================
// ✅ IMPORT DU CATALOGUE « SAFITECK_Catalogue_Stocks_4_Depots_Bureau_Corrige.xlsx »
//    SOCIÉTÉ DE TEST « test organisation » UNIQUEMENT (toute autre société est refusée)
//
//   node scripts/importCatalogue4Boutiques.js <fichier.xlsx>            → simulation (rien n'est écrit)
//   node scripts/importCatalogue4Boutiques.js <fichier.xlsx> --apply    → écrit
//
// Règles décidées avec le client (2026-12-19/20) :
//  - RIEN n'est supprimé : ventes, tickets, règlements, caisses, mouvements, articles gardés.
//  - Une feuille par boutique ; chaque boutique reçoit TOUS les articles du fichier.
//    Case « Stock réel » vide = stock 0 (articles SIM 4607 / 4610 : stock actuel gardé si vide).
//  - Article existant (même référence) : fiche mise à jour (désignation, type, classement,
//    prix de vente TTC, TVA, CMUP) ; le stock rejoint le fichier par UN inventaire par
//    boutique (mouvements INVENTAIRE + historique des inventaires), comme l'application.
//  - Nouvel article : même fiche que dans les autres boutiques (comme « Vendu dans les
//    boutiques »), stock du fichier, lot + mouvement CREATION.
//  - Classement tel quel : Collection (1) › Famille (2, même si même nom) › Catégorie (3).
//    Les anciens nœuds du même nom sont réutilisés / déplacés, jamais supprimés.
//  - TVA : case vide = 0 % ; 7 / 19 tels quels ; autre valeur = 19 %.
//  - Désignations : espaces en double retirés ; deux références de même désignation →
//    « X (réf N) » (index unique de la boutique) ; sinon telles quelles.
//  - Rapports (dossier du fichier) : rapport_import_catalogue.csv, ecarts_inventaire.csv
// ============================================================
require('dotenv').config({ quiet: true });
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const { runAsSystem, runWithTenant } = require('../src/config/tenantContext');

const ORG_ID = '6afeb354b1b11639ef6e8a8c';
const ORG_NOM = 'test organisation';
const SAFI_ID = '6afe1d7d413d9bb1cb6ba827'; // « Safi Info + » : contrôlée avant / après, jamais écrite
const FEUILLES = [
  { feuille: 'Articles STOCK CENTRE VILLE', boutique: 'test centre ville' },
  { feuille: 'Articles STOCK LYCEE', boutique: 'test lycee' },
  { feuille: 'Articles STOCK SAHEB JBAL', boutique: 'test saheb jbal' },
  { feuille: 'Articles STOCK BUREAU', boutique: 'test depot bureau' },
];
const SIM_GARDER = new Set(['4607', '4610']);
const TVA_OK = [7, 19];
const SEP = ' › ';
const COLONNES = {
  coll: 'Collection', famCode: 'REF FAMILLE', fam: 'intitulé Famille', cat: 'Catégorie', ref: 'Référence article',
  des: 'Désignation', qte: 'Stock réel', paTTC: "Prix d'achat TTC", pvTTC: 'Prix de vente TTC', tva: 'TVA', cmupHT: 'CMUP HT',
};
const CHAMPS_COPIES = ['categorie', 'objet', 'typeArticle', 'marque', 'modele', 'qualite', 'designation', 'reference', 'code',
  'unite', 'prixVente', 'prixIndicatif', 'tauxTVA', 'tvaSource', 'usage', 'seuilAlerte', 'catalogue', 'commissionActive', 'observation'];

const fichier = process.argv[2];
const APPLY = process.argv.includes('--apply');
if (!fichier || !fs.existsSync(fichier)) { console.error('Usage : node scripts/importCatalogue4Boutiques.js <fichier.xlsx> [--apply]'); process.exit(1); }
const dossier = path.dirname(path.resolve(fichier));

const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const propre = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cle = (s) => propre(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); // ≈ collation fr strength 2
const val = (v) => (v && typeof v === 'object' && !(v instanceof Date) ? (v.result ?? v.text ?? (v.richText ? v.richText.map((x) => x.text).join('') : null)) : v);
const vide = (v) => v === null || v === undefined || String(v).trim() === '';
const sid = (x) => (x ? String(x) : '');
const rapport = [];
const noter = (boutique, ref, des, anomalie, correction) => rapport.push({ boutique, ref, des, anomalie, correction });
const csv = (entete, lignes) => `﻿${[entete.join(';'), ...lignes.map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';'))].join('\r\n')}`;

// ---------- Lecture du fichier ----------
const lireFeuille = (ws, boutique) => {
  const entete = ws.getRow(1).values.map((x) => propre(val(x)));
  const col = {};
  for (const [k, titre] of Object.entries(COLONNES)) {
    const i = entete.findIndex((h) => h === titre);
    if (i < 1) throw new Error(`Feuille « ${ws.name} » : colonne « ${titre} » absente`);
    col[k] = i;
  }
  const lignes = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const g = (k) => val(row.getCell(col[k]).value);
    const ref = propre(g('ref'));
    if (!ref && vide(g('des'))) return; // ligne vide
    const qteBrute = g('qte');
    const qte = vide(qteBrute) ? null : Number(qteBrute);
    if (qte !== null && !(qte >= 0)) throw new Error(`Feuille « ${ws.name} » ligne ${n} (réf ${ref}) : stock « ${qteBrute} » invalide : arrêt`);
    // Stock non entier (ex. 90.2 m de câble) : accepté seulement s'il ne crée aucun mouvement (contrôlé plus bas)
    if (qte !== null && !Number.isInteger(qte)) noter(boutique, ref, propre(g('des')), `Stock ${qteBrute} (non entier)`, 'accepté seulement si égal au stock actuel');
    const tvaBrute = g('tva');
    lignes.push({
      n, ref, coll: propre(g('coll')), famCode: propre(g('famCode')), fam: propre(g('fam')), cat: propre(g('cat')), des: propre(g('des')),
      qte, paTTC: Number(g('paTTC')) || 0, pvTTC: Number(g('pvTTC')) || 0, tva: vide(tvaBrute) ? null : Number(tvaBrute), cmupHT: Number(g('cmupHT')) || 0,
    });
  });
  return lignes;
};

const main = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const ORG = new mongoose.Types.ObjectId(ORG_ID);
  const SAFI = new mongoose.Types.ObjectId(SAFI_ID);

  await runAsSystem(async () => {
    const Stock = require('../src/models/Stock');
    const TypeArticle = require('../src/models/TypeArticle');
    const Famille = require('../src/models/Famille');
    const Categorie = require('../src/models/Categorie');
    const NoeudCatalogue = require('../src/models/NoeudCatalogue');
    const LotStock = require('../src/models/LotStock');
    const MouvementStock = require('../src/models/MouvementStock');
    const InventaireStock = require('../src/models/InventaireStock');
    const valorisation = require('../src/services/valorisationService');
    const money = require('../src/utils/money');
    const { getParametres, isPeriodeCloturee } = require('../src/services/atelierService');

    // ---------- Garde-fous ----------
    const org = await db.collection('organisations').findOne({ _id: ORG });
    if (!org || org.nom !== ORG_NOM) throw new Error(`Société ${ORG_ID} introuvable ou pas « ${ORG_NOM} » : arrêt`);
    const safi = await db.collection('organisations').findOne({ _id: SAFI });
    const admin = await db.collection('users').findOne({ organisation: ORG, role: 'ADMIN' });
    if (!admin) throw new Error('Aucun administrateur dans la société de test');
    console.log(`${APPLY ? '🔴 ÉCRITURE' : '🟢 SIMULATION (rien n\'est écrit)'} — société « ${org.nom} »`);

    // Photo de « Safi Info + » : nombre de documents + dernière modification par collection
    const cols = (await db.listCollections().toArray()).map((c) => c.name).filter((c) => !c.startsWith('system.')).sort();
    const safiBoutiques = (await db.collection('boutiques').find({ organisation: SAFI }).project({ _id: 1 }).toArray()).map((b) => b._id);
    const photoSafi = async () => {
      const out = {};
      for (const c of cols) {
        const f = { $or: [{ organisation: SAFI }, { boutique: { $in: safiBoutiques } }] };
        const n = await db.collection(c).countDocuments(f);
        if (!n) continue;
        const der = await db.collection(c).find(f).sort({ updatedAt: -1 }).limit(1).project({ updatedAt: 1 }).toArray();
        out[c] = `${n}|${der[0]?.updatedAt ? new Date(der[0].updatedAt).toISOString() : ''}`;
      }
      return out;
    };
    const safiAvant = safi ? await photoSafi() : {};
    console.log(`Safi Info + : ${Object.keys(safiAvant).length} collections photographiées (contrôle à la fin)`);

    // ---------- 0. Fichier : lecture et contrôles AVANT toute écriture ----------
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(fichier);
    const lus = {};
    for (const f of FEUILLES) {
      const ws = wb.getWorksheet(f.feuille);
      if (!ws) throw new Error(`Feuille « ${f.feuille} » absente du fichier`);
      lus[f.boutique] = lireFeuille(ws, f.boutique);
    }
    const base = lus[FEUILLES[0].boutique]; // le catalogue (identique dans les 4 feuilles)
    const parRef = new Map();
    for (const l of base) {
      if (!l.ref) throw new Error(`Référence vide ligne ${l.n} : arrêt`);
      if (parRef.has(l.ref)) throw new Error(`Référence ${l.ref} en double : arrêt`);
      if (!l.coll || !l.fam) throw new Error(`Référence ${l.ref} : collection ou famille vide : arrêt`);
      parRef.set(l.ref, l);
    }
    for (const f of FEUILLES.slice(1)) {
      const ls = lus[f.boutique];
      if (ls.length !== base.length) throw new Error(`Feuille de « ${f.boutique} » : ${ls.length} lignes au lieu de ${base.length} : arrêt`);
      for (const l of ls) {
        const b = parRef.get(l.ref);
        if (!b || ['coll', 'fam', 'cat', 'des', 'pvTTC', 'tva', 'cmupHT', 'paTTC'].some((k) => String(b[k]) !== String(l[k]))) {
          throw new Error(`Référence ${l.ref} : différente entre les feuilles (${f.boutique}) : arrêt`);
        }
      }
    }
    console.log(`0. Fichier cohérent : ${parRef.size} articles dans chacune des ${FEUILLES.length} feuilles`);

    // ---------- Boutiques ----------
    const boutiques = [];
    for (const f of FEUILLES) {
      const b = await db.collection('boutiques').findOne({ organisation: ORG, nom: f.boutique });
      if (!b) throw new Error(`Boutique « ${f.boutique} » introuvable dans la société de test : arrêt`);
      if (await isPeriodeCloturee(b._id, new Date())) {
        const msg = `« ${f.boutique} » : la journée d'aujourd'hui (heure du serveur) est clôturée`;
        if (APPLY) throw new Error(`${msg} : arrêt (attendre la journée suivante ou rouvrir la journée)`);
        console.log(`⚠️ ${msg} : l'écriture réelle sera refusée tant qu'elle l'est`);
      }
      boutiques.push({ ...f, _id: b._id, params: await getParametres(b._id) });
    }

    // ---------- Données existantes ----------
    const stocks = await db.collection('stocks').find({ organisation: ORG }).toArray();
    const copiesDe = new Map(); // ref → fiches (toutes boutiques)
    for (const s of stocks) {
      const r = propre(s.reference);
      if (!r) continue;
      if (!copiesDe.has(r)) copiesDe.set(r, []);
      copiesDe.get(r).push(s);
    }

    // ---------- 1. Désignations finales (décidées une fois pour toute la société) ----------
    const nomFinal = new Map();
    for (const [ref, l] of parRef) {
      const prod = (copiesDe.get(ref) || []).map((s) => s.designation);
      const noms = [...new Set(prod)];
      if (noms.length > 1) noter('(toutes)', ref, noms.join(' / '), 'Désignations différentes entre boutiques', `« ${noms[0]} » partout`);
      const p = noms[0];
      if (p !== undefined && (cle(p) === cle(l.des) || propre(p) === `${l.des} (réf ${ref})`)) nomFinal.set(ref, propre(p));
      else {
        nomFinal.set(ref, l.des);
        if (p !== undefined) noter('(toutes)', ref, p, 'Désignation changée par le fichier', `« ${l.des} »`);
      }
    }
    const groupes = new Map();
    for (const ref of parRef.keys()) {
      const k = nomFinal.get(ref).toLowerCase();
      if (!groupes.has(k)) groupes.set(k, []);
      groupes.get(k).push(ref);
    }
    for (const refs of groupes.values()) {
      if (refs.length < 2) continue;
      const nu = parRef.get(refs[0]).des;
      const garde = refs.find((r) => copiesDe.has(r) && nomFinal.get(r) === nu) || refs[0];
      for (const r of refs) {
        if (r === garde) continue;
        const d = `${parRef.get(r).des} (réf ${r})`;
        if (nomFinal.get(r) !== d) noter('(toutes)', r, nomFinal.get(r), 'Désignation portée par plusieurs références', `« ${d} »`);
        nomFinal.set(r, d);
      }
    }
    if (new Set([...nomFinal.values()].map((x) => x.toLowerCase())).size !== nomFinal.size) throw new Error('Désignations encore en double après renommage : arrêt');
    console.log(`1. Désignations : ${rapport.filter((x) => x.anomalie.startsWith('Désignation')).length} renommée(s)`);

    // ---------- 2. Types de produit (famille) et catégorie « Produits » ----------
    const typesExistants = await db.collection('typearticles').find({ organisation: ORG }).toArray();
    const types = new Map(); // famille → _id
    const typesACreer = [];
    for (const l of parRef.values()) {
      if (types.has(l.fam)) continue;
      const t = typesExistants.find((x) => cle(x.nom) === cle(l.fam));
      if (t) types.set(l.fam, t._id);
      else {
        const id = new mongoose.Types.ObjectId();
        types.set(l.fam, id);
        typesACreer.push({ _id: id, nom: l.fam, ordre: Number(l.famCode) || 999 });
      }
    }
    if (APPLY) for (const t of typesACreer) await TypeArticle.create({ ...t, organisation: ORG });
    console.log(`2. Types de produit : ${types.size} familles (${typesACreer.length} à créer${typesACreer.length ? ` : ${typesACreer.map((t) => t.nom).join(', ')}` : ''})`);
    let catProduits = (await db.collection('categories').findOne({ organisation: ORG, nom: 'Produits' }))?._id || null;
    if (!catProduits) {
      if (APPLY) {
        const famP = await Famille.findOneAndUpdate({ organisation: ORG, nom: 'Produits' }, { $setOnInsert: { organisation: ORG, nom: 'Produits' } }, { upsert: true, returnDocument: 'after' });
        catProduits = (await Categorie.create({ organisation: ORG, nom: 'Produits', famille: famP._id }))._id;
      } else catProduits = new mongoose.Types.ObjectId();
      console.log('   catégorie « Produits » créée');
    }

    // ---------- 3. Classement : Collection › Famille › Catégorie ----------
    const noeuds = (await db.collection('noeudcatalogues').find({ organisation: ORG }).toArray()).map((x) => ({ ...x }));
    const avantChemin = new Map(noeuds.map((x) => [sid(x._id), x.chemin]));
    const utilises = new Set();
    const journalCat = [];
    const trouver = (nom, parent) => noeuds.find((x) => sid(x.parent) === sid(parent) && cle(x.nom) === cle(nom));
    const recalculer = (n) => {
      for (const d of noeuds.filter((x) => sid(x.parent) === sid(n._id))) {
        d.ancetres = [...n.ancetres, n._id]; d.niveau = n.niveau + 1; d.chemin = `${n.chemin}${SEP}${d.nom}`; d.modifie = true;
        if (d.niveau > 4) throw new Error(`Classement : « ${d.chemin} » dépasserait 4 niveaux : arrêt`);
        recalculer(d);
      }
    };
    const placer = (n, parent) => {
      n.parent = parent ? parent._id : null; n.ancetres = parent ? [...parent.ancetres, parent._id] : [];
      n.niveau = parent ? parent.niveau + 1 : 1; n.chemin = parent ? `${parent.chemin}${SEP}${n.nom}` : n.nom; n.modifie = true;
      recalculer(n);
    };
    const creer = (nom, parent, ordre) => {
      const n = { _id: new mongoose.Types.ObjectId(), nom, ordre, isActive: true, nouveau: true, tauxTVA: null };
      placer(n, parent);
      noeuds.push(n);
      journalCat.push(`créé    ${n.chemin}`);
      return n;
    };
    const reprendre = (n, parent, ordre) => {
      const ancien = n.chemin;
      if (sid(n.parent) !== sid(parent?._id)) { placer(n, parent); journalCat.push(`déplacé ${ancien}  →  ${n.chemin}`); }
      if (n.ordre !== ordre) { n.ordre = ordre; n.modifie = true; }
      if (n.isActive === false) { n.isActive = true; n.modifie = true; journalCat.push(`réactivé ${n.chemin}`); }
      return n;
    };
    // Ordre : code famille ; collection = plus petit code de ses familles
    const ordreColl = new Map();
    for (const l of parRef.values()) {
      const o = Number(l.famCode) || 999;
      if (!ordreColl.has(l.coll) || o < ordreColl.get(l.coll)) ordreColl.set(l.coll, o);
    }
    const noeudColl = new Map(); const noeudFam = new Map(); const noeudCat = new Map();
    for (const [c, o] of [...ordreColl].sort((a, b) => a[1] - b[1])) {
      const n = trouver(c, null);
      noeudColl.set(c, n ? reprendre(n, null, o) : creer(c, null, o));
      utilises.add(sid(noeudColl.get(c)._id));
    }
    const collsCles = new Set([...ordreColl.keys()].map(cle));
    for (const l of parRef.values()) {
      const kf = `${l.coll}\u0000${l.fam}`;
      if (noeudFam.has(kf)) continue;
      const pc = noeudColl.get(l.coll);
      const o = Number(l.famCode) || 0;
      let n = trouver(l.fam, pc._id);
      // ancienne famille au niveau 1 (import précédent) → déplacée sous sa collection
      if (!n && !collsCles.has(cle(l.fam))) n = trouver(l.fam, null);
      noeudFam.set(kf, n ? reprendre(n, pc, o) : creer(l.fam, pc, o));
      utilises.add(sid(noeudFam.get(kf)._id));
    }
    let oc = 0;
    for (const l of parRef.values()) {
      if (!l.cat) continue;
      const kc = `${l.coll}\u0000${l.fam}\u0000${l.cat}`;
      if (noeudCat.has(kc)) continue;
      const pf = noeudFam.get(`${l.coll}\u0000${l.fam}`);
      const pc = noeudColl.get(l.coll);
      oc += 1;
      let n = trouver(l.cat, pf._id);
      if (!n) { const a = trouver(l.cat, pc._id); if (a && !utilises.has(sid(a._id))) n = a; }
      if (!n && !collsCles.has(cle(l.cat))) { const a = trouver(l.cat, null); if (a && !utilises.has(sid(a._id))) n = a; }
      noeudCat.set(kc, n ? reprendre(n, pf, oc) : creer(l.cat, pf, oc));
      utilises.add(sid(noeudCat.get(kc)._id));
    }
    const cibleCatalogue = (l) => (l.cat ? noeudCat.get(`${l.coll}\u0000${l.fam}\u0000${l.cat}`) : noeudFam.get(`${l.coll}\u0000${l.fam}`))._id;
    const nNouveaux = noeuds.filter((x) => x.nouveau).length;
    const nDeplaces = noeuds.filter((x) => !x.nouveau && x.modifie && avantChemin.get(sid(x._id)) !== x.chemin).length;
    console.log(`3. Classement : ${noeudColl.size} collections, ${noeudFam.size} familles, ${noeudCat.size} catégories — ${nNouveaux} niveaux créés, ${nDeplaces} déplacés`);
    for (const j of journalCat) console.log(`   ${j}`);
    if (APPLY) {
      for (const n of noeuds.filter((x) => x.nouveau).sort((a, b) => a.niveau - b.niveau)) {
        await NoeudCatalogue.create({ _id: n._id, organisation: ORG, nom: n.nom, parent: n.parent, ancetres: n.ancetres, niveau: n.niveau, chemin: n.chemin, ordre: n.ordre, createdBy: admin._id });
      }
      for (const n of noeuds.filter((x) => !x.nouveau && x.modifie)) {
        await db.collection('noeudcatalogues').updateOne({ _id: n._id, organisation: ORG }, { $set: { parent: n.parent, ancetres: n.ancetres, niveau: n.niveau, chemin: n.chemin, ordre: n.ordre, isActive: n.isActive !== false, updatedAt: new Date() } });
      }
    }

    // ---------- 4. Calcul de toutes les fiches (en mémoire) ----------
    // TVA : case vide = 0 % (décision du client 2026-12-20) ; 7 / 19 gardés ; autre valeur (ex. « 1 ») = 19 %
    const tvaDe = (l) => (l.tva === null ? 0 : (TVA_OK.includes(l.tva) ? l.tva : 19));
    const cmpDe = (l) => {
      if (l.cmupHT > 0) return r3(l.cmupHT);
      if (l.paTTC > 0) return r3(l.paTTC / (1 + tvaDe(l) / 100));
      return null;
    };
    for (const l of parRef.values()) {
      if (l.tva === null) noter('(toutes)', l.ref, nomFinal.get(l.ref), 'TVA vide', 'TVA 0 %');
      else if (!TVA_OK.includes(l.tva)) noter('(toutes)', l.ref, nomFinal.get(l.ref), `TVA ${l.tva}`, 'TVA 19 %');
      if (!(l.pvTTC > 0)) noter('(toutes)', l.ref, nomFinal.get(l.ref), 'Prix de vente 0', 'prix actuel gardé (vide si nouveau)');
    }
    const majs = []; // { boutique, st, $set }
    const nouveaux = []; // { boutique, doc, qte, cmp }
    const inventaires = new Map(); // boutique → [{ st, avant, apres }]
    const resume = {};
    for (const b of boutiques) {
      const R = { existants: 0, majChamps: {}, nouveaux: 0, nouveauxEnStock: 0, ecarts: 0, plus: 0, moins: 0, simGardees: 0, inactifs: 0, valeurEcarts: 0, horsFichier: 0 };
      resume[b.boutique] = R;
      const fiches = new Map(stocks.filter((s) => sid(s.boutique) === sid(b._id) && propre(s.reference)).map((s) => [propre(s.reference), s]));
      // Référence du fichier déjà portée comme CODE-BARRES par un autre article de la boutique
      // (ex. « Sim ooredoo » SIM-0003 code 4606) : c'est ce produit, pas de 2e fiche (scan ambigu)
      const parCode = new Map(stocks.filter((s) => sid(s.boutique) === sid(b._id) && typeof s.code === 'string' && s.code).map((s) => [propre(s.code), s]));
      R.dejaSousCode = 0;
      R.horsFichier = [...fiches.keys()].filter((r) => !parRef.has(r)).length;
      const inv = [];
      for (const l of lus[b.boutique]) {
        const st = fiches.get(l.ref);
        const c = parRef.get(l.ref);
        const cmp = cmpDe(c);
        if (st) {
          R.existants += 1;
          if (st.isActive === false) R.inactifs += 1;
          const voulu = { designation: nomFinal.get(l.ref), typeArticle: types.get(c.fam), catalogue: cibleCatalogue(c), tauxTVA: tvaDe(c), tvaSource: 'article' };
          if (c.pvTTC > 0) voulu.prixVente = r3(c.pvTTC);
          if (cmp !== null) { voulu.cmp = cmp; voulu.dernierCoutAchat = cmp; }
          const $set = {};
          for (const [k, v] of Object.entries(voulu)) if (sid(st[k] ?? null) !== sid(v ?? null)) { $set[k] = v; R.majChamps[k] = (R.majChamps[k] || 0) + 1; }
          if (Object.keys($set).length) majs.push({ boutique: b, st, $set });
          let apres = l.qte ?? 0;
          if (l.qte === null && SIM_GARDER.has(l.ref)) { apres = st.quantite || 0; if (apres) R.simGardees += 1; }
          inv.push({ st, avant: st.quantite || 0, apres, cmp: cmp ?? st.cmp ?? null, ref: l.ref, des: nomFinal.get(l.ref) });
          if (apres !== (st.quantite || 0)) {
            if (!Number.isInteger(apres - (st.quantite || 0))) throw new Error(`« ${b.boutique} » réf ${l.ref} : écart non entier (${st.quantite} → ${apres}) : arrêt`);
            R.ecarts += 1;
            const d = apres - (st.quantite || 0);
            if (d > 0) R.plus += d; else R.moins -= d;
            R.valeurEcarts += d * (cmp ?? st.cmp ?? 0);
          }
        } else if (parCode.has(l.ref) && propre(parCode.get(l.ref).reference) !== l.ref) {
          const autre = parCode.get(l.ref);
          noter(b.boutique, l.ref, nomFinal.get(l.ref), `Référence déjà code-barres de « ${autre.designation} » (réf ${autre.reference}, stock ${autre.quantite})`, 'pas de nouvelle fiche ; article existant gardé tel quel');
          R.dejaSousCode += 1;
        } else {
          const modele = (copiesDe.get(l.ref) || [])[0] || null;
          const copie = modele ? Object.fromEntries(CHAMPS_COPIES.filter((k) => modele[k] !== undefined).map((k) => [k, modele[k]])) : {
            categorie: catProduits, unite: 'pièce', prixIndicatif: 0, usage: 'vente', seuilAlerte: 0, commissionActive: false,
          };
          const qte = l.qte ?? 0;
          if (!Number.isInteger(qte)) throw new Error(`« ${b.boutique} » réf ${l.ref} : nouvel article avec un stock non entier (${qte}) : arrêt`);
          const doc = {
            ...copie, organisation: ORG, boutique: b._id, reference: l.ref, designation: nomFinal.get(l.ref),
            typeArticle: types.get(c.fam), catalogue: cibleCatalogue(c), tauxTVA: tvaDe(c), tvaSource: 'article',
            prixVente: c.pvTTC > 0 ? r3(c.pvTTC) : (copie.prixVente ?? null),
            quantite: qte, cmp, dernierCoutAchat: cmp, cmpQuantiteBase: qte, isActive: true, createdBy: admin._id,
          };
          nouveaux.push({ boutique: b, doc, qte, cmp });
          R.nouveaux += 1;
          if (qte > 0) R.nouveauxEnStock += 1;
        }
      }
      inventaires.set(sid(b._id), inv);
      R.valeurEcarts = r3(R.valeurEcarts);
    }

    // ---------- 5. Contrôle des index uniques de chaque boutique (état final) ----------
    const majParId = new Map(majs.map((m) => [sid(m.st._id), m.$set]));
    for (const b of boutiques) {
      const finaux = [
        ...stocks.filter((s) => sid(s.boutique) === sid(b._id)).map((s) => ({ ...s, ...(majParId.get(sid(s._id)) || {}) })),
        ...nouveaux.filter((x) => x.boutique === b).map((x) => x.doc),
      ];
      const combi = new Map(); const codes = new Map();
      for (const s of finaux) {
        const k = [s.categorie, s.objet, s.typeArticle, s.marque, s.modele, s.qualite, s.designation].map((x) => sid(x ?? null)).join('|');
        if (combi.has(k)) throw new Error(`« ${b.boutique} » : « ${s.designation} » (réf ${s.reference}) identique à la réf ${combi.get(k)} : arrêt`);
        combi.set(k, s.reference);
        for (const v of [s.code, s.reference].filter((x) => typeof x === 'string' && x)) {
          if (codes.has(v) && codes.get(v) !== sid(s._id || s.reference)) throw new Error(`« ${b.boutique} » : code / référence « ${v} » porté par deux articles : arrêt`);
          codes.set(v, sid(s._id || s.reference));
        }
      }
    }
    console.log('5. Contrôle des doublons dans chaque boutique : OK');

    // ---------- Résumé ----------
    console.log('\n4. Par boutique :');
    for (const [nom, R] of Object.entries(resume)) {
      console.log(`   « ${nom} » : ${R.existants} existants mis à jour (${Object.entries(R.majChamps).map(([k, n]) => `${k} ${n}`).join(', ') || 'aucun champ'}), ${R.inactifs} inactifs`);
      console.log(`      + ${R.nouveaux} nouveaux (${R.nouveauxEnStock} avec du stock, ${R.nouveaux - R.nouveauxEnStock} à 0)${R.dejaSousCode ? `, ${R.dejaSousCode} déjà présent(s) sous un autre code` : ''}`);
      console.log(`      inventaire : ${R.ecarts} écarts (+${R.plus} / −${R.moins} pièces, ${R.valeurEcarts} DT HT), SIM gardées : ${R.simGardees}, articles hors fichier gardés : ${R.horsFichier}`);
    }

    // ---------- 6. Écriture ----------
    if (APPLY) {
      const motif = `Import catalogue ${new Date().toISOString().slice(0, 10)} (${path.basename(fichier)})`;
      // a) fiches existantes d'abord (toutes boutiques) : les nouvelles copies doivent leur ressembler
      for (const m of majs) await db.collection('stocks').updateOne({ _id: m.st._id, organisation: ORG }, { $set: { ...m.$set, updatedAt: new Date() } });
      console.log(`\n6a. ${majs.length} fiches mises à jour`);
      for (const b of boutiques) {
        const ctx = { organisation: ORG, boutiques: [b._id], boutique: b._id, allowed: [b._id] };
        await runWithTenant(ctx, async () => {
          // b) nouveaux articles (reprise : ceux déjà créés sont sautés)
          let crees = 0;
          for (const x of nouveaux.filter((y) => y.boutique === b)) {
            if (await db.collection('stocks').findOne({ boutique: b._id, reference: x.doc.reference }, { projection: { _id: 1 } })) continue;
            const st = await Stock.create(x.doc);
            if (x.cmp !== null && x.qte > 0) {
              await LotStock.create({ organisation: ORG, boutique: b._id, stock: st._id, quantiteInitiale: x.qte, quantiteRestante: x.qte, coutUnitaire: x.cmp, source: 'CREATION' });
            }
            await MouvementStock.create({ organisation: ORG, boutique: b._id, stock: st._id, type: 'CREATION', quantite: x.qte, quantiteAvant: 0, quantiteApres: x.qte, motif, createdBy: admin._id });
            crees += 1;
          }
          // c) inventaire (comme POST /stock/inventaire) : quantités relues, écarts valorisés
          const invId = new mongoose.Types.ObjectId();
          const lignes = [];
          for (const x of inventaires.get(sid(b._id))) {
            const st = await Stock.findById(x.st._id);
            const diff = x.apres - st.quantite;
            if (diff === 0) { lignes.push({ stock: st._id, designation: st.designation, reference: st.reference, avant: st.quantite, compte: x.apres, ecart: 0, coutUnitaire: 0, valeur: 0 }); continue; }
            const ref = valorisation.coutReference(st);
            if (diff > 0) {
              await valorisation.entree({ stockId: st._id, quantite: diff, coutUnitaire: ref.cout, params: b.params, userId: admin._id, type: 'INVENTAIRE', motif, sourceType: 'Inventaire', sourceId: invId, lotSource: `INVENTAIRE:${Date.now()}`, majCmp: ref.source !== 'ESTIME' });
            } else {
              await valorisation.sortie({ stockId: st._id, quantite: -diff, params: b.params, userId: admin._id, type: 'INVENTAIRE', motif, sourceType: 'Inventaire', sourceId: invId });
            }
            lignes.push({ stock: st._id, designation: st.designation, reference: st.reference, avant: st.quantite, compte: x.apres, ecart: diff, coutUnitaire: ref.cout, valeur: money.mul(ref.cout, diff) });
          }
          await InventaireStock.create({
            _id: invId, organisation: ORG, boutique: b._id, motif, createdBy: admin._id, lignes,
            nbArticles: lignes.length, nbEcarts: lignes.filter((x) => x.ecart !== 0).length, valeurEcarts: money.sum(lignes.map((x) => x.valeur)),
          });
          console.log(`6. « ${b.boutique} » : ${crees} articles créés, inventaire ${lignes.filter((x) => x.ecart !== 0).length} écarts`);
        });
      }
      // d) Safi Info + identique ?
      const safiApres = safi ? await photoSafi() : {};
      const diff = [...new Set([...Object.keys(safiAvant), ...Object.keys(safiApres)])].filter((c) => safiAvant[c] !== safiApres[c]);
      console.log(diff.length ? `⚠️ Safi Info + : changements dans ${diff.join(', ')} (activité normale des boutiques pendant l'import ?)` : '✅ Safi Info + : identique avant / après');
    }

    // ---------- Rapports ----------
    fs.writeFileSync(path.join(dossier, 'rapport_import_catalogue.csv'), csv(['Boutique', 'Référence', 'Désignation', 'Anomalie', 'Correction appliquée'], rapport.map((x) => [x.boutique, x.ref, x.des, x.anomalie, x.correction])));
    const ecarts = [];
    for (const b of boutiques) for (const x of inventaires.get(sid(b._id))) if (x.apres !== x.avant) ecarts.push([b.boutique, x.ref, x.des, x.avant, x.apres, x.apres - x.avant]);
    fs.writeFileSync(path.join(dossier, 'ecarts_inventaire.csv'), csv(['Boutique', 'Référence', 'Désignation', 'Stock avant', 'Stock après', 'Écart'], ecarts));
    const parType = {};
    for (const x of rapport) { const k = x.anomalie.replace(/^TVA .*/, 'TVA vide ou invalide'); parType[k] = (parType[k] || 0) + 1; }
    console.log(`\nRapports : rapport_import_catalogue.csv (${rapport.length} lignes) et ecarts_inventaire.csv (${ecarts.length} lignes)`);
    console.log(JSON.stringify(parType));
  });
  await mongoose.disconnect();
};

main().catch(async (e) => { console.error('❌', e.message); await mongoose.disconnect(); process.exit(1); });
