/* Test — organisation des achats : destination (vente / atelier / mixte), pièces commandées
 * pour une réparation, achats d'appareils d'occasion par période. Base ISOLÉE.
 * npm test -- achatsdestination
 */
const path = require('path');
const { spawn } = require('child_process');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runAsSystem } = req('src/config/tenantContext');

const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const PORT = 5993;
const BASE = `http://127.0.0.1:${PORT}/api`;
const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const api = async (method, url, { token, boutique, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (boutique) headers['X-Boutique-Id'] = String(boutique);
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : null };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ilYa = (n) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(11, 0, 0, 0); return d; };

async function initReplicaSet() {
  const c = await mongoose.createConnection(`mongodb://${RS_HOST}/admin?directConnection=true`).asPromise();
  try { await c.db.admin().command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { if (!/already initialized/.test(e.message)) throw e; }
  for (let i = 0; i < 60; i++) {
    if ((await c.db.admin().command({ hello: 1 })).isWritablePrimary) break;
    await wait(500);
  }
  await c.close();
}

async function seed() {
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const M = (n) => req(`src/models/${n}`);
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Modele, TypeArticle, Status, Client, Reparation, Stock, Fournisseur] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Modele', 'TypeArticle', 'Status', 'Client', 'Reparation', 'Stock', 'Fournisseur'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Achats' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Centre', code: 'CEN' });
    const B = await Boutique.create({ organisation: org._id, nom: 'Nord', code: 'NRD' });
    const owner = await User.create({ username: 'owner_a', password: 'secret123', firstName: 'Patron', lastName: 'A', role: 'ADMIN', isOwner: true, organisation: org._id });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'Apple', objet: obj._id });
    const mod = await Modele.create({ organisation: org._id, nom: 'iPhone 11', marque: mar._id });
    const typ = await TypeArticle.create({ organisation: org._id, nom: 'LCD' });
    const st = await Status.create({ organisation: org._id, label: 'En cours' });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client A', phone: '20000031' });
    const art = (boutique, designation, usage, extra = {}) => Stock.create({ organisation: org._id, boutique, categorie: cat._id, typeArticle: typ._id, designation, usage, quantite: 0, createdBy: owner._id, ...extra });
    const lcd = await art(A._id, 'Écran iPhone 11', 'reparation');
    const chargeur = await art(A._id, 'Chargeur 20W', 'vente');
    const rep = await Reparation.create({ organisation: org._id, boutique: A._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id, modele: mod._id, createdBy: owner._id, prix: 150, panneType: ['Écran'], status: st._id });
    const repB = await Reparation.create({ organisation: org._id, boutique: B._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id, modele: mod._id, createdBy: owner._id, prix: 80, panneType: ['Écran'], status: st._id });
    const four = await Fournisseur.create({ organisation: org._id, nom: 'Grossiste Pièces' });
    // Appareils d'occasion : un acheté il y a 5 jours, un il y a 60 jours
    await art(A._id, 'iPhone 11 occasion', 'occasion', { quantite: 1, occasion: { prixAchat: 600, dateAchat: ilYa(5), etat: 'Bon', vendeur: { nom: 'Sami' } } });
    await art(A._id, 'iPhone 8 occasion', 'occasion', { quantite: 1, occasion: { prixAchat: 200, dateAchat: ilYa(60), etat: 'Moyen' } });
    return { A, lcd, chargeur, rep, repB, four };
  });
}

