/* eslint-disable no-console, no-await-in-loop */
// ============================================================
// ✅ IMPORT DES ARTICLES (fichiers « Articles_Import_CMUP_*.xlsx ») — SOCIÉTÉ DE TEST UNIQUEMENT
//
//   node scripts/importArticlesTest.js <dossier des fichiers>            → simulation (rien n'est écrit)
//   node scripts/importArticlesTest.js <dossier des fichiers> --apply    → écrit
//
// Étapes (société « test organisation » seulement — toute autre société est refusée) :
//  1. « test boutique 1 » repart à zéro : TOUTES ses données (articles, mouvements, lots,
//     dépenses, ventes, règlements, caisse, clients, historique, compteurs) sont effacées ;
//     ses paramètres sont gardés. Elle est renommée « test centre ville ».
//  2. Création des boutiques « test lycee », « test saheb jbal », « test depot bureau »
//     (accès donné aux utilisateurs de la société).
//  3. Import : un fichier par boutique. Famille du fichier = type de produit + niveau du
//     catalogue ; référence, désignation, stock réel, prix de vente TTC, TVA, CMUP HT (coût).
//  4. Rapport des anomalies corrigées : <dossier>/rapport_import_articles.csv
// ============================================================
require('dotenv').config({ quiet: true });
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const { runAsSystem } = require('../src/config/tenantContext');

const ORG_ID = '6afeb354b1b11639ef6e8a8c';
const ORG_NOM = 'test organisation';
const BOUTIQUE_EXISTANTE = '6afeb354b1b11639ef6e8a8d'; // « test boutique 1 » → test centre ville
const CIBLES = [
  { nom: 'test centre ville', fichier: 'Articles_Import_CMUP_Centre_Ville_corrige.xlsx', existante: BOUTIQUE_EXISTANTE },
  { nom: 'test lycee', code: 'TLYC', fichier: 'Articles_Import_CMUP_LYCEE_final.xlsx' },
  { nom: 'test saheb jbal', code: 'TSJB', fichier: 'Articles_Import_CMUP_SAHEB_JBAL_final.xlsx' },
  { nom: 'test depot bureau', code: 'TDEP', fichier: 'Articles_Import_CMUP_DEPOT_BUREAU_final.xlsx' },
];
const GARDER = new Set(['parametresateliers', 'boutiques']); // collections NON vidées pour la boutique existante

const dossier = process.argv[2];
const APPLY = process.argv.includes('--apply');
if (!dossier || !fs.existsSync(dossier)) { console.error('Usage : node scripts/importArticlesTest.js <dossier> [--apply]'); process.exit(1); }

const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const val = (v) => (v && typeof v === 'object' ? (v.result ?? v.text ?? (v.richText ? v.richText.map((x) => x.text).join('') : null)) : v);
const rapport = [];
const noter = (boutique, ref, des, anomalie, correction) => rapport.push({ boutique, ref, des, anomalie, correction });

/** Lignes de la feuille « Articles ». */
const lireFichier = async (fichier) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(fichier);
  const ws = wb.getWorksheet('Articles');
  if (!ws) throw new Error(`Feuille « Articles » absente : ${fichier}`);
  const lignes = [];
  ws.eachRow((row, i) => {
    if (i === 1) return;
    const v = row.values.slice(1).map(val);
    lignes.push({
      // Famille vide : rangée dans DIVERS (type de produit obligatoire), signalée dans le rapport
      famCode: String(v[0] ?? '').trim() || '019', famNom: String(v[1] ?? '').trim().replace(/\s+/g, ' ') || 'DIVERS',
      famVide: !String(v[1] ?? '').trim(),
      ref: String(v[2] ?? '').trim(), des: String(v[3] ?? '').trim().replace(/\s+/g, ' '),
      qte: Number(v[4]) || 0, paTTC: Number(v[5]) || 0, pvTTC: Number(v[7]) || 0,
      tva: v[8] === null || v[8] === undefined || v[8] === '' ? null : Number(v[8]), cmupHT: Number(v[9]) || 0,
    });
  });
  return lignes;
};

