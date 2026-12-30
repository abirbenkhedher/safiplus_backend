/* Test E2E — accord du client depuis son lien de suivi. Base ISOLÉE (jamais la base configurée).
 * npm test -- accord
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
const PORT = 5994;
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
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Status, Client] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Status', 'Client'].map((n) => req(`src/models/${n}`));
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org AC' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier A', code: 'TAC' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', organisation: org._id, ...u });
    const owner = await mk({ username: 'owner_ac', role: 'ADMIN', isOwner: true });
    await mk({ username: 'rep_ac', role: 'REPARATEUR', boutiques: [A._id], permissions: ['reparations'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const tel = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const apple = await Marque.create({ organisation: org._id, nom: 'Apple', objet: tel._id });
    const st = {};
    for (const [k, label] of [['cours', 'En cours'], ['non', 'Non réparé'], ['sortie', 'Sortie réparé']]) st[k] = await Status.create({ organisation: org._id, label });
    const client = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Test', phone: '22333444' });
    return { A, owner, st, base: { client: client._id, categorie: cat._id, objet: tel._id, marque: apple._id, panneType: ['Écran cassé'], status: st.cours._id, prix: 100, acompte: 100 } };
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
    const T = await login('owner_ac');
    const TR = await login('rep_ac');
    const imprevus = (...l) => ({ constat: '', imprevus: l.map(([description, prixSupplementaire, accepte = null]) => ({ description, prixSupplementaire, accepte })) });
    const creer = async (diag, extra = {}) => (await api('POST', '/reparations', { token: T, boutique: S.A._id, body: { ...S.base, diagnosticImprevus: diag, ...extra } })).body.data;
    const lire = async (id, token = T) => (await api('GET', '/reparations/' + id, { token, boutique: S.A._id })).body.data;
    const modifier = (id, body, token = TR) => api('PUT', '/reparations/' + id, { token, boutique: S.A._id, body });
    const suivi = async (rep) => (await api('GET', '/reparations/public/suivi/' + rep.suiviToken)).body.data;
    const repondre = (rep, id, accepte, prix) => api('POST', `/reparations/public/suivi/${rep.suiviToken}/imprevus/${id}`, { body: { accepte, prix } });

    let rep = await creer({ ...imprevus(['Batterie', 40], ['Nappe', 25.5], ['Sans prix', 0], ['Vu avec employé', 10, true]) });
    let p = await suivi(rep);
    check('Suivi : seuls les imprévus en attente avec un prix sont demandés', p.demandes?.length === 2 && p.demandes[0].prix === 40, p.demandes);
    const [bat, nap] = p.demandes;
    const vieux = await lire(rep._id); // formulaire resté ouvert chez l'employé
    const parNumero = (await api('GET', '/reparations/public/' + rep.numero)).body.data;
    check('Ancien QR par numéro : ni demande ni réponse', parNumero.demandes === undefined && parNumero.reponses === undefined, parNumero);
    let r = await api('POST', `/reparations/public/suivi/${rep.numero}/imprevus/${bat.id}`, { body: { accepte: true, prix: 40 } });
    check('Répondre avec le numéro au lieu du code secret : refusé', r.status === 404, r);
    r = await repondre(rep, bat.id, true, 30);
    check('Prix vu différent du prix actuel : refusé (409)', r.status === 409, r);
    r = await repondre(rep, bat.id, 'oui', 40);
    check('Réponse qui n\'est ni oui ni non : refusée (400)', r.status === 400, r);

    const deux = await Promise.all([repondre(rep, bat.id, true, 40), repondre(rep, bat.id, true, 40)]);
    check('Double appui : une seule réponse enregistrée', deux.map((x) => x.status).sort().join() === '200,409', deux.map((x) => x.body));
    p = await suivi(rep);
    check('Accepté : total 150, reste 50, réponse datée', p.prixTotal === 150 && p.reste === 50 && p.reponses.length === 1 && p.reponses[0].accepte === true && !!p.reponses[0].date, p);
    check('Suivi public : ni adresse internet ni appareil', !/"ip"|appareil/.test(JSON.stringify(p.reponses)), p.reponses);
    r = await repondre(rep, nap.id, false, 25.5);
    check('Refusé : total inchangé', r.status === 200 && r.body.data.prixTotal === 150 && r.body.data.demandes.length === 0, r.body);
    r = await repondre(rep, bat.id, false, 40);
    check('Changer d\'avis par le lien : refusé', r.status === 409, r);

    let d = await lire(rep._id);
    check('Fiche : décisions marquées « par le client », paiement partiel', d.diagnosticImprevus.imprevus.slice(0, 2).every((i) => i.parClient && i.dateDecision) && d.paymentType === 'partial', d.diagnosticImprevus);
    check('Historique : réponses du client sans employé', d.modifications.filter((m) => m.source === 'client' && !m.modifiedBy).length === 2, d.modifications);
    check('Adresse internet : visible par l\'admin, pas par l\'employé', !!d.reponsesClient[0].ip && (await lire(rep._id, TR)).reponsesClient[0].ip === undefined, d.reponsesClient);

    // ---------- L'employé ne peut pas effacer la réponse ----------
    r = await modifier(rep._id, { diagnosticImprevus: vieux.diagnosticImprevus, note: 'ancien formulaire', reponsesClient: [] });
    d = await lire(rep._id);
    check('Formulaire ouvert avant la réponse : la réponse reste', r.status === 200 && d.note === 'ancien formulaire' && d.diagnosticImprevus.imprevus[0].accepte === true && d.diagnosticImprevus.imprevus[1].accepte === false && d.reponsesClient.length === 2, d.diagnosticImprevus);
    let diag = d.diagnosticImprevus;
    diag.imprevus[1].accepte = true;
    await modifier(rep._id, { diagnosticImprevus: diag });
    d = await lire(rep._id);
    check('Employé qui met « Accepté » à la place du refus : ignoré', d.diagnosticImprevus.imprevus[1].accepte === false, d.diagnosticImprevus);
    diag = d.diagnosticImprevus;
    diag.imprevus[0].prixSupplementaire = 60;
    await modifier(rep._id, { diagnosticImprevus: diag });
    p = await suivi(rep);
    check('Prix changé après accord : nouvelle demande à 60, ancienne preuve gardée à 40', p.demandes.length === 1 && p.demandes[0].prix === 60 && p.demandes[0].id === bat.id && p.reponses[0].prix === 40, p);

    // ---------- Cas fermés ----------
    rep = await creer({ ...imprevus(['Vitre', 20]), imprevus: [{ description: 'Vitre', prixSupplementaire: 20, accepte: true, parClient: true }] });
    d = await lire(rep._id);
    check('Création : « répondu par le client » ne s\'invente pas', d.diagnosticImprevus.imprevus[0].parClient === false, d.diagnosticImprevus);
    for (const [nom, statut] of [['Non réparé', S.st.non], ['Sortie', S.st.sortie]]) {
      rep = await creer(imprevus(['Vitre', 20]), { status: statut._id, reparateur: S.owner._id });
      p = await suivi(rep);
      r = await repondre(rep, rep.diagnosticImprevus.imprevus[0]._id, true, 20);
      check(nom + ' : plus de demande, réponse refusée', p.demandes.length === 0 && r.status === 409, { p, r });
    }
  } catch (e) {
    check('Exception', false, e.stack);
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((r) => !r.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length) console.log(logs.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}
main();
