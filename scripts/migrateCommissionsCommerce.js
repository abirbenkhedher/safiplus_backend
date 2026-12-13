// scripts/migrateCommissionsCommerce.js
// ============================================================
// ✅ Commissions Commerce — lot 1 : complète les ventes existantes
//   - commercial vide → créateur du document (avoir : commercial de sa facture) ;
//   - regleLe (date de règlement complet) des factures / tickets validés et soldés :
//     date du dernier règlement affecté (sinon date du document) ;
//     avoir d'une facture soldée : max(date de l'avoir, regleLe de la facture).
// Ré-exécutable sans risque (ne touche que les champs vides).
//
// Par défaut : simulation (rien n'est écrit). Options :
//   --apply                 exécute
//   --organisation=<id>     limite à une société
//   npm run migrate:commissions-commerce               (simulation)
//   npm run migrate:commissions-commerce -- --apply    (exécution)
// ⚠️ Faites une sauvegarde (mongodump) avant --apply.
// ============================================================
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1] || null;
const ORG = arg('organisation');
const URI = process.env.MIGRATE_MONGODB_URI || process.env.MONGODB_URI;
const toM = (v) => Math.round((Number(v) || 0) * 1000);

const run = async () => {
  await mongoose.connect(URI);
  const db = mongoose.connection.db;
  const Docs = db.collection('documentventes');
  const Regs = db.collection('reglements');
  const Reps = db.collection('reparations');
  const base = ORG ? { organisation: new mongoose.Types.ObjectId(ORG) } : {};
  console.log(APPLY ? '▶ EXÉCUTION' : '▶ SIMULATION (ajoutez --apply pour écrire)');

  // 1) Commercial
  const sansCommercial = await Docs.countDocuments({ ...base, type: { $ne: 'AVOIR' }, commercial: { $in: [null] } });
  console.log(`Commercial : ${sansCommercial} document(s) reçoivent leur créateur`);
  if (APPLY) {
    await Docs.updateMany({ ...base, type: { $ne: 'AVOIR' }, commercial: { $in: [null] } }, [{ $set: { commercial: '$createdBy' } }]);
  }

  // 2) regleLe des factures / tickets
  const docs = await Docs.find({ ...base, type: { $in: ['FACTURE', 'TICKET'] }, statut: 'valide', isDeleted: { $ne: true } })
    .project({ date: 1, netAPayer: 1, montantAvoirs: 1, montantRegleDirect: 1, reparations: 1, regleLe: 1, commercial: 1, createdBy: 1 }).toArray();
  const repIds = [...new Set(docs.flatMap((d) => (d.reparations || []).map(String)))];
  const acomptes = new Map((await Reps.find({ _id: { $in: repIds.map((x) => new mongoose.Types.ObjectId(x)) } })
    .project({ acompte: 1 }).toArray()).map((r) => [String(r._id), toM(r.acompte)]));
  let soldes = 0; let ecrits = 0; let avoirsEcrits = 0;
  for (const d of docs) {
    const duM = toM(d.netAPayer) - toM(d.montantAvoirs);
    const regleM = toM(d.montantRegleDirect) + (d.reparations || []).reduce((s, id) => s + (acomptes.get(String(id)) || 0), 0);
    const solde = duM - regleM <= 0;
    let regleLe = d.regleLe || null;
    if (solde) {
      soldes += 1;
      if (!regleLe) {
        const dernier = await Regs.find({ statut: 'valide', 'affectations.document': d._id }).sort({ date: -1 }).limit(1).project({ date: 1 }).toArray();
        regleLe = dernier[0]?.date || d.date;
        ecrits += 1;
        if (APPLY) await Docs.updateOne({ _id: d._id }, { $set: { regleLe } });
      }
    }
    // Avoirs : même commercial que la facture ; « clôturés » si la facture est soldée
    const avoirs = await Docs.find({ factureOrigine: d._id, type: 'AVOIR', statut: 'valide' }).project({ date: 1, regleLe: 1, commercial: 1 }).toArray();
    for (const a of avoirs) {
      const set = {};
      if (!a.commercial) set.commercial = d.commercial || d.createdBy;
      if (solde && !a.regleLe) set.regleLe = new Date(Math.max(new Date(a.date).getTime(), new Date(regleLe).getTime()));
      if (Object.keys(set).length) {
        avoirsEcrits += 1;
        if (APPLY) await Docs.updateOne({ _id: a._id }, { $set: set });
      }
    }
  }
  console.log(`Factures / tickets validés : ${docs.length}, soldés : ${soldes}, date de règlement à écrire : ${ecrits}`);
  console.log(`Avoirs complétés : ${avoirsEcrits}`);
  await mongoose.disconnect();
  console.log(APPLY ? '✅ Terminé' : 'ℹ️ Simulation terminée : rien n\'a été écrit');
};

run().catch((e) => { console.error(e); process.exit(1); });
