// scripts/migrateOccasion.js
// ============================================================
// ✅ TRANSFERT des anciennes ventes d'occasion (saisies comme réparations dans une
//    catégorie « … OCCASION ») vers le module Vente occasion.
//
//  Pour chaque dossier :
//   - client, catégorie, objet, marque, modèle, état (= panne), accessoires, prix repris ;
//   - paiements reconstruits depuis l'historique des acomptes (date + mode d'origine).
//     Les acomptes reportés par un règlement sont marqués « hors caisse » (déjà comptés
//     via le règlement) → la caisse reste IDENTIQUE, jour par jour ;
//   - statut : livré / sorti → Vendu (date de livraison) ; non réparé / annulé → Annulé ;
//     sinon → Réservé ;
//   - reste à payer : une tranche unique (date prévue du dossier, sinon aujourd'hui),
//     marquée « déjà vue » (pas d'avalanche de popups) ;
//   - DATES D'ORIGINE conservées (date de création de la vente = date du dossier) ;
//   - ancien numéro gardé (origine.numero) ; le dossier de réparation est masqué
//     (isDeleted + transfereeVers) mais conservé pour la traçabilité.
//  Les commissions déjà calculées ne sont pas touchées.
//
// Par défaut : simulation (rien n'est écrit). Options :
//   --apply                 exécute
//   --avant=AAAA-MM-JJ      ne transfère que les dossiers créés avant cette date
//   --organisation=<id>     limite à une société
//   npm run migrate:occasion                (simulation)
//   npm run migrate:occasion -- --apply     (exécution)
// ⚠️ Faites une sauvegarde (mongodump) avant --apply.
// ============================================================
require('dotenv').config();
const mongoose = require('mongoose');
const { etapeReparation, normLabel } = require('../src/utils/etapeReparation');
const M = (n) => require(`../src/models/${n}`).collection;

const APPLY = process.argv.includes('--apply');
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1] || null;
const AVANT = arg('avant') ? new Date(`${arg('avant')}T00:00:00`) : null;
const ORG = arg('organisation');
const URI = process.env.MIGRATE_MONGODB_URI || process.env.MONGODB_URI;

const MODES = ['ESPECES', 'CARTE', 'CHEQUE', 'VIREMENT', 'TRAITE', 'AUTRE'];
const toM = (v) => Math.round((Number(v) || 0) * 1000);
const fromM = (m) => m / 1000;
const oid = () => new mongoose.Types.ObjectId();
const jourFr = (d) => (d ? new Date(d).toLocaleDateString('fr-FR') : '—');

/** Prix total du dossier (prix + imprévus acceptés), comme Reparation.prixTotal. */
const prixTotal = (r) => (Number(r.prix) || 0) + (r.diagnosticImprevus?.imprevus || [])
  .filter((i) => i.accepte === true).reduce((s, i) => s + (Number(i.prixSupplementaire) || 0), 0);

/** Paiements depuis l'historique des acomptes (même lecture que la caisse). */
const paiementsDe = (r) => {
  const mods = (r.modifications || []).filter((m) => m.field === 'acompte')
    .sort((a, b) => new Date(a.modifiedAt) - new Date(b.modifiedAt));
  const mode = (m) => (MODES.includes(m) ? m : 'ESPECES');
  const out = [];
  const initialM = toM(mods.length ? mods[0].oldValue : r.acompte);
  if (initialM > 0) {
    out.push({ _id: oid(), montant: fromM(initialM), mode: mode(r.modeAcompte), type: 'acompte', date: r.createdAt, par: r.createdBy, note: 'Acompte (ancien dossier)', horsCaisse: false });
  }
  for (const x of mods) {
    const d = toM(x.newValue) - toM(x.oldValue);
    if (!d) continue;
    out.push({
      _id: oid(), montant: fromM(d), mode: mode(x.modePaiement), type: d < 0 ? 'remboursement' : 'tranche',
      date: x.modifiedAt, par: x.modifiedBy, note: x.source === 'reglement' ? 'Réglé par un règlement (ancien dossier)' : 'Versement (ancien dossier)',
      horsCaisse: x.source === 'reglement',
    });
  }
  // Historique incomplet : l'écart est ajouté (hors caisse : on ignore quand il a été encaissé)
  const ecartM = toM(r.acompte) - out.reduce((t, p) => t + toM(p.montant), 0);
  if (ecartM) {
    out.push({ _id: oid(), montant: fromM(ecartM), mode: 'ESPECES', type: ecartM < 0 ? 'remboursement' : 'tranche', date: r.updatedAt || r.createdAt, par: r.createdBy, note: 'Ajustement (historique incomplet)', horsCaisse: true });
  }
  return { paiements: out, ecart: fromM(ecartM) };
};

const statutDe = (label) => {
  const n = normLabel(label);
  if (n.includes('ANNUL') || n.includes('NON REPARE')) return 'annule';
  if (etapeReparation(label) === 'livree') return 'vendu';
  return 'reserve';
};

