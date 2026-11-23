// ============================================================
// ✅ Sauvegarde manuelle : npm run backup
//    Options : --dir <dossier>   --garder <n>   --sans-fichiers
//    Base sauvegardée : MONGODB_URI (ou BACKUP_MONGODB_URI si défini)
// ============================================================
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const { sauvegarder, dossierSauvegardes } = require('../src/services/backupService');

const arg = (nom) => { const i = process.argv.indexOf(nom); return i > -1 ? process.argv[i + 1] : undefined; };

(async () => {
  const uri = process.env.BACKUP_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri) { console.error('MONGODB_URI manquant'); process.exit(1); }
  await mongoose.connect(uri);
  try {
    const dir = arg('--dir') ? require('path').resolve(arg('--dir')) : dossierSauvegardes();
    const r = await sauvegarder({ dir, garder: Number(arg('--garder')) || undefined, avecFichiers: !process.argv.includes('--sans-fichiers') });
    const total = r.manifest.collections.reduce((t, c) => t + c.documents, 0);
    console.log(`✅ Sauvegarde terminée : ${r.chemin}`);
    console.log(`   Base « ${r.manifest.base} » : ${r.manifest.collections.length} collections, ${total} documents, ${r.manifest.uploads} fichiers joints`);
    if (r.supprimees.length) console.log(`   Anciennes sauvegardes supprimées : ${r.supprimees.join(', ')}`);
  } catch (e) {
    console.error(`❌ Sauvegarde échouée : ${e.message}`);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
