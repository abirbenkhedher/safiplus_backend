/* Test — organisation de la page Stock (2026-12-28) : cartes par onglet + valeur du stock,
 * changement d'usage groupé, quantité « en commande » chez le fournisseur. Base ISOLÉE.
 * npm test -- stockorganisation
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
const PORT = 5995;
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
  const [Organisation, Boutique, User, Famille, Categorie, TypeArticle, Stock, Fournisseur] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'TypeArticle', 'Stock', 'Fournisseur'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Stock' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Centre', code: 'CEN' });
    const owner = await User.create({ username: 'owner_s', password: 'secret123', firstName: 'Patron', lastName: 'S', role: 'ADMIN', isOwner: true, organisation: org._id });
    await User.create({ username: 'magasin_s', password: 'secret123', firstName: 'Mag', lastName: 'S', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['stock'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const typ = await TypeArticle.create({ organisation: org._id, nom: 'LCD' });
    const art = (designation, usage, extra = {}) => Stock.create({ organisation: org._id, boutique: A._id, categorie: cat._id, typeArticle: typ._id, designation, usage, createdBy: owner._id, ...extra });
    const lcd = await art('Écran iPhone 11', 'reparation', { quantite: 4, cmp: 30, seuilAlerte: 2 });
    const batt = await art('Batterie iPhone 11', 'reparation', { quantite: 0, cmp: 20, seuilAlerte: 2 });
    const chargeur = await art('Chargeur 20W', 'vente', { quantite: 10, cmp: 7.5, seuilAlerte: 3 });
    const cable = await art('Câble USB-C', 'mixte', { quantite: 2, cmp: 3, seuilAlerte: 5 });
    const occ = await art('iPhone 11 occasion', 'occasion', { quantite: 1, occasion: { prixAchat: 600, dateAchat: new Date(), etat: 'Bon' } });
    const four = await Fournisseur.create({ organisation: org._id, nom: 'Grossiste' });
    return { A, lcd, batt, chargeur, cable, occ, four };
  });
}

async function main() {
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
    const login = async (u) => { const b = (await api('POST', '/auth/login', { body: { username: u, password: 'secret123' } })).body; return b.accessToken || b.token || b.data?.accessToken; };
    const T = await login('owner_s');
    const TM = await login('magasin_s');
    const o = (extra = {}) => ({ token: T, boutique: S.A._id, ...extra });

    // Lot 3 : cartes de l'onglet affiché + valeur du stock
    let r = await api('GET', '/stock/stats', o());
    check('Stats tous articles : 5 lignes, valeur = 4×30 + 10×7,5 + 2×3 + 600 = 801', r.status === 200 && r.body?.data?.total === 5 && r.body.data.valeurStock === 801, r.body);
    r = await api('GET', '/stock/stats?usage=reparation', o());
    check('Onglet pièces : écran + batterie + câble (mixte), 1 rupture, valeur 126', r.body?.data?.total === 3 && r.body.data.rupture === 1 && r.body.data.valeurStock === 126, r.body);
    r = await api('GET', '/stock/stats?usage=vente', o());
    check('Onglet vente : chargeur + câble, 1 en alerte, valeur 81', r.body?.data?.total === 2 && r.body.data.enAlerte === 1 && r.body.data.valeurStock === 81, r.body);
    r = await api('GET', '/stock/stats?usage=occasion', o());
    check('Onglet occasion : valeur au prix d\'achat (600)', r.body?.data?.total === 1 && r.body.data.valeurStock === 600, r.body);
    r = await api('GET', '/stock/stats?usage=nimporte', o());
    check('Usage inconnu → tous les articles', r.body?.data?.total === 5, r.body);
    r = await api('GET', '/stock/stats', { token: TM, boutique: S.A._id });
    check('Sans droit sur les coûts : valeur du stock absente, compteurs présents', r.status === 200 && r.body?.data?.total === 5 && !('valeurStock' in r.body.data), r.body);

    // Lot 2 : usage groupé
    r = await api('POST', '/stock/usage-masse', o({ body: { ids: [S.lcd._id, S.batt._id, S.occ._id], usage: 'mixte' } }));
    check('Usage groupé : 2 articles passés en « les deux », l\'occasion ignorée', r.status === 200 && r.body?.data?.modifies === 2 && r.body.data.occasion === 1, r.body);
    r = await api('POST', '/stock/usage-masse', o({ body: { ids: [S.lcd._id], usage: 'mixte' } }));
    check('Usage déjà en place : rien à changer', r.status === 200 && r.body?.data?.modifies === 0 && r.body.data.deja === 1, r.body);
    r = await api('POST', '/stock/usage-masse', o({ body: { ids: [S.lcd._id], usage: 'occasion' } }));
    check('Usage invalide (occasion) refusé', r.status === 400, r.body);
    r = await api('POST', '/stock/usage-masse', o({ body: { ids: [], usage: 'vente' } }));
    check('Aucun article : refusé', r.status === 400, r.body);
    const Stock = req('src/models/Stock');
    const History = req('src/models/History');
    const [lcd, occ, hist] = await runAsSystem(async () => await Promise.all([
      Stock.findById(S.lcd._id).lean(), Stock.findById(S.occ._id).lean(),
      History.find({ entityId: S.lcd._id }).lean(),
    ]));
    check('Base : écran en « mixte », appareil d\'occasion inchangé', lcd.usage === 'mixte' && occ.usage === 'occasion', { lcd: lcd.usage, occ: occ.usage });
    check('Historique de l\'article : ancien et nouvel usage notés', hist.some((h) => JSON.stringify(h.changes || {}).includes('reparation') && JSON.stringify(h.changes || {}).includes('mixte')), hist);
    r = await api('GET', '/stock/stats?usage=vente', o());
    check('Onglet vente après changement : écran et batterie y figurent (4 lignes)', r.body?.data?.total === 4, r.body);

    // Lot 4 : en commande
    r = await api('POST', '/commandes-fournisseurs', o({ body: { destination: 'reparation', lignes: [{ stock: S.batt._id, quantite: 4 }, { stock: S.chargeur._id, quantite: 6 }] } }));
    const cmd = r.body?.data;
    check('Bon de commande en brouillon sans fournisseur (bouton « Commander »)', r.status === 201 && cmd?.statut === 'brouillon' && cmd.lignes.length === 2, r.body);
    const enCmd = async () => {
      const x = await api('GET', '/stock?limit=100', o());
      const m = new Map((x.body?.data || []).map((s) => [String(s._id), s.enCommande]));
      return { batt: m.get(String(S.batt._id)), chargeur: m.get(String(S.chargeur._id)), lcd: m.get(String(S.lcd._id)) };
    };
    let e = await enCmd();
    check('Brouillon : rien « en commande »', !e.batt && !e.chargeur, e);
    r = await api('PUT', `/commandes-fournisseurs/${cmd._id}`, o({ body: { fournisseurRef: S.four._id, fournisseur: 'Grossiste' } }));
    check('Fournisseur choisi sur le brouillon', r.status === 200, r.body);
    r = await api('POST', `/commandes-fournisseurs/${cmd._id}/valider`, o());
    check('Bon de commande validé', r.status === 200, r.body);
    e = await enCmd();
    check('Validé : batterie 4 et chargeur 6 en commande, avec le n° du bon', e.batt?.quantite === 4 && e.chargeur?.quantite === 6 && /^BCF-/.test(e.batt.numeros?.[0] || "") && !e.lcd, e);
    r = await api('POST', `/commandes-fournisseurs/${cmd._id}/receptionner`, o({ body: { lignes: [{ ligne: cmd.lignes[0]._id, quantite: 3 }] } }));
    check('Réception partielle (3 batteries)', r.status === 201, r.body);
    e = await enCmd();
    check('Après réception partielle : reste 1 batterie, chargeur toujours 6', e.batt?.quantite === 1 && e.chargeur?.quantite === 6, e);
    r = await api('POST', `/commandes-fournisseurs/${cmd._id}/receptionner`, o({ body: {} }));
    e = await enCmd();
    check('Tout reçu : plus rien en commande', !e.batt && !e.chargeur, e);
  } catch (err) {
    check('Exception', false, err.stack);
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
