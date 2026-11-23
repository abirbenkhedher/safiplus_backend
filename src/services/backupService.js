// ============================================================
// ✅ Sauvegarde de la base (+ pièces jointes) sans outil externe
//
//  Un dossier par sauvegarde : <BACKUP_DIR>/safiteck_AAAA-MM-JJ_HH-mm-ss/
//    - <collection>.jsonl.gz : un document par ligne (Extended JSON : types conservés)
//    - manifest.json         : date, base, nombre de documents et index par collection
//    - uploads/              : copie des pièces jointes
//  Les sauvegardes les plus anciennes sont supprimées (BACKUP_KEEP, 14 par défaut).
//
//  Variables .env :
//    BACKUP_DIR   dossier de destination (idéalement un autre disque ou un dossier
//                 synchronisé : OneDrive, Google Drive…). Défaut : safiplus_backend/backup
//    BACKUP_KEEP  nombre de sauvegardes conservées (14)
//    BACKUP_AUTO  false pour désactiver la sauvegarde quotidienne du serveur
//    BACKUP_HEURE heure de la sauvegarde quotidienne (02:30)
//
//  Restauration : npm run restore -- <dossier> --confirmer <nom_de_la_base>
// ============================================================
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const mongoose = require('mongoose');
const logger = require('../config/logger');

const { EJSON } = mongoose.mongo.BSON;
const RACINE = path.resolve(__dirname, '..', '..');
const PREFIXE = 'safiteck_';
const dossierSauvegardes = () => path.resolve(RACINE, process.env.BACKUP_DIR || 'backup');
const dossierUploads = () => path.join(RACINE, 'uploads');

const deux = (n) => String(n).padStart(2, '0');
const horodatage = (d = new Date()) =>
  `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())}_${deux(d.getHours())}-${deux(d.getMinutes())}-${deux(d.getSeconds())}`;

const compterFichiers = (dir) => {
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir, { withFileTypes: true })
    .reduce((n, e) => n + (e.isDirectory() ? compterFichiers(path.join(dir, e.name)) : 1), 0);
};

/** Sauvegardes complètes existantes (avec manifest), de la plus ancienne à la plus récente. */
const listerSauvegardes = (dir = dossierSauvegardes()) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(PREFIXE) && fs.existsSync(path.join(dir, e.name, 'manifest.json')))
    .map((e) => e.name).sort()
    .map((nom) => ({ nom, chemin: path.join(dir, nom) }));
};

/** Exporte une collection en JSON Lines compressé. Retourne le nombre de documents. */
const exporterCollection = async (coll, fichier) => {
  let n = 0;
  const cursor = coll.find({}, { batchSize: 1000 });
  async function* lignes() {
    for await (const doc of cursor) { n += 1; yield `${EJSON.stringify(doc, { relaxed: false })}\n`; }
  }
  await pipeline(Readable.from(lignes()), zlib.createGzip(), fs.createWriteStream(fichier));
  return n;
};

let enCours = false;

/**
 * Sauvegarde la base de la connexion mongoose active.
 * @returns {{ chemin, manifest, supprimees }}
 */
const sauvegarder = async ({ dir = dossierSauvegardes(), garder = Number(process.env.BACKUP_KEEP) || 14, avecFichiers = true } = {}) => {
  if (enCours) throw new Error('Une sauvegarde est déjà en cours');
  if (mongoose.connection.readyState !== 1) throw new Error('Base de données non connectée');
  enCours = true;
  const debut = Date.now();
  const nom = `${PREFIXE}${horodatage()}`;
  const tmp = path.join(dir, `${nom}.en-cours`);
  try {
    fs.mkdirSync(tmp, { recursive: true });
    const db = mongoose.connection.db;
    const collections = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray())
      .map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();

    const manifest = { version: 1, date: new Date().toISOString(), base: db.databaseName, collections: [], uploads: 0 };
    for (const c of collections) {
      const coll = db.collection(c);
      const documents = await exporterCollection(coll, path.join(tmp, `${c}.jsonl.gz`));
      const indexes = (await coll.indexes()).filter((i) => i.name !== '_id_');
      manifest.collections.push({ nom: c, documents, indexes });
    }
    if (avecFichiers && fs.existsSync(dossierUploads())) {
      await fs.promises.cp(dossierUploads(), path.join(tmp, 'uploads'), { recursive: true });
      manifest.uploads = compterFichiers(path.join(tmp, 'uploads'));
    }
    manifest.dureeMs = Date.now() - debut;
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const chemin = path.join(dir, nom);
    fs.renameSync(tmp, chemin); // la sauvegarde n'apparaît complète qu'une fois terminée

    // Rotation : on garde les « garder » plus récentes
    const toutes = listerSauvegardes(dir);
    const supprimees = toutes.slice(0, Math.max(0, toutes.length - garder));
    for (const s of supprimees) fs.rmSync(s.chemin, { recursive: true, force: true });

    const total = manifest.collections.reduce((t, c) => t + c.documents, 0);
    logger.info(`💾 Sauvegarde ${nom} : ${manifest.collections.length} collections, ${total} documents, ${manifest.uploads} fichiers (${manifest.dureeMs} ms)`);
    return { chemin, manifest, supprimees: supprimees.map((s) => s.nom) };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  } finally {
    enCours = false;
  }
};

