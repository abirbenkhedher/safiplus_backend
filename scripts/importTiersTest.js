/* eslint-disable no-console, no-await-in-loop, no-continue */
// ============================================================
// ✅ IMPORT DES FOURNISSEURS ET DES CLIENTS PROFESSIONNELS — SOCIÉTÉ DE TEST « test organisation »
//
//   node scripts/importTiersTest.js <fournisseurs.xlsx> <clients.xlsx>            → simulation (rien n'est écrit)
//   node scripts/importTiersTest.js <fournisseurs.xlsx> <clients.xlsx> --apply    → écrit
//
// Règles décidées avec le client (2026-12-20) :
//  - Référence = colonne « Référence Safiteck » (001…, GOV001…, STE001…) ; l'ancienne référence Sage est ignorée.
//  - Fournisseurs : toute la feuille ; fournisseur existant (même référence, sinon même nom) complété,
//    jamais recréé ; fournisseurs existants absents du fichier : référence suivante (062…).
//  - Clients : feuilles « Gouvernementaux » et « Sociétés » SEULEMENT ; référence → code client ;
//    téléphone facultatif pour GOV / STE (modèle Client) ; client existant (même code, sinon même nom) complété.
//  - Adresse = Adresse, Ville, Région (sans répétition) ; N° identifiant → matricule fiscal.
//  - Rien n'est supprimé ; « Safi Info + » contrôlée avant / après.
//  - Le fichier Excel est lu directement (XML) : exceljs ne sait pas ouvrir ces fichiers.
// ============================================================
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const JSZip = require('jszip');
const { runWithTenant } = require('../src/config/tenantContext');

const ORG_ID = '6afeb354b1b11639ef6e8a8c';
const ORG_NOM = 'test organisation';
const SAFI_ID = '6afe1d7d413d9bb1cb6ba827';
const FEUILLES_CLIENTS = ['Gouvernementaux', 'Sociétés'];

const [fichierF, fichierC] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const APPLY = process.argv.includes('--apply');
if (!fichierF || !fichierC || !fs.existsSync(fichierF) || !fs.existsSync(fichierC)) {
  console.error('Usage : node scripts/importTiersTest.js <fournisseurs.xlsx> <clients.xlsx> [--apply]');
  process.exit(1);
}

const propre = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cle = (s) => propre(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const tel = (s) => propre(s).replace(/[^\d+]/g, '');
const adresseDe = (...parts) => {
  const out = [];
  for (const p of parts.map(propre).filter(Boolean)) if (!out.some((x) => cle(x).includes(cle(p)))) out.push(p);
  return out.join(', ');
};
const rapport = [];
const noter = (type, ref, nom, action, detail = '') => rapport.push([type, ref, nom, action, detail]);

// ---------- Lecture XLSX (XML) ----------
const dec = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const lireClasseur = async (fichier) => {
  const zip = await JSZip.loadAsync(fs.readFileSync(fichier));
  const lire = async (p) => (zip.file(p) ? zip.file(p).async('string') : '');
  const wb = await lire('xl/workbook.xml');
  const rels = await lire('xl/_rels/workbook.xml.rels');
  const sst = await lire('xl/sharedStrings.xml');
  const partages = [...sst.matchAll(/<(?:x:)?si>([\s\S]*?)<\/(?:x:)?si>/g)].map((m) => dec([...m[1].matchAll(/<(?:x:)?t[^>]*>([\s\S]*?)<\/(?:x:)?t>/g)].map((t) => t[1]).join('')));
  const feuilles = {};
  for (const m of wb.matchAll(/<(?:x:)?sheet\b[^>]*?name="([^"]*)"[^>]*?r:id="([^"]*)"/g)) {
    const rel = new RegExp(`<Relationship\\b[^>]*Id="${m[2]}"[^>]*>`).exec(rels)?.[0] || '';
    const cible = /Target="([^"]*)"/.exec(rel)?.[1];
    if (!cible) continue;
    const xml = await lire(cible.startsWith('/') ? cible.slice(1) : `xl/${cible}`);
    const lignes = [];
    for (const r of xml.matchAll(/<(?:x:)?row\b[^>]*>([\s\S]*?)<\/(?:x:)?row>/g)) {
      const cells = {};
      for (const c of r[1].matchAll(/<(?:x:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:x:)?c>)/g)) {
        const col = /r="([A-Z]+)\d+"/.exec(c[1])?.[1];
        let v = /<(?:x:)?v>([\s\S]*?)<\/(?:x:)?v>/.exec(c[2] || '')?.[1];
        if (v === undefined) v = /<(?:x:)?t[^>]*>([\s\S]*?)<\/(?:x:)?t>/.exec(c[2] || '')?.[1]; // inlineStr
        v = v === undefined ? '' : dec(v);
        if (/t="s"/.test(c[1])) v = partages[Number(v)] ?? '';
        if (col) cells[col] = v;
      }
      lignes.push(cells);
    }
    const entete = lignes.shift() || {};
    const cols = Object.fromEntries(Object.entries(entete).map(([k, v]) => [propre(v), k]));
    feuilles[dec(m[1])] = lignes.map((l) => Object.fromEntries(Object.entries(cols).map(([titre, k]) => [titre, l[k] ?? ''])))
      .filter((l) => Object.values(l).some((x) => propre(x)));
  }
  return feuilles;
};

