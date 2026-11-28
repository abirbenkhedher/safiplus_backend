/* Test E2E inscription en libre-service — base ISOLÉE (jamais la base configurée). */
const path = require('path');
const { spawn } = require('child_process');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runAsSystem } = req('src/config/tenantContext');

// ⚠️ Ce script SUPPRIME la base indiquée : uniquement une base de test dédiée.
const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const PORT = 5997;
const BASE = `http://127.0.0.1:${PORT}/api`;

const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)?.slice(0, 600)}`);
};
const api = async (method, url, { token, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, body: ct.includes('json') ? await r.json() : null };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function initReplicaSet() {
  const c = await mongoose.createConnection(`mongodb://${RS_HOST}/admin?directConnection=true`).asPromise();
  try { await c.db.admin().command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { if (!/already initialized/.test(e.message)) throw e; }
  for (let i = 0; i < 60; i++) {
    const h = await c.db.admin().command({ hello: 1 });
    if (h.isWritablePrimary) break;
    await wait(500);
  }
  await c.close();
}

const FORM = {
  boutique: 'GSM Express', prenom: 'Ali', nom: 'Ben Ali', telephone: '22 123 456',
  email: 'ali@example.com', username: 'gsm.express', password: 'motdepasse1', ville: 'Sfax', cgu: true,
};