const main = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  await runAsSystem(async () => {
    const db = mongoose.connection.db;
    const ORG = new mongoose.Types.ObjectId(ORG_ID);
    const Boutique = require('../src/models/Boutique');
    const Stock = require('../src/models/Stock');
    const TypeArticle = require('../src/models/TypeArticle');
    const Famille = require('../src/models/Famille');
    const Categorie = require('../src/models/Categorie');
    const NoeudCatalogue = require('../src/models/NoeudCatalogue');
    const LotStock = require('../src/models/LotStock');
    const MouvementStock = require('../src/models/MouvementStock');
    const { generateBoutiqueCode } = require('../src/controllers/boutiqueController');

    // ---------- Garde-fous ----------
    const org = await db.collection('organisations').findOne({ _id: ORG });
    if (!org || org.nom !== ORG_NOM) throw new Error(`Société ${ORG_ID} introuvable ou pas « ${ORG_NOM} » : arrêt`);
    const existante = await db.collection('boutiques').findOne({ _id: new mongoose.Types.ObjectId(BOUTIQUE_EXISTANTE) });
    if (!existante || String(existante.organisation) !== ORG_ID) throw new Error('La boutique à vider n\'appartient pas à la société de test : arrêt');
    const admin = await db.collection('users').findOne({ organisation: ORG, role: 'ADMIN' });
    if (!admin) throw new Error('Aucun administrateur dans la société de test');
    console.log(`${APPLY ? '🔴 ÉCRITURE' : '🟢 SIMULATION'} — société « ${org.nom} » (${ORG_ID})`);

    // ---------- 0. Lecture et contrôle des 4 fichiers AVANT toute écriture ----------
    const lus = {};
    for (const c of CIBLES) lus[c.nom] = await lireFichier(path.join(dossier, c.fichier));
    // Une référence = un seul produit dans toute la société : même désignation / même famille
    // dans les 4 fichiers. Désignation vide ou portée par plusieurs références : nom décidé
    // UNE fois (« X (réf 1234) ») et appliqué partout.
    const parRef = new Map();
    for (const c of CIBLES) for (const l of lus[c.nom]) {
      const x = parRef.get(l.ref);
      if (x && (x.des.toLowerCase() !== l.des.toLowerCase() || x.famNom !== l.famNom)) {
        throw new Error(`Référence ${l.ref} : « ${x.des} » / ${x.famNom} ≠ « ${l.des} » / ${l.famNom} (${c.fichier}) : arrêt`);
      }
      if (!x) parRef.set(l.ref, { des: l.des, famNom: l.famNom });
      if (!l.ref) throw new Error(`Référence vide dans ${c.fichier} : arrêt`);
    }
    const refsParNom = new Map();
    for (const [ref, x] of parRef) {
      const k = x.des.toLowerCase();
      if (!refsParNom.has(k)) refsParNom.set(k, []);
      refsParNom.get(k).push(ref);
    }
    const nomFinal = new Map(); // ref → { des, anomalie }
    for (const [ref, x] of parRef) {
      if (!x.des) { nomFinal.set(ref, { des: `ARTICLE ${ref}`, anomalie: 'Désignation vide' }); continue; }
      const refs = refsParNom.get(x.des.toLowerCase());
      if (refs.length > 1 && refs[0] !== ref) nomFinal.set(ref, { des: `${x.des} (réf ${ref})`, anomalie: 'Désignation portée par plusieurs références' });
      else nomFinal.set(ref, { des: x.des, anomalie: null });
    }
    console.log(`0. Fichiers lus et cohérents : ${parRef.size} références`);

    // ---------- 1. Boutique existante : tout effacer (sauf paramètres) ----------
    const B0 = existante._id;
    const cols = (await db.listCollections().toArray()).map((c) => c.name).sort();
    console.log(`\n1. « ${existante.nom} » → « ${CIBLES[0].nom} » : effacement des données`);
    for (const c of cols) {
      if (GARDER.has(c)) continue;
      const n = await db.collection(c).countDocuments({ boutique: B0 });
      if (!n) continue;
      console.log(`   ${c} : ${n}`);
      if (APPLY) await db.collection(c).deleteMany({ boutique: B0 });
    }
    const compteurs = await db.collection('counters').find({ _id: { $regex: `:${BOUTIQUE_EXISTANTE}:` } }).toArray();
    console.log(`   compteurs (numérotation) : ${compteurs.length}`);
    if (APPLY) {
      await db.collection('counters').deleteMany({ _id: { $in: compteurs.map((c) => c._id) } });
      await db.collection('boutiques').updateOne({ _id: B0, organisation: ORG }, { $set: { nom: CIBLES[0].nom, updatedAt: new Date() } });
    }

    // ---------- 2. Boutiques ----------
    console.log('\n2. Boutiques');
    const ids = { [CIBLES[0].nom]: B0 };
    for (const c of CIBLES.slice(1)) {
      const deja = await db.collection('boutiques').findOne({ organisation: ORG, nom: c.nom });
      if (deja) { ids[c.nom] = deja._id; console.log(`   « ${c.nom} » existe déjà`); continue; }
      if (!APPLY) { ids[c.nom] = new mongoose.Types.ObjectId(); console.log(`   « ${c.nom} » sera créée`); continue; }
      const code = (await db.collection('boutiques').findOne({ code: c.code })) ? await generateBoutiqueCode(c.nom) : c.code;
      const b = await Boutique.create({ organisation: ORG, nom: c.nom, code });
      ids[c.nom] = b._id;
      console.log(`   « ${c.nom} » créée (${b.code})`);
    }
    if (APPLY) {
      await db.collection('users').updateMany({ organisation: ORG }, { $addToSet: { boutiques: { $each: Object.values(ids) } } });
      // Paramètres des nouvelles boutiques : mêmes réglages de stock / prix que la boutique existante
      const p0 = await db.collection('parametresateliers').findOne({ boutique: B0 });
      for (const c of CIBLES.slice(1)) {
        const b = ids[c.nom];
        if (await db.collection('parametresateliers').findOne({ boutique: b })) continue;
        await db.collection('parametresateliers').insertOne({
          organisation: ORG, boutique: b, modeStock: p0?.modeStock || 'simplifie', methodeValorisation: p0?.methodeValorisation || 'cmp',
          prixTTC: p0?.prixTTC !== false, tauxTVA: 19, tauxTVAAutorises: [7, 19], createdAt: new Date(), updatedAt: new Date(),
        });
      }
    }

    // ---------- 3. Référentiels : catégorie « Produits », types de produit, catalogue ----------
    const familles = new Map(); // nom → code
    for (const l of Object.values(lus).flat()) if (l.famNom) familles.set(l.famNom, l.famCode);
    console.log(`\n3. ${familles.size} familles → types de produit + catalogue`);
    let catProduits = null;
    const types = new Map();
    const noeuds = new Map();
    if (APPLY) {
      const famP = await Famille.findOneAndUpdate({ organisation: ORG, nom: 'Produits' }, { $setOnInsert: { organisation: ORG, nom: 'Produits' } }, { upsert: true, returnDocument: 'after' });
      catProduits = (await Categorie.findOneAndUpdate({ organisation: ORG, nom: 'Produits', famille: famP._id }, { $setOnInsert: { organisation: ORG, nom: 'Produits', famille: famP._id } }, { upsert: true, returnDocument: 'after' }))._id;
      const existants = await TypeArticle.find({ organisation: ORG }).lean();
      for (const [nom, code] of familles) {
        let t = existants.find((x) => x.nom.toLowerCase() === nom.toLowerCase());
        if (!t) t = await TypeArticle.create({ organisation: ORG, nom, ordre: Number(code) || 999 });
        types.set(nom, t._id);
        let n = await NoeudCatalogue.findOne({ organisation: ORG, parent: null, nom }).collation({ locale: 'fr', strength: 2 });
        if (!n) n = await NoeudCatalogue.create({ organisation: ORG, nom, parent: null, ancetres: [], niveau: 1, chemin: nom, ordre: Number(code) || 0 });
        noeuds.set(nom, n._id);
      }
    }

    // ---------- 4. Articles ----------
    console.log('\n4. Articles');
    for (const c of CIBLES) {
      const B = ids[c.nom];
      // Reprise : articles déjà importés dans cette boutique (relance après un arrêt)
      const deja = new Set(APPLY ? (await db.collection('stocks').find({ boutique: B }, { projection: { reference: 1 } }).toArray()).map((x) => x.reference) : []);
      let crees = 0; let enStock = 0; let valeur = 0; let ignores = 0;
      for (const l of lus[c.nom]) {
        if (deja.has(l.ref)) { ignores += 1; continue; }
        const nf = nomFinal.get(l.ref);
        const des = nf.des;
        if (nf.anomalie) noter(c.nom, l.ref, l.des, nf.anomalie, `« ${des} »`);
        if (l.famVide) noter(c.nom, l.ref, des, 'Famille vide', 'famille DIVERS');
        let tva = l.tva;
        if (![7, 19].includes(tva)) { noter(c.nom, l.ref, des, `TVA ${tva ?? 'vide'}`, 'TVA 19 %'); tva = 19; }
        let cmp = l.cmupHT > 0 ? r3(l.cmupHT) : null;
        if (cmp === null && l.paTTC > 0) {
          cmp = r3(l.paTTC / (1 + tva / 100));
          if (l.qte > 0) noter(c.nom, l.ref, des, 'CMUP 0 avec du stock', `coût = prix d'achat HT ${cmp}`);
        }
        if (cmp === null && l.qte > 0) noter(c.nom, l.ref, des, 'Ni CMUP ni prix d\'achat', 'coût inconnu (à saisir)');
        const prixVente = l.pvTTC > 0 ? r3(l.pvTTC) : null;
        if (prixVente === null) noter(c.nom, l.ref, des, 'Prix de vente 0', 'prix vide (à saisir)');
        const doc = {
          organisation: ORG, boutique: B, designation: des, reference: l.ref,
          categorie: catProduits, typeArticle: types.get(l.famNom) || null, catalogue: noeuds.get(l.famNom) || null,
          quantite: l.qte, seuilAlerte: 0, prixIndicatif: 0, prixVente, tauxTVA: tva, unite: 'pièce',
          usage: 'vente', commissionActive: false, cmp, dernierCoutAchat: cmp, cmpQuantiteBase: l.qte, createdBy: admin._id,
        };
        crees += 1;
        if (l.qte > 0) { enStock += 1; valeur += (cmp || 0) * l.qte; }
        if (!APPLY) continue;
        // Article + son lot + son mouvement ensemble : une relance après un arrêt reste complète
        const st = await Stock.create(doc);
        if (cmp !== null && l.qte > 0) {
          await LotStock.create({ organisation: ORG, stock: st._id, boutique: B, quantiteInitiale: l.qte, quantiteRestante: l.qte, coutUnitaire: cmp, source: 'CREATION' });
        }
        await MouvementStock.create({
          organisation: ORG, stock: st._id, boutique: B, type: 'CREATION', quantite: l.qte, quantiteAvant: 0, quantiteApres: l.qte,
          motif: `Import initial (${c.fichier})`, createdBy: admin._id,
        });
      }
      console.log(`   « ${c.nom} » : ${crees} articles${ignores ? ` (+ ${ignores} déjà importés)` : ''}, ${enStock} en stock, valeur ${r3(valeur)} DT HT`);
    }

    // ---------- Rapport ----------
    const csv = ['Boutique;Référence;Désignation;Anomalie;Correction appliquée',
      ...rapport.map((x) => [x.boutique, x.ref, x.des, x.anomalie, x.correction].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';'))].join('\r\n');
    fs.writeFileSync(path.join(dossier, 'rapport_import_articles.csv'), `﻿${csv}`);
    console.log(`\nAnomalies corrigées : ${rapport.length} (rapport_import_articles.csv)`);
    const parType = {};
    for (const x of rapport) parType[x.anomalie] = (parType[x.anomalie] || 0) + 1;
    console.log(JSON.stringify(parType, null, 1));
  });
  await mongoose.disconnect();
};

main().catch(async (e) => { console.error('❌', e.message); await mongoose.disconnect(); process.exit(1); });