const main = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const ORG = new mongoose.Types.ObjectId(ORG_ID);
  const SAFI = new mongoose.Types.ObjectId(SAFI_ID);

  const org = await db.collection('organisations').findOne({ _id: ORG });
  if (!org || org.nom !== ORG_NOM) throw new Error(`Société ${ORG_ID} introuvable ou pas « ${ORG_NOM} » : arrêt`);
  const admin = await db.collection('users').findOne({ organisation: ORG, role: 'ADMIN' });
  if (!admin) throw new Error('Aucun administrateur dans la société de test');
  console.log(`${APPLY ? '🔴 ÉCRITURE' : '🟢 SIMULATION (rien n\'est écrit)'} — société « ${org.nom} »`);
  const photoSafi = async () => ({
    fournisseurs: await db.collection('fournisseurs').countDocuments({ organisation: SAFI }),
    clients: await db.collection('clients').countDocuments({ organisation: SAFI }),
    majF: (await db.collection('fournisseurs').find({ organisation: SAFI }).sort({ updatedAt: -1 }).limit(1).toArray())[0]?.updatedAt || null,
    majC: (await db.collection('clients').find({ organisation: SAFI }).sort({ updatedAt: -1 }).limit(1).toArray())[0]?.updatedAt || null,
  });
  const safiAvant = JSON.stringify(await photoSafi());

  // Contexte de la société de test : les modèles (tenantPlugin) remplissent / filtrent l'organisation
  const ctx = { organisation: ORG, boutiques: [], boutique: null, allowed: [] };
  await runWithTenant(ctx, async () => {
    const Fournisseur = require('../src/models/Fournisseur');
    const Client = require('../src/models/Client');
    // Le code du serveur doit avoir la référence fournisseur et le téléphone facultatif GOV / STE
    if (!Fournisseur.schema.path('reference') || typeof Client.telephoneFacultatif !== 'function') {
      throw new Error('Ce serveur n\'a pas encore la référence fournisseur / le téléphone facultatif : mettre l\'application à jour d\'abord : arrêt');
    }

    // =================== FOURNISSEURS ===================
    const ff = await lireClasseur(fichierF);
    const lignesF = Object.values(ff)[0] || [];
    const refsF = new Set();
    const fichierFourn = lignesF.map((l) => ({
      reference: propre(l['Référence Safiteck']), nom: propre(l['Intitulé']), telephone: tel(l['Téléphone']),
      adresse: adresseDe(l.Adresse, l.Ville, l['Région']), matriculeFiscal: propre(l['N° identifiant']),
      observation: propre(l.Contact) ? `Contact : ${propre(l.Contact)}` : '',
    }));
    for (const f of fichierFourn) {
      if (!f.reference || !f.nom) throw new Error(`Fournisseur sans référence ou sans nom (${f.reference} ${f.nom}) : arrêt`);
      if (refsF.has(f.reference)) throw new Error(`Référence fournisseur ${f.reference} en double : arrêt`);
      refsF.add(f.reference);
    }
    if (new Set(fichierFourn.map((f) => cle(f.nom))).size !== fichierFourn.length) throw new Error('Deux fournisseurs du fichier ont le même nom : arrêt');
    const existantsF = await Fournisseur.find({}).lean();
    const pris = new Set();
    let fCrees = 0; let fMaj = 0;
    for (const f of fichierFourn) {
      const ex = existantsF.find((x) => x.reference === f.reference) || existantsF.find((x) => cle(x.nom) === cle(f.nom));
      if (ex) {
        pris.add(String(ex._id));
        const $set = {};
        for (const k of ['reference', 'telephone', 'adresse', 'matriculeFiscal']) if (f[k] && f[k] !== (ex[k] || '')) $set[k] = f[k];
        if (f.observation && !(ex.observation || '').includes(f.observation)) $set.observation = propre(`${ex.observation || ''} ${f.observation}`);
        if (ex.isActive === false) $set.isActive = true;
        if (Object.keys($set).length) {
          fMaj += 1;
          noter('Fournisseur', f.reference, ex.nom, 'complété', Object.keys($set).join(', '));
          if (APPLY) await Fournisseur.updateOne({ _id: ex._id }, { $set });
        }
      } else {
        fCrees += 1;
        if (APPLY) await Fournisseur.create({ ...f, createdBy: admin._id });
      }
    }
    // Fournisseurs existants absents du fichier : référence suivante
    let suivante = Number([...refsF].filter((r) => /^\d+$/.test(r)).sort((a, b) => b - a)[0] || 0);
    const largeur = Math.max(3, ...[...refsF].filter((r) => /^\d+$/.test(r)).map((r) => r.length));
    let fHors = 0;
    for (const ex of existantsF.filter((x) => !pris.has(String(x._id)) && !x.reference)) {
      suivante += 1;
      const ref = String(suivante).padStart(largeur, '0');
      fHors += 1;
      noter('Fournisseur', ref, ex.nom, 'absent du fichier : gardé', `référence ${ref}`);
      if (APPLY) await Fournisseur.updateOne({ _id: ex._id }, { $set: { reference: ref } });
    }
    console.log(`Fournisseurs : ${fichierFourn.length} dans le fichier → ${fCrees} créés, ${fMaj} complétés ; ${fHors} existant(s) hors fichier numéroté(s)`);

    // =================== CLIENTS ===================
    const fc = await lireClasseur(fichierC);
    const lignesC = [];
    for (const nomF of FEUILLES_CLIENTS) {
      if (!fc[nomF]) throw new Error(`Feuille « ${nomF} » absente du fichier clients : arrêt`);
      lignesC.push(...fc[nomF]);
    }
    const fichierCli = lignesC.map((l) => ({
      code: propre(l['Référence Safiteck']).toUpperCase(), nom: propre(l['Intitulé']), phone: tel(l['Téléphone']),
      adresse: adresseDe(l.Adresse, l.Ville, l['Région']), matriculeFiscal: propre(l['N° identifiant']),
    }));
    const codes = new Set();
    for (const c of fichierCli) {
      if (!/^(GOV|STE)\d+$/.test(c.code)) throw new Error(`Client « ${c.nom} » : référence « ${c.code} » inattendue : arrêt`);
      if (!c.nom) throw new Error(`Client ${c.code} sans nom : arrêt`);
      if (codes.has(c.code)) throw new Error(`Référence client ${c.code} en double : arrêt`);
      codes.add(c.code);
    }
    const existantsC = await Client.find({}).lean();
    let cCrees = 0; let cMaj = 0; let sansTel = 0;
    for (const c of fichierCli) {
      const ex = existantsC.find((x) => x.code === c.code) || existantsC.find((x) => cle(x.nom) === cle(c.nom));
      // Téléphone déjà porté par un autre client : non repris (l'application refuse les doublons)
      if (c.phone) {
        const autre = existantsC.find((x) => x.phone === c.phone && String(x._id) !== String(ex?._id));
        if (autre) { noter('Client', c.code, c.nom, 'téléphone non repris', `${c.phone} déjà utilisé par ${autre.nom} (${autre.code})`); c.phone = ''; }
      }
      if (!c.phone) sansTel += 1;
      if (ex) {
        const $set = {};
        if (ex.code !== c.code) $set.code = c.code;
        for (const k of ['adresse', 'matriculeFiscal']) if (c[k] && c[k] !== (ex[k] || '')) $set[k] = c[k];
        if (c.phone && !ex.phone) $set.phone = c.phone;
        if (Object.keys($set).length) {
          cMaj += 1;
          noter('Client', c.code, ex.nom, `existant complété${$set.code && ex.code ? ` (ancien code ${ex.code})` : ''}`, Object.keys($set).join(', '));
          if (APPLY) await Client.updateOne({ _id: ex._id }, { $set });
        }
      } else {
        cCrees += 1;
        if (APPLY) await Client.create({ ...c, isActive: true });
      }
    }
    console.log(`Clients : ${fichierCli.length} (${FEUILLES_CLIENTS.join(' + ')}) → ${cCrees} créés, ${cMaj} complétés ; ${sansTel} sans téléphone`);
    const autres = Object.entries(fc).filter(([n]) => !FEUILLES_CLIENTS.includes(n)).map(([n, l]) => `${n} ${l.length}`);
    console.log(`   feuilles ignorées : ${autres.join(', ')}`);

    // Contrôle après écriture
    if (APPLY) {
      const nf = await Fournisseur.countDocuments({ reference: { $in: [...refsF] } });
      const nc = await Client.countDocuments({ code: { $in: [...codes] } });
      console.log(`Contrôle : ${nf}/${refsF.size} fournisseurs et ${nc}/${codes.size} clients trouvés par leur référence`);
    }
  });

  const safiApres = JSON.stringify(await photoSafi());
  console.log(safiAvant === safiApres ? '✅ Safi Info + : fournisseurs et clients identiques avant / après' : `⚠️ Safi Info + : changement ${safiAvant} → ${safiApres}`);
  const dossier = path.dirname(path.resolve(fichierC));
  fs.writeFileSync(path.join(dossier, 'rapport_import_tiers.csv'), `﻿${[['Type', 'Référence', 'Nom', 'Action', 'Détail'], ...rapport]
    .map((l) => l.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n')}`);
  console.log(`Rapport : rapport_import_tiers.csv (${rapport.length} lignes)`);
  await mongoose.disconnect();
};

main().catch(async (e) => { console.error('❌', e.message); await mongoose.disconnect(); process.exit(1); });