async function main() {
  // Outil commun
  const { lireDestination, destinationCommune } = req('src/utils/destinationAchat');
  check('Destination : valeurs acceptées, vide par défaut', lireDestination('vente') === 'vente' && lireDestination(undefined) === '' && lireDestination('') === '');
  let refus = false; try { lireDestination('cuisine'); } catch { refus = true; }
  check('Destination inconnue refusée', refus);
  check('Destination commune : même → elle ; vente + atelier → mixte ; vide ignoré', destinationCommune([{ destination: 'reparation' }, { destination: 'reparation' }]) === 'reparation'
    && destinationCommune([{ destination: 'vente' }, { destination: 'reparation' }]) === 'mixte' && destinationCommune([{ destination: '' }, { destination: 'vente' }]) === 'vente');

  await initReplicaSet();
  const S = await seed();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK, env: { ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  server.stderr.on('data', (d) => { logs += d; });
  server.stdout.on('data', (d) => { logs += d; });
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/auth/login', { method: 'POST' }); break; } catch { await wait(500); } }
    const b = (await api('POST', '/auth/login', { body: { username: 'owner_a', password: 'secret123' } })).body;
    const T = b.accessToken || b.token || b.data?.accessToken;
    const o = (extra = {}) => ({ token: T, boutique: S.A._id, ...extra });
    const numRep = S.rep.numero;

    // Lot 4 : bon de commande avec une pièce pour la réparation
    let r = await api('POST', '/commandes-fournisseurs', o({ body: { fournisseurRef: S.four._id, fournisseur: 'Grossiste Pièces', destination: 'reparation',
      lignes: [{ stock: S.lcd._id, quantite: 2, prixUnitaire: 40, tauxTVA: 19, reparationNumero: numRep.toLowerCase() }, { stock: S.chargeur._id, quantite: 5, prixUnitaire: 8, tauxTVA: 19 }] } }));
    const cmd = r.body?.data;
    check('Bon de commande : destination « pièces atelier » enregistrée', r.status === 201 && cmd?.destination === 'reparation', r.body);
    check('Ligne liée à la réparation (n° retrouvé sans tenir compte des majuscules)', String(cmd?.lignes?.[0]?.reparation) === String(S.rep._id) && cmd.lignes[0].reparationNumero === numRep && !cmd.lignes[1].reparation, cmd?.lignes);
    r = await api('POST', '/commandes-fournisseurs', o({ body: { fournisseurRef: S.four._id, lignes: [{ stock: S.lcd._id, quantite: 1, prixUnitaire: 40, reparationNumero: 'R-INCONNU' }] } }));
    check('Réparation inconnue refusée', r.status === 400 && /introuvable/.test(r.body?.message), r.body);
    r = await api('POST', '/commandes-fournisseurs', o({ body: { fournisseurRef: S.four._id, lignes: [{ stock: S.lcd._id, quantite: 1, prixUnitaire: 40, reparationNumero: S.repB.numero }] } }));
    check('Réparation d\'une autre boutique refusée', r.status === 400, r.body);
    r = await api('POST', '/commandes-fournisseurs', o({ body: { fournisseurRef: S.four._id, destination: 'cuisine', lignes: [{ stock: S.lcd._id, quantite: 1, prixUnitaire: 40 }] } }));
    check('Destination invalide refusée', r.status === 400, r.body);

    r = await api('GET', `/reparations/${S.rep._id}/pieces-commandees`, o());
    check('Dossier : pièce « en préparation » (bon en brouillon)', r.status === 200 && r.body?.data?.length === 1 && r.body.data[0].statut === 'preparation', r.body);
    r = await api('POST', `/commandes-fournisseurs/${cmd._id}/valider`, o());
    check('Bon de commande validé', r.status === 200, r.body);
    r = await api('GET', `/reparations/${S.rep._id}/pieces-commandees`, o());
    check('Dossier : pièce « commandée », fournisseur et n° du bon', r.body?.data?.[0]?.statut === 'commandee' && r.body.data[0].fournisseur === 'Grossiste Pièces' && /^BCF-/.test(r.body.data[0].commande.numero), r.body?.data);

    const ligneLcd = cmd.lignes[0]._id;
    r = await api('POST', `/commandes-fournisseurs/${cmd._id}/receptionner`, o({ body: { lignes: [{ ligne: ligneLcd, quantite: 1 }] } }));
    const rec1 = r.body?.data;
    check('Réception partielle : destination reprise du bon de commande', r.status === 201 && rec1?.destination === 'reparation', r.body);
    r = await api('GET', `/reparations/${S.rep._id}/pieces-commandees`, o());
    check('Dossier : « arrivée en partie » (1 sur 2)', r.body?.data?.[0]?.statut === 'partielle' && r.body.data[0].quantiteRecue === 1, r.body?.data);
    r = await api('POST', `/commandes-fournisseurs/${cmd._id}/receptionner`, o({ body: {} }));
    check('Réception du reste', r.status === 201, r.body);
    r = await api('GET', `/reparations/${S.rep._id}/pieces-commandees`, o());
    check('Dossier : pièce « arrivée », avec le n° du bon de livraison', r.body?.data?.[0]?.statut === 'arrivee' && /^BRF-/.test(r.body.data[0].arrivee?.numero), r.body?.data);

    // Lot 2 : facture depuis les bons de livraison, facture directe, bon de livraison direct
    r = await api('POST', `/commandes-fournisseurs/${cmd._id}/facturer`, o());
    check('Facture d\'achat créée depuis les bons de livraison : destination « pièces atelier »', r.status === 201 && r.body?.depense?.destination === 'reparation', r.body);
    r = await api('POST', '/depenses', o({ body: { type: 'ACHAT', fournisseurRef: S.four._id, fournisseur: 'Grossiste Pièces', destination: 'vente', lignes: [{ stock: S.chargeur._id, quantite: 10, prixUnitaire: 7, tauxTVA: 19 }] } }));
    const fac = r.body?.data;
    check('Facture d\'achat : destination « produits de vente »', r.status === 201 && fac?.destination === 'vente', r.body);
    r = await api('PUT', `/depenses/${fac?._id}`, o({ body: { destination: 'mixte' } }));
    check('Facture d\'achat (brouillon) : destination modifiable', r.status === 200 && r.body?.data?.destination === 'mixte', r.body);
    r = await api('PUT', `/depenses/${fac?._id}`, o({ body: { destination: 'nimporte' } }));
    check('Facture d\'achat : destination invalide refusée', r.status === 400, r.body);
    r = await api('POST', '/achats/receptions', o({ body: { fournisseurRef: S.four._id, destination: 'vente', lignes: [{ stock: S.chargeur._id, quantite: 3, prixUnitaire: 7, tauxTVA: 19 }] } }));
    check('Bon de livraison direct : destination enregistrée', r.status === 201 && r.body?.data?.destination === 'vente', r.body);
    r = await api('GET', '/depenses?type=ACHAT&limit=50', o());
    const liste = r.body?.data || [];
    check('Liste des factures : destination et lignes renvoyées (totaux par usage)', liste.some((d) => d.destination === 'reparation') && liste.every((d) => Array.isArray(d.lignes)), liste.map((d) => d.destination));

    // Lot 3 : appareils d'occasion achetés, par période
    const iso = (d) => d.toISOString().slice(0, 10);
    r = await api('GET', '/stock/occasion?tous=1', o());
    check('Appareils d\'occasion : tous les achats', r.status === 200 && r.body?.data?.length === 2, r.body);
    r = await api('GET', `/stock/occasion?tous=1&du=${iso(ilYa(10))}&au=${iso(new Date())}`, o());
    check('Appareils d\'occasion : période des 10 derniers jours → 1 appareil (Sami, 600 DT)', r.body?.data?.length === 1 && r.body.data[0].prixAchat === 600 && r.body.data[0].vendeur?.nom === 'Sami', r.body?.data);
    r = await api('GET', '/stock/occasion?tous=1&du=pas-une-date', o());
    check('Appareils d\'occasion : date invalide ignorée', r.status === 200 && r.body?.data?.length === 2, r.body);
  } catch (e) {
    check('Exception', false, e.stack);
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((x) => !x.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length) console.log(logs.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}
main();