/** Lit les documents d'une collection sauvegardée, par lots. */
async function* lireCollection(fichier, taille = 1000) {
  const rl = readline.createInterface({ input: fs.createReadStream(fichier).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let lot = [];
  for await (const ligne of rl) {
    if (!ligne.trim()) continue;
    lot.push(EJSON.parse(ligne, { relaxed: false }));
    if (lot.length >= taille) { yield lot; lot = []; }
  }
  if (lot.length) yield lot;
}

/** Définition d'index relue par MongoDB → définition acceptée par createIndexes. */
const specIndex = (i) => {
  const { v, ns, textIndexVersion, ...spec } = i; // eslint-disable-line no-unused-vars
  if (spec.key && spec.key._fts) {
    // Index texte : MongoDB renvoie { _fts, _ftsx } ; on reconstruit les champs à partir des poids
    const key = {};
    Object.entries(spec.key).forEach(([k, val]) => { if (k === '_fts') Object.keys(spec.weights || {}).forEach((w) => { key[w] = 'text'; }); else if (k !== '_ftsx') key[k] = val; });
    spec.key = key;
  }
  return spec;
};

/**
 * Restaure une sauvegarde dans la base de la connexion mongoose active.
 * ⚠️ Remplace les collections présentes dans la sauvegarde.
 */
const restaurer = async (chemin, { avecFichiers = false } = {}) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(chemin, 'manifest.json'), 'utf8'));
  const db = mongoose.connection.db;
  const existantes = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const resultat = [];
  for (const c of manifest.collections) {
    if (existantes.has(c.nom)) await db.collection(c.nom).drop();
    await db.createCollection(c.nom);
    const coll = db.collection(c.nom);
    let n = 0;
    for await (const lot of lireCollection(path.join(chemin, `${c.nom}.jsonl.gz`))) {
      await coll.insertMany(lot, { ordered: true });
      n += lot.length;
    }
    if (c.indexes.length) await coll.createIndexes(c.indexes.map(specIndex));
    if (n !== c.documents) throw new Error(`${c.nom} : ${n} documents restaurés au lieu de ${c.documents}`);
    resultat.push({ nom: c.nom, documents: n });
  }
  if (avecFichiers && fs.existsSync(path.join(chemin, 'uploads'))) {
    await fs.promises.cp(path.join(chemin, 'uploads'), dossierUploads(), { recursive: true, force: true });
  }
  return { manifest, collections: resultat };
};

// ============================================================
// Sauvegarde quotidienne dans le serveur
// ============================================================
const prochaineExecution = (heure, maintenant = new Date()) => {
  const [h, m] = String(heure).split(':').map((x) => Number(x) || 0);
  const d = new Date(maintenant);
  d.setHours(h, m, 0, 0);
  if (d <= maintenant) d.setDate(d.getDate() + 1);
  return d;
};

const lancer = async () => {
  try { await sauvegarder(); }
  catch (e) { logger.error(`❌ Sauvegarde automatique échouée : ${e.message}`, { stack: e.stack }); }
};

const demarrerSauvegardeAuto = () => {
  if (process.env.NODE_ENV === 'test') return; // jamais pendant les tests (base jetable)
  if (String(process.env.BACKUP_AUTO).toLowerCase() === 'false') {
    logger.warn('⚠️ Sauvegarde automatique désactivée (BACKUP_AUTO=false)');
    return;
  }
  const heure = process.env.BACKUP_HEURE || '02:30';
  const planifier = () => {
    const quand = prochaineExecution(heure);
    const t = setTimeout(async () => { await lancer(); planifier(); }, quand - Date.now());
    t.unref();
  };
  planifier();

  // Serveur éteint à l'heure prévue : si la dernière sauvegarde a plus de 24 h, on en fait une 5 min après le démarrage
  const derniere = listerSauvegardes().pop();
  const age = derniere ? Date.now() - fs.statSync(path.join(derniere.chemin, 'manifest.json')).mtimeMs : Infinity;
  if (age > 24 * 3600 * 1000) setTimeout(lancer, 5 * 60 * 1000).unref();

  logger.info(`💾 Sauvegarde automatique chaque jour à ${heure} → ${dossierSauvegardes()}`);
};

module.exports = { sauvegarder, restaurer, listerSauvegardes, demarrerSauvegardeAuto, dossierSauvegardes, prochaineExecution };