async function main() {
  await initReplicaSet();
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const [Organisation, User, Modele, Panne] =
    ['Organisation', 'User', 'Modele', 'Panne'].map((n) => req(`src/models/${n}`));
  // Société existante (créée par le super admin) : ne doit jamais voir les autres
  await runAsSystem(async () => {
    const o = await Organisation.create({ nom: 'GSM Express' });
    await req('src/models/Boutique').create({ organisation: o._id, nom: 'GSM Express', code: 'GSMTEST' });
    await User.create({ username: 'deja.pris', password: 'secret123', firstName: 'X', lastName: 'Y', role: 'ADMIN', isOwner: true, organisation: o._id, email: 'deja@example.com' });
    // Proposition « prénom.ville » déjà prise : ne doit jamais être proposée
    await User.create({ username: 'ali.sfax', password: 'secret123', firstName: 'X', lastName: 'Y', role: 'REPARATEUR', organisation: o._id });
    await User.create({ username: 'superadmin', password: 'super12345', firstName: 'Super', lastName: 'Admin', role: 'SUPER_ADMIN' });
  });

  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK,
    env: { ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test', INSCRIPTION_LIMITE_HEURE: '100', TEXTBEE_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  server.stderr.on('data', (d) => { serverErr += d; });
  server.stdout.on('data', (d) => { serverErr += d; });
  global.__serverErr = () => serverErr;
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/auth/inscription/config'); break; } catch { await wait(500); } }

    // ---------- Configuration publique ----------
    let r = await api('GET', '/auth/inscription/config');
    check('Config publique : inscriptions ouvertes, essai de 14 jours, validation manuelle', r.body?.data?.inscriptionOuverte === true && r.body.data.joursEssai === 14 && r.body.data.validationManuelle === true, r.body);

    // ---------- Validation ----------
    r = await api('POST', '/auth/inscription', { body: { ...FORM, cgu: false } });
    check('CGU non acceptées : refus', r.status === 400 && r.body.erreurs?.cgu, r.body);
    r = await api('POST', '/auth/inscription', { body: { ...FORM, password: 'court' } });
    check('Mot de passe trop court : refus', r.status === 400 && r.body.erreurs?.password, r.body);
    r = await api('POST', '/auth/inscription', { body: { ...FORM, username: 'avec espace' } });
    check('Identifiant avec espace : refus', r.status === 400 && r.body.erreurs?.username, r.body);
    r = await api('POST', '/auth/inscription', { body: { ...FORM, telephone: '12' } });
    check('Téléphone invalide : refus', r.status === 400 && r.body.erreurs?.telephone, r.body);
    r = await api('POST', '/auth/inscription', { body: { ...FORM, username: 'DEJA.PRIS' } });
    check('Identifiant déjà pris (casse ignorée) : refus', r.status === 400 && r.body.erreurs?.username, r.body);
    const sug = r.body.suggestions || [];
    check('Identifiant pris : 3 propositions, valides, sans « ali.sfax » (déjà pris)',
      sug.length === 3 && sug.every((x) => /^[a-zA-Z0-9._-]{3,30}$/.test(x)) && !sug.includes('ali.sfax') && sug.includes('ali.benali'), sug);
    r = await api('GET', '/auth/inscription/identifiant?u=DEJA.pris&prenom=Ali&nom=Ben%20Ali&ville=Sfax');
    check('Vérification en direct : identifiant pris + propositions', r.body?.data?.disponible === false && r.body.data.suggestions.length === 3, r.body);
    const libres = [];
    for (const x of r.body?.data?.suggestions || []) libres.push((await api('GET', '/auth/inscription/identifiant?u=' + encodeURIComponent(x))).body?.data?.disponible);
    check('Vérification en direct : chaque proposition est bien libre', libres.length === 3 && libres.every(Boolean), libres);
    r = await api('GET', '/auth/inscription/identifiant?u=' + encodeURIComponent('avec espace'));
    check('Vérification en direct : format invalide signalé', r.body?.data?.valide === false, r.body);
    r = await api('POST', '/auth/inscription', { body: { ...FORM, email: 'DEJA@example.com' } });
    check('Email déjà utilisé : refus', r.status === 400 && r.body.erreurs?.email, r.body);
    r = await api('POST', '/auth/inscription', { body: { ...FORM, siteWeb: 'http://spam' } });
    check('Champ piège rempli (robot) : refus', r.status === 400, r.body);
    const nbOrgs = await runAsSystem(() => Organisation.countDocuments().exec());
    check('Aucune organisation créée par les refus', nbOrgs === 1, nbOrgs);

    // ---------- Inscription : demande en attente de validation ----------
    r = await api('POST', '/auth/inscription', { body: FORM });
    check('Inscription : 201, demande en attente, AUCUNE session ouverte', r.status === 201 && r.body?.data?.enAttente === true && !r.body.data.accessToken, r.body);
    const LOGIN = { username: 'gsm.express', password: 'motdepasse1' };
    r = await api('POST', '/auth/login', { body: LOGIN });
    check('Connexion refusée tant que non validée (COMPTE_EN_ATTENTE)', r.status === 403 && r.body?.code === 'COMPTE_EN_ATTENTE', r.body);
    r = await api('POST', '/auth/login', { body: { ...LOGIN, password: 'mauvais123' } });
    check('Mauvais mot de passe : 401 (état du compte non révélé)', r.status === 401 && !r.body?.code, r.body);
    let org = await runAsSystem(() => Organisation.findOne({ nom: 'GSM Express (2)' }).lean().exec());
    const nbModelesAvant = await runAsSystem(() => Modele.countDocuments({ organisation: org?._id }).exec());
    check('En attente : kit non installé, essai non démarré',
      org?.validation?.statut === 'en_attente' && !org.abonnement.dateFin && nbModelesAvant === 0, { v: org?.validation, ab: org?.abonnement, nbModelesAvant });

    // Super admin
    r = await api('POST', '/auth/login', { body: { username: 'superadmin', password: 'super12345' } });
    const SA = r.body?.data?.accessToken;
    r = await api('GET', '/organisations/demandes/compte', { token: SA });
    check('Super admin : compteur « 1 demande en attente »', r.body?.data?.enAttente === 1, r.body);
    const tokenAdminSociete = (await api('POST', '/auth/login', { body: { username: 'deja.pris', password: 'secret123' } })).body?.data?.accessToken;
    r = await api('POST', `/organisations/${org?._id}/valider`, { token: tokenAdminSociete });
    check('Un admin de société ne peut pas valider une demande', r.status === 403, r.status);

    // Deuxième demande : refusée
    await api('POST', '/auth/inscription', { body: { ...FORM, boutique: 'Spam Shop', username: 'spam.shop', email: 'spam@example.com' } });
    const orgSpam = await runAsSystem(() => Organisation.findOne({ nom: 'Spam Shop' }).lean().exec());
    r = await api('POST', `/organisations/${orgSpam?._id}/refuser`, { token: SA, body: { motif: 'Faux numéro' } });
    check('Super admin : refus avec motif', r.status === 200 && r.body?.data?.validation?.statut === 'refusee' && r.body.data.validation.motif === 'Faux numéro', r.body);
    r = await api('POST', '/auth/login', { body: { username: 'spam.shop', password: 'motdepasse1' } });
    check('Demande refusée : connexion refusée (COMPTE_REFUSE)', r.status === 403 && r.body?.code === 'COMPTE_REFUSE', r.body);

    // Purge des demandes expirées (30 jours)
    const { purgerDemandesExpirees } = req('src/services/validationInscriptionService');
    const nbAujourdhui = await purgerDemandesExpirees(new Date());
    const nbDans31j = await purgerDemandesExpirees(new Date(Date.now() + 31 * 24 * 3600 * 1000));
    const [spamReste, usersSpam, gsmReste] = await runAsSystem(async () => [
      await Organisation.exists({ _id: orgSpam._id }), await User.countDocuments({ organisation: orgSpam._id }).exec(),
      await Organisation.exists({ _id: org._id }),
    ]);
    check('Purge : rien avant 30 jours, puis demandes refusées / en attente supprimées',
      nbAujourdhui === 0 && nbDans31j === 2 && !spamReste && usersSpam === 0 && !gsmReste, { nbAujourdhui, nbDans31j, spamReste, usersSpam, gsmReste });

    // Demande purgée : l'identifiant est libre, on la refait puis on la valide
    r = await api('POST', '/auth/inscription', { body: FORM });
    check('Après purge : identifiant libéré, nouvelle demande acceptée', r.status === 201, r.body);
    org = await runAsSystem(() => Organisation.findOne({ 'validation.statut': 'en_attente' }).lean().exec());
    r = await api('POST', `/organisations/${org?._id}/valider`, { token: SA });
    check('Super admin : validation (SMS client tenté)', r.status === 200 && r.body?.data?.validation?.statut === 'validee' && 'smsEnvoye' in r.body.data, r.body);
    check('Validation : message d\'activation prêt à envoyer (texte + téléphone, pour WhatsApp au backoffice)',
      /activé/.test(r.body?.data?.messageClient?.texte || '') && /14 jours/.test(r.body.data.messageClient.texte) && !!r.body.data.messageClient.telephone, r.body?.data?.messageClient);
    r = await api('POST', `/organisations/${org?._id}/valider`, { token: SA });
    check('Double validation : refusée proprement', r.status === 400, r.body);
    r = await api('GET', '/organisations/demandes/compte', { token: SA });
    check('Compteur revenu à 0', r.body?.data?.enAttente === 0, r.body);

    // ---------- Après validation : connexion et essai ----------
    r = await api('POST', '/auth/login', { body: LOGIN });
    const ins = r.body?.data;
    check('Après validation : connexion acceptée (jetons)', r.status === 200 && ins?.accessToken && ins?.refreshToken, r.body);
    const ab = ins?.user?.organisation?.abonnement;
    check('Offre « essai », 14 jours restants à partir de la validation', ab?.offre === 'essai' && ab.joursRestants === 14 && ab.statut === 'actif', ab);
    check('Propriétaire ADMIN avec sa boutique', ins?.user?.role === 'ADMIN' && ins.user.isOwner && ins.user.boutiquesAccessibles?.length === 1, ins?.user);
    check('Mot de passe et sessions jamais renvoyés', ins?.user && !('password' in ins.user) && !('sessions' in ins.user), Object.keys(ins?.user || {}));
    org = await runAsSystem(() => Organisation.findById(ins.user.organisation._id).lean().exec());
    check('Nom de société libre : « GSM Express (2) » (le nom existait déjà)', org.nom === 'GSM Express (2)', org.nom);
    check('Origine inscription, CGU horodatées, SMS désactivés, 1 boutique, 3 utilisateurs max',
      org.origine === 'inscription' && org.inscription?.cguAccepteesLe && org.sms?.actif === false && org.maxBoutiques === 1 && org.maxUtilisateurs === 3, org);
    check('Historique : demande puis validation (validée par le super admin)', org.abonnement.historique.length === 2 && org.validation.par, org.abonnement);

    const T = ins.accessToken;
    r = await api('GET', '/statuses', { token: T });
    const statuts = r.body?.data || [];
    check('Kit : 10 statuts dont « EN COURS » par défaut et « SORTIE REPARE »',
      statuts.length === 10 && statuts.find((s) => s.parDefault)?.label === 'EN COURS' && statuts.some((s) => s.label === 'SORTIE REPARE'), statuts.map((s) => s.label));
    const [nbModeles, nbPannes] = await runAsSystem(async () => [
      await Modele.countDocuments({ organisation: org._id }).exec(), await Panne.countDocuments({ organisation: org._id }).exec(),
    ]);
    check('Kit : catalogue d\'appareils et pannes courantes installés', nbModeles > 500 && nbPannes > 100, { nbModeles, nbPannes });

    // Première réparation saisie avec le kit
    const ref = await runAsSystem(async () => {
      const Objet = req('src/models/Objet'); const Marque = req('src/models/Marque'); const Categorie = req('src/models/Categorie');
      const ob = await Objet.findOne({ organisation: org._id, nom: 'SMARTPHONE' }).lean().exec();
      return {
        objet: ob._id,
        marque: (await Marque.findOne({ organisation: org._id, objet: ob._id, nom: 'Samsung' }).lean().exec())._id,
        categorie: (await Categorie.findOne({ organisation: org._id, nom: 'GSM-LCD' }).lean().exec())._id,
      };
    });
    r = await api('POST', '/clients', { token: T, body: { nom: 'Premier client', phone: '55111222' } });
    const cli = r.body?.data;
    check('Premier client créé', r.status === 201 && cli?._id, r.body);
    r = await api('POST', '/reparations', { token: T, body: { client: cli?._id, ...ref, status: statuts.find((x) => x.parDefault)?._id, panneType: ['Écran cassé (vitre)'], prix: 120 } });
    check('Première réparation créée (statut par défaut du kit)', (r.status === 201 || r.status === 200) && r.body?.data?.numero, r.body);

    // ---------- SMS désactivés pour l'essai ----------
    const sms = req('src/services/smsService');
    process.env.TEXTBEE_API_KEY = 'cle-de-test';
    const repFictive = { numero: 'X1', organisation: org._id, client: { phone: '55111222', nom: 'A' }, status: null };
    const out = await runAsSystem(() => sms.sendStatusSMS(repFictive, 'REPARE', null));
    check('SMS : jamais envoyé pour une société en essai', out.skip === true && /non activés/.test(out.erreur), out);
    delete process.env.TEXTBEE_API_KEY;

    // ---------- Pas de démo publique ----------
    r = await api('POST', '/auth/demo');
    check('Aucune démo publique : la route /auth/demo est absente', r.status === 404, r.status);
    r = await api('GET', '/clients?limit=100', { token: T });
    check('La société en essai voit uniquement son client', (r.body?.data || []).length === 1, (r.body?.data || []).length);
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((x) => !x.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length && serverErr) console.log(serverErr.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}

main().catch((e) => { console.error(e); if (global.__serverErr) console.log(global.__serverErr().slice(-4000)); process.exit(1); });
