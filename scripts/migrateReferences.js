// scripts/migrateReferences.js
// ============================================================
// ✅ MIGRATION §2.2 — RÉFÉRENCE INTERNE OBLIGATOIRE ET UNIQUE
//  1. Types d'article sans préfixe : préfixe déduit du nom (Chargeur → CHA).
//  2. Références existantes normalisées (majuscules, espaces → tirets).
//  3. Doublons : dans une boutique, l'article le plus ancien garde la référence,
//     les autres en reçoivent une nouvelle ; entre boutiques, la même référence
//     ne peut désigner que le même produit (sinon nouvelle référence).
//  4. Articles sans référence : PREFIXE-0001… ; le même produit (même type,
//     marque, modèle, désignation) dans plusieurs boutiques reçoit la même.
//  5. Compteurs « reference:<org>:<prefixe> » au plus grand numéro, index unique créé.
//  Stock, coûts et historique ne sont pas touchés.
//
// Par défaut : simulation (rien n'est écrit). Pour appliquer : --apply
//   npm run migrate:references            (simulation)
//   npm run migrate:references -- --apply (exécution)
// ⚠️ Faites une sauvegarde (mongodump) avant --apply.
// ============================================================
require('dotenv').config();
const mongoose = require('mongoose');
const Stock = require('../src/models/Stock');
const TypeArticle = require('../src/models/TypeArticle');
const Counter = require('../src/models/Counter');
const { prefixeDeNom, normaliser } = require('../src/services/referenceArticle');

const APPLY = process.argv.includes('--apply');
const URI = process.env.MIGRATE_MONGODB_URI || process.env.MONGODB_URI;

const cleProduit = (s) => [s.categorie || '', s.objet || '', s.typeArticle, s.marque || '', s.modele || '', String(s.designation || '').toLowerCase()].map(String).join('|');

const migrate = async () => {
  await mongoose.connect(URI);
  console.log(`✅ Connecté — mode ${APPLY ? 'EXÉCUTION' : 'SIMULATION (ajoutez --apply)'}\n`);
  const colS = Stock.collection;
  const colT = TypeArticle.collection;
  const total = { prefixes: 0, normalisees: 0, doublons: 0, creees: 0, partagees: 0 };

  // 1. Préfixes des types
  const types = await colT.find({}).toArray();
  const prefixe = new Map();
  for (const t of types) {
    let p = t.prefixeReference;
    if (!p) {
      p = prefixeDeNom(t.nom);
      total.prefixes += 1;
      if (APPLY) await colT.updateOne({ _id: t._id }, { $set: { prefixeReference: p } });
    }
    prefixe.set(String(t._id), p);
  }

  const orgIds = await colS.distinct('organisation');
  for (const org of orgIds) {
    const stocks = await colS.find({ organisation: org }).sort({ createdAt: 1, _id: 1 }).toArray();
    const updates = new Map(); // _id → nouvelle référence
    const parRef = new Map();  // référence → { boutiques: Map(boutique → _id), produit }
    const parProduit = new Map(); // produit → référence
    const sansRef = [];

    // 2 et 3. Références existantes : normalisées, doublons écartés
    for (const s of stocks) {
      const ref = normaliser(s.reference);
      if (!ref) { sansRef.push(s); continue; }
      if (ref !== s.reference) { updates.set(String(s._id), ref); total.normalisees += 1; }
      const deja = parRef.get(ref);
      if (!deja) {
        parRef.set(ref, { boutiques: new Map([[String(s.boutique), s._id]]), produit: cleProduit(s) });
        if (!parProduit.has(cleProduit(s))) parProduit.set(cleProduit(s), ref);
        continue;
      }
      if (deja.boutiques.has(String(s.boutique)) || deja.produit !== cleProduit(s)) {
        console.log(`   ⚠️  référence ${ref} en double → l'article ${s._id} (${s.designation || 'sans désignation'}) en recevra une nouvelle`);
        total.doublons += 1;
        updates.delete(String(s._id));
        sansRef.push(s);
        continue;
      }
      deja.boutiques.set(String(s.boutique), s._id); // même produit, autre boutique : OK
    }

    // 4. Nouvelles références (numéros libres de la société, par préfixe)
    const max = new Map();
    for (const ref of parRef.keys()) {
      const m = /^([A-Z0-9]+)-(\d+)$/.exec(ref);
      if (m) max.set(m[1], Math.max(max.get(m[1]) || 0, Number(m[2])));
    }
    for (const s of sansRef) {
      const k = cleProduit(s);
      const partagee = parProduit.get(k);
      if (partagee && !parRef.get(partagee).boutiques.has(String(s.boutique))) {
        updates.set(String(s._id), partagee);
        parRef.get(partagee).boutiques.set(String(s.boutique), s._id);
        total.partagees += 1;
        continue;
      }
      const p = prefixe.get(String(s.typeArticle)) || 'ART';
      let n = (max.get(p) || 0) + 1;
      while (parRef.has(`${p}-${String(n).padStart(4, '0')}`)) n += 1;
      max.set(p, n);
      const ref = `${p}-${String(n).padStart(4, '0')}`;
      parRef.set(ref, { boutiques: new Map([[String(s.boutique), s._id]]), produit: k });
      if (!parProduit.has(k)) parProduit.set(k, ref);
      updates.set(String(s._id), ref);
      total.creees += 1;
    }

    console.log(`🏢 Organisation ${org} : ${stocks.length} article(s), ${updates.size} à mettre à jour`);
    [...updates.entries()].slice(0, 5).forEach(([id, ref]) => {
      const s = stocks.find((x) => String(x._id) === id);
      console.log(`   ${s.designation || id} : « ${s.reference || ''} » → ${ref}`);
    });
    if (APPLY) {
      // Deux passes : valeur temporaire unique, puis valeur finale (aucune collision avec l'index unique)
      const ids = [...updates.keys()].map((id) => new mongoose.Types.ObjectId(id));
      for (const _id of ids) await colS.updateOne({ _id }, { $set: { reference: `__MIGRATION__${_id}` } });
      for (const [id, ref] of updates) await colS.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { reference: ref } });
      // 5. Compteurs : au plus grand numéro de chaque préfixe
      for (const [p, n] of max) {
        await Counter.updateOne({ _id: `reference:${org}:${p}` }, { $max: { seq: n } }, { upsert: true });
      }
    }
  }

  console.log(`\nPréfixes créés : ${total.prefixes} · références normalisées : ${total.normalisees} · doublons corrigés : ${total.doublons}`);
  console.log(`Références créées : ${total.creees} · reprises d'une autre boutique (même produit) : ${total.partagees}`);
  if (APPLY) {
    await Stock.init().catch((e) => { console.error('❌ Index :', e.message); process.exitCode = 1; });
    console.log('✅ Index « stock_reference_unique » en place');
  } else {
    console.log('\nSimulation terminée : rien n\'a été écrit. Relancez avec --apply.');
  }
  await mongoose.disconnect();
};

migrate().catch((e) => { console.error(e); process.exit(1); });
