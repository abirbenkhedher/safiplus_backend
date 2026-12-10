// scripts/migrateSms.js
// ============================================================
// ✅ OPTION SMS : les sociétés existantes GARDENT leurs SMS.
//
//  Avant : SMS actifs par défaut (sms.actif absent ou true), coupés seulement pour
//  les essais en ligne (sms.actif = false).
//  Maintenant : option inactive par défaut. Ce script écrit explicitement, pour chaque
//  société qui avait les SMS : sms.actif = true, facturation « offert » (repère du
//  super admin), quota 0 (illimité) et passerelle « textbee » (elles continuent comme avant ;
//  les nouvelles sociétés utilisent le téléphone de leur boutique).
//  Les sociétés à sms.actif = false ne bougent pas.
//
//  À lancer JUSTE APRÈS le déploiement (sinon, les sociétés sans le champ n'envoient plus de SMS).
//  Rejouable sans risque.
//
//   npm run migrate:sms                (simulation : rien n'est écrit)
//   npm run migrate:sms -- --apply     (exécution)
// ============================================================
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const URI = process.env.MIGRATE_MONGODB_URI || process.env.MONGODB_URI;

(async () => {
  await mongoose.connect(URI);
  const orgs = mongoose.connection.collection('organisations');
  const filtre = { 'sms.actif': { $ne: false }, 'sms.facturation': { $exists: false } };
  const liste = await orgs.find(filtre).project({ nom: 1, sms: 1 }).toArray();
  const coupees = await orgs.countDocuments({ 'sms.actif': false });

  console.log(`${liste.length} société(s) gardent leurs SMS par textbee (option marquée « offert ») :`);
  liste.forEach((o) => console.log(`  • ${o.nom}${o.sms?.actif === true ? '' : ' (champ absent)'}`));
  console.log(`${coupees} société(s) sans SMS (essais en ligne) : inchangées.`);

  if (!APPLY) {
    console.log('\nSimulation : rien n\'a été écrit. Relancez avec --apply pour appliquer.');
  } else if (liste.length) {
    const r = await orgs.updateMany(filtre, { $set: { 'sms.actif': true, 'sms.facturation': 'offert', 'sms.quotaMensuel': 0, 'sms.passerelle': 'textbee' } });
    console.log(`\n✅ ${r.modifiedCount} société(s) mises à jour.`);
  } else {
    console.log('\nRien à faire.');
  }
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error('❌', e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
