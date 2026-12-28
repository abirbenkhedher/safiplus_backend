/* Test E2E — relance des clients perdus. Base ISOLÉE (jamais la base configurée).
 * npm test -- relances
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
const PORT = 5987;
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
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Modele, Status, Client, Reparation, DocumentVente, SmsAppareil, RelanceClient] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Modele', 'Status', 'Client', 'Reparation', 'DocumentVente', 'SmsAppareil', 'RelanceClient'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org R', sms: { actif: true, passerelle: 'telephone' } });
    const A = await Boutique.create({ organisation: org._id, nom: 'Phone Center', code: 'TRA' });
    await SmsAppareil.create({ organisation: org._id, boutique: A._id, jetonEmpreinte: `test-${Date.now()}` });
    const mk = (u) => User.create({ password: 'secret123', lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_r', firstName: 'Patron', role: 'ADMIN', isOwner: true, organisation: org._id });
    await mk({ username: 'emp_r', firstName: 'Emp', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['clients', 'ventes'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'Apple', objet: obj._id });
    const mod = await Modele.create({ organisation: org._id, nom: 'iPhone 11', marque: mar._id });
    const enCours = await Status.create({ organisation: org._id, label: 'En cours' });
    const sortie = await Status.create({ organisation: org._id, label: 'Sortie réparé' });
    let tel = 20000100;
    const client = (nom, extra = {}) => Client.create({ organisation: org._id, boutique: A._id, nom, phone: String(tel++), ...extra });

    let n = 0;
    const ticket = async (cli, jours, designation = 'Service', prix = 100) => {
      n += 1;
      const d = new DocumentVente({
        organisation: org._id, boutique: A._id, type: 'TICKET', numero: `TK-R-${n}`, statut: 'brouillon', date: ilYa(jours), client: cli._id, createdBy: owner._id, prixSaisis: 'TTC',
        lignes: [{ type: 'libre', designation, quantite: 1, prixUnitaire: prix, tauxTVA: 0 }],
      });
      d.calculer(); d.statut = 'valide'; await d.save();
    };
    const reparation = (cli, x) => Reparation.create({
      organisation: org._id, boutique: A._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id, modele: mod._id,
      createdBy: owner._id, prix: 60, panneType: ['Écran cassé'], status: sortie._id, ...x,
    });

    const ahmed = await client('Ahmed');
    for (const j of [400, 340, 280, 220]) await ticket(ahmed, j);        // tous les 60 jours, absent depuis 220 → perdu
    const mounir = await client('Mounir');
    for (const j of [120, 90, 60, 30]) await ticket(mounir, j);          // régulier : rien
    const leila = await client('Leila');
    for (const j of [300, 200]) await ticket(leila, j);                  // 2 visites seulement : rien
    const rafik = await client('Rafik');
    for (const j of [400, 340]) await ticket(rafik, j);
    await reparation(rafik, { status: enCours._id, dateReception: ilYa(280), dateFinReelle: null }); // appareil encore à l'atelier : rien
    const sana = await client('Sana');
    await reparation(sana, { panneType: ['Batterie'], dateReception: ilYa(405), dateFinReelle: ilYa(402), dateLivraison: ilYa(400) }); // batterie ≈ 13 mois
    const hedi = await client('Hedi');
    await reparation(hedi, { dateReception: ilYa(33), dateFinReelle: ilYa(31), dateLivraison: ilYa(30) }); // écran il y a 30 jours
    const nour = await client('Nour');
    await reparation(nour, { dateReception: ilYa(43), dateFinReelle: ilYa(41), dateLivraison: ilYa(40) });
    await ticket(nour, 20, 'Verre trempé iPhone 11', 15);                // protection déjà achetée : rien
    const comptoir = await client('Client comptoir', { comptoir: true });
    for (const j of [400, 300, 200]) await ticket(comptoir, j);          // client technique : rien
    const sansTel = await client('Sans Tel', { phone: '00000000' });
    for (const j of [400, 340, 280]) await ticket(sansTel, j);           // perdu mais pas joignable
    // Relance faite il y a 35 jours pour Mounir, revenu il y a 30 jours → compté « revenu »
    await RelanceClient.create({ organisation: org._id, client: mounir._id, motif: 'perdu', canal: 'whatsapp', par: owner._id, date: ilYa(35) });
    return { A, ahmed, sana, hedi };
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
    const login = async (u) => {
      const b = (await api('POST', '/auth/login', { body: { username: u, password: 'secret123' } })).body;
      return b.accessToken || b.token || b.data?.accessToken;
    };
    const T = await login('owner_r');
    const TE = await login('emp_r');
    const o = (extra = {}) => ({ token: T, boutique: S.A._id, ...extra });

    let r = await api('GET', '/relances', o());
    let d = r.body?.data;
    const noms = (d?.lignes || []).map((l) => `${l.motif}:${l.client.nom}`);
    const ligne = (motif, nom) => d?.lignes?.find((l) => l.motif === motif && l.client.nom === nom);
    check('Liste : 200, SMS actifs', r.status === 200 && d?.smsActif === true, r.body);
    check('Ahmed perdu : venait tous les 60 jours, absent depuis 220, 400 DT dépensés', /tous les 60 jours/.test(ligne('perdu', 'Ahmed')?.raison) && /220 jours/.test(ligne('perdu', 'Ahmed')?.raison) && ligne('perdu', 'Ahmed')?.depense === 400, ligne('perdu', 'Ahmed'));
    check('Message prêt avec le nom du client et de la boutique', /^Bonjour Ahmed/.test(ligne('perdu', 'Ahmed')?.message) && /Phone Center/.test(ligne('perdu', 'Ahmed')?.message), ligne('perdu', 'Ahmed')?.message);
    check('Sana : contrôle batterie (13 mois, Apple iPhone 11)', /il y a 13 mois/.test(ligne('batterie', 'Sana')?.raison) && /iPhone 11 a été changée chez Phone Center il y a 13 mois/.test(ligne('batterie', 'Sana')?.message), ligne('batterie', 'Sana'));
    check('Hedi : protection d\'écran (30 jours)', /il y a 30 jours/.test(ligne('protection', 'Hedi')?.raison), ligne('protection', 'Hedi'));
    check('Jamais proposés : régulier, 2 visites, appareil à l\'atelier, protection déjà achetée, client comptoir', !noms.some((x) => /Mounir|Leila|Rafik|Nour|comptoir/.test(x)), noms);
    check('Client sans téléphone : compté à part, pas listé', d?.stats?.sansTelephone === 1 && !noms.some((x) => /Sans Tel/.test(x)), d?.stats);
    check('Exactement 3 relances proposées, « perdu » en premier', noms.length === 3 && noms[0] === 'perdu:Ahmed', noms);
    check('Effet : 1 relancé (Mounir) revenu sur 1', d?.stats?.relances90 === 1 && d?.stats?.revenus90 === 1, d?.stats);

    // Relancer
    r = await api('POST', '/relances', o({ body: { client: S.ahmed._id, motif: 'perdu', canal: 'sms', message: 'Bonjour Ahmed, à bientôt !' } }));
    check('SMS de relance mis en file (téléphone de la boutique)', r.status === 200 && r.body?.data?.statut === 'en_attente', r.body);
    const SmsMessage = req('src/models/SmsMessage');
    const sms = await runAsSystem(async () => SmsMessage.findOne({ clientNom: 'Ahmed' }).lean().exec());
    check('SMS enregistré : origine « relance », bon numéro, bon texte', sms?.origine?.type === 'relance' && sms.telephone === '+21620000100' && sms.message === 'Bonjour Ahmed, à bientôt !', sms);
    r = await api('POST', '/relances', o({ body: { client: S.hedi._id, motif: 'protection', canal: 'whatsapp', message: 'x' } }));
    check('Relance WhatsApp enregistrée', r.status === 200 && r.body?.data?.canal === 'whatsapp', r.body);
    r = await api('POST', '/relances', o({ body: { client: S.sana._id, motif: 'batterie', canal: 'ignore' } }));
    check('Client écarté', r.status === 200, r.body);

    r = await api('GET', '/relances', o());
    d = r.body?.data;
    check('Après relance : plus rien à relancer, 3 relancés (écarté non compté)', d?.lignes?.length === 0 && d?.stats?.aRelancer === 0 && d?.stats?.relances90 === 3, { l: d?.lignes?.length, s: d?.stats });
    r = await api('GET', '/relances?relances=1', o());
    d = r.body?.data;
    const a = d?.lignes?.find((l) => l.client.nom === 'Ahmed');
    check('« Afficher les relancés » : Ahmed relancé par SMS, par le patron', a?.relance?.canal === 'sms' && /Patron/.test(a.relance.par) && d.lignes.length === 3, a);

    // Erreurs et droits
    r = await api('POST', '/relances', o({ body: { client: S.ahmed._id, motif: 'perdu', canal: 'sms', message: '  ' } }));
    check('SMS vide refusé', r.status === 400, r.status);
    r = await api('POST', '/relances', o({ body: { client: S.ahmed._id, motif: 'perdu', canal: 'pigeon' } }));
    check('Canal inconnu refusé', r.status === 400, r.status);
    r = await api('GET', '/relances', { token: TE, boutique: S.A._id });
    check('Employé : refusé', r.status === 403, r.status);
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
