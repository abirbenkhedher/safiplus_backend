// ============================================================
// ✅ Restauration d'une sauvegarde
//
//   npm run restore -- <dossier_sauvegarde> --confirmer <nom_de_la_base_cible>
//
//   Options :
//     --uri <mongodb://…>   base cible (défaut : MONGODB_URI). Conseillé : restaurer
//                           d'abord dans une base de test pour vérifier la sauvegarde.
//     --fichiers            restaure aussi les pièces jointes (dossier uploads/)
//     --sans-securite       ne pas sauvegarder la base cible avant de l'écraser
//
//   ⚠️ Les collections présentes dans la sauvegarde sont REMPLACÉES dans la base cible.
//      Par sécurité, la base cible est d'abord sauvegardée (dossier backup/avant-restauration).
//      Arrêtez le serveur pendant la restauration.
// ============================================================
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env') });
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const { sauvegarder, restaurer, dossierSauvegardes } = require('../src/services/backupService');

const arg = (nom) => { const i = process.argv.indexOf(nom); return i > -1 ? process.argv[i + 1] : undefined; };

(async () => {
  const dossier = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : null;
  if (!dossier || !fs.existsSync(path.join(dossier, 'manifest.json'))) {
    console.error('Usage : npm run restore -- <dossier_sauvegarde> --confirmer <nom_de_la_base_cible> [--uri …] [--fichiers]');
    console.error('Le dossier doit contenir manifest.json.');
    process.exit(1);
  }
  const uri = arg('--uri') || process.env.MONGODB_URI;
  await mongoose.connect(uri);
  const base = mongoose.connection.db.databaseName;
  const manifest = JSON.parse(fs.readFileSync(path.join(dossier, 'manifest.json'), 'utf8'));

  if (arg('--confirmer') !== base) {
    console.error(`Refus : la base cible est « ${base} ». Pour confirmer, ajoutez : --confirmer ${base}`);
    console.error(`(Sauvegarde du ${manifest.date} de la base « ${manifest.base} »)`);
    await mongoose.disconnect();
    process.exit(1);
  }
  try {
    if (!process.argv.includes('--sans-securite')) {
      const s = await sauvegarder({ dir: path.join(dossierSauvegardes(), 'avant-restauration'), garder: 5, avecFichiers: process.argv.includes('--fichiers') });
      console.log(`🛟 Base actuelle sauvegardée avant restauration : ${s.chemin}`);
    }
    const r = await restaurer(dossier, { avecFichiers: process.argv.includes('--fichiers') });
    const total = r.collections.reduce((t, c) => t + c.documents, 0);
    console.log(`✅ Restauration terminée dans « ${base} » : ${r.collections.length} collections, ${total} documents.`);
    if (process.argv.includes('--fichiers')) console.log('   Pièces jointes restaurées.');
  } catch (e) {
    console.error(`❌ Restauration échouée : ${e.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