const migrate = async () => {
  if (!URI) throw new Error('MONGODB_URI manquant');
  await mongoose.connect(URI);
  const db = mongoose.connection.db;
  console.log(`✅ Connecté — mode ${APPLY ? 'EXÉCUTION' : 'SIMULATION (ajoutez --apply)'}${AVANT ? ` — dossiers créés avant le ${jourFr(AVANT)}` : ''}\n`);
  void db;
  const C = { categories: M('Categorie'), status: M('Status'), reparations: M('Reparation'), users: M('User'), counters: M('Counter'), ventes: M('VenteOccasion') };
  const col = (n) => C[n];

  const catFiltre = { nom: { $regex: 'occasion', $options: 'i' }, ...(ORG ? { organisation: new mongoose.Types.ObjectId(ORG) } : {}) };
  const cats = await col('categories').find(catFiltre).project({ nom: 1 }).toArray();
  if (!cats.length) { console.log('Aucune catégorie « occasion » : rien à transférer.'); return; }
  const statuts = new Map((await col('status').find({}).project({ label: 1 }).toArray()).map((s) => [String(s._id), s.label]));

  const reps = await col('reparations').find({
    categorie: { $in: cats.map((c) => c._id) },
    isDeleted: { $ne: true },
    transfereeVers: null, // null = absent ou vide
    ...(AVANT ? { createdAt: { $lt: AVANT } } : {}),
  }).sort({ createdAt: 1 }).toArray();
  console.log(`${reps.length} ancien(s) dossier(s) d'occasion trouvé(s) (catégories : ${cats.map((c) => c.nom).join(', ')})\n`);

  const usersParOrg = new Map();
  const vuPar = async (org) => {
    const k = String(org);
    if (!usersParOrg.has(k)) usersParOrg.set(k, (await col('users').find({ organisation: org }).project({ _id: 1 }).toArray()).map((u) => u._id));
    return usersParOrg.get(k);
  };

  const bilan = { transferes: 0, ignores: 0, vendu: 0, reserve: 0, annule: 0, ecarts: 0, recents: 0 };
  const recentLimite = new Date(Date.now() - 62 * 24 * 3600 * 1000);
  const lignes = [];
  for (const r of reps) {
    const manque = [!r.client && 'client', !r.objet && 'objet', !r.marque && 'marque'].filter(Boolean);
    const prix = Math.round(prixTotal(r) * 1000) / 1000;
    if (!(prix > 0)) manque.push('prix');
    if (manque.length) {
      bilan.ignores += 1;
      lignes.push(`⏭️  ${r.numero} : ignoré (manque : ${manque.join(', ')}) — à compléter dans le dossier puis relancer`);
      continue;
    }
    const label = statuts.get(String(r.status)) || '';
    const statut = statutDe(label);
    const { paiements, ecart } = paiementsDe(r);
    if (ecart) bilan.ecarts += 1;
    const payeM = paiements.reduce((t, p) => t + toM(p.montant), 0);
    const resteM = statut === 'annule' ? 0 : Math.max(0, toM(prix) - payeM);
    const dateVente = statut === 'vendu' ? (r.dateLivraison || r.dateCloture || r.dateFinReelle || r.updatedAt || r.createdAt) : null;
    const echeances = resteM > 0 ? [{
      _id: oid(), date: r.datePrevisionnelle || new Date(), montant: fromM(resteM), montantPaye: 0, payeeLe: null, vuPar: await vuPar(r.organisation),
    }] : [];
    if (r.dateCloture && new Date(r.dateCloture) >= recentLimite) bilan.recents += 1;
    bilan[statut] += 1;
    bilan.transferes += 1;
    lignes.push(`➡️  ${r.numero} (${jourFr(r.createdAt)}) « ${label || '?'} » → ${statut.toUpperCase()} · prix ${fromM(toM(prix))} · payé ${fromM(payeM)}${resteM ? ` · reste ${fromM(resteM)} (1 tranche)` : ''}${ecart ? ` · ⚠️ historique incomplet (écart ${ecart})` : ''}`);
    if (!APPLY) continue;

    const year = new Date(r.createdAt).getFullYear();
    const cpt = await col('counters').findOneAndUpdate(
      { _id: `occasion:${r.boutique}:${year}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' }
    );
    const seq = (cpt?.value || cpt)?.seq;
    const etat = (Array.isArray(r.panneType) ? r.panneType : [r.panneType]).filter(Boolean).join(', ') || 'Non précisé';
    const vente = {
      organisation: r.organisation, boutique: r.boutique,
      numero: `VO-${year}-${String(seq).padStart(4, '0')}`,
      client: r.client, categorie: r.categorie, objet: r.objet, marque: r.marque, modele: r.modele || null,
      numeroSerie: '', etat, accessoires: r.accessoires || '',
      note: [`Repris du dossier ${r.numero}`, r.note, r.problemeDeclare].filter(Boolean).join(' — '),
      prix, statut, dateVente, paiements, echeances,
      ...(statut === 'annule' ? { annulation: { date: r.dateLivraison || r.updatedAt || r.createdAt, motif: `Repris : ancien statut « ${label} »`, rembourse: 0 } } : {}),
      origine: { reparation: r._id, numero: r.numero || null },
      createdBy: r.createdBy, isDeleted: false,
      createdAt: r.createdAt, updatedAt: new Date(), __v: 0,
    };
    const { insertedId } = await col('ventes').insertOne(vente);
    await col('reparations').updateOne({ _id: r._id }, { $set: { isDeleted: true, transfereeVers: insertedId } });
  }

  lignes.forEach((l) => console.log(l));
  console.log(`\n📊 ${bilan.transferes} à transférer (${bilan.vendu} vendues, ${bilan.reserve} réservées, ${bilan.annule} annulées), ${bilan.ignores} ignoré(s).`);
  if (bilan.ecarts) console.log(`⚠️  ${bilan.ecarts} dossier(s) à l'historique d'acomptes incomplet : l'écart est repris « hors caisse ».`);
  if (bilan.recents) console.log(`ℹ️  ${bilan.recents} dossier(s) clôturé(s) depuis moins de 2 mois : si les commissions de ce mois ne sont pas encore figées, utilisez --avant=AAAA-MM-01.`);
  console.log(APPLY ? '\n✅ Transfert terminé.' : '\nℹ️  Simulation : rien n\'a été écrit. Relancez avec --apply.');
};

migrate()
  .catch((e) => { console.error('❌', e); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
