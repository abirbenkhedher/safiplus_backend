/* Test — Copies internes de factures (compteur FA séparé, écran seulement). Base ISOLÉE.
 * npm run test:copies
 */
const path = require('path');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runWithTenant } = req('src/config/tenantContext');

const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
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
const erreur = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

(async () => {
  await initReplicaSet();
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  ['TypeArticle', 'Marque', 'Modele', 'Qualite', 'Categorie', 'Boutique', 'Client', 'User'].forEach((m) => req(`src/models/${m}`));
  const CopieInterne = req('src/models/CopieInterne');
  const DocumentVente = req('src/models/DocumentVente');
  const svc = req('src/services/copieInterneService');
  const { AVAILABLE_MODULES } = req('src/models/User');
  await CopieInterne.init();
  const oid = () => new mongoose.Types.ObjectId();
  const org = oid(); const A = oid(); const B = oid(); const admin = oid();
  const db = mongoose.connection.db;
  await db.collection('boutiques').insertMany([{ _id: A, organisation: org, nom: 'Centre', code: 'CV', adresse: 'Sfax' }, { _id: B, organisation: org, nom: 'Lycée', code: 'LY' }]);
  const comptoir = oid(); const ali = oid(); const sami = oid();
  await db.collection('clients').insertMany([
    { _id: comptoir, organisation: org, nom: 'Client comptoir', comptoir: true },
    { _id: ali, organisation: org, nom: 'Ali Ben Salah', matriculeFiscal: '1234567/A' },
    { _id: sami, organisation: org, nom: 'Sami' },
  ]);
  const stk = oid();
  await db.collection('stocks').insertOne({ _id: stk, organisation: org, boutique: A, designation: 'Écran A12', reference: '4996', code: 'EC-A12' });

  const vendeur = { raisonSociale: 'Safi Info', matriculeFiscal: '000/M', adresse: 'Sfax', telephone: '74 000 000', boutique: 'Centre' };
  const ligne = (designation, pu, q, tva, extra = {}) => {
    const ttc = pu * q; const ht = Math.round((ttc / (1 + tva / 100)) * 1000) / 1000;
    return { _id: oid(), type: 'libre', designation, quantite: q, prixUnitaire: pu, remiseType: 'pct', remisePct: 0, remiseMontant: 0, remiseGlobale: 0, tauxTVA: tva, montantHT: ht, montantTVA: Math.round((ttc - ht) * 1000) / 1000, montantTTC: ttc, ...extra };
  };
  const doc = (boutique, type, numero, date, client, lignes, extra = {}) => {
    const ttc = lignes.reduce((s, l) => s + l.montantTTC, 0); const ht = lignes.reduce((s, l) => s + l.montantHT, 0);
    const timbre = type === 'FACTURE' ? 1 : 0;
    return {
      _id: oid(), organisation: org, boutique, type, numero, statut: 'valide', date: new Date(date), client,
      clientSnapshot: { nom: client === ali ? 'Ali Ben Salah' : client === sami ? 'Sami' : 'Client comptoir', matriculeFiscal: client === ali ? '1234567/A' : '' },
      vendeurSnapshot: vendeur, prixSaisis: 'TTC', lignes,
      totalAvantRemise: ttc, remiseGlobaleType: 'pct', remiseGlobaleValeur: 0, remiseGlobaleMontant: 0,
      totalHT: Math.round(ht * 1000) / 1000, totalTVA: Math.round((ttc - ht) * 1000) / 1000, totalTTC: ttc,
      tvaParTaux: [{ taux: lignes[0].tauxTVA, base: Math.round(ht * 1000) / 1000, montant: Math.round((ttc - ht) * 1000) / 1000 }],
      appliquerTimbre: !!timbre, timbreFiscal: timbre, netAPayer: ttc + timbre, montantAvoirs: 0,
      origines: [], tickets: [], reparations: [], facturation: { statut: null, facture: null, le: null },
      modePaiement: 'ESPECES', observation: '', createdBy: admin, isDeleted: false, ...extra,
    };
  };
  const T1 = doc(A, 'TICKET', 'TK-2026-0001', '2026-12-01T10:00:00Z', comptoir, [ligne('Câble USB-C', 10, 2, 19)]);
  const T2 = doc(A, 'TICKET', 'TK-2026-0002', '2026-12-02T10:00:00Z', comptoir, [ligne('Chargeur', 35, 1, 19)]);
  const T3 = doc(A, 'TICKET', 'TK-2026-0003', '2026-12-03T10:00:00Z', comptoir, [ligne('Écouteurs', 50, 1, 19)]);
  const FT1 = doc(A, 'FACTURE_TICKETS', 'FA-2026-0004', '2026-12-04T10:00:00Z', comptoir, [ligne('Câble USB-C', 10, 2, 19)], { tickets: [T1._id] });
  T1.facturation = { statut: 'individuel', facture: FT1._id, le: new Date('2026-12-04') };
  const BL1 = doc(A, 'BL', 'BL-2026-0001', '2026-12-05T10:00:00Z', sami, [ligne('Coque', 15, 4, 19)], { statut: 'transforme' });
  const FA1 = doc(A, 'FACTURE', 'FA-2026-0006', '2026-12-06T10:00:00Z', sami, [ligne('Coque', 15, 4, 19)], { origines: [BL1._id] });
  const FA2 = doc(A, 'FACTURE', 'FA-2026-0005', '2026-12-07T10:00:00Z', ali, [
    ligne('Écran A12', 120, 1, 19, { type: 'article', stock: stk, code: 'EC-A12' }), ligne('Main d\'œuvre', 30, 1, 19),
  ], { modePaiement: 'TRAITE', dateEcheance: new Date('2027-01-07'), observation: 'Livré au client' });
  const FA3 = doc(A, 'FACTURE', 'FA-2026-0007', '2026-12-08T10:00:00Z', ali, [ligne('Annulée', 5, 1, 19)], { statut: 'annule' });
  const FB = doc(B, 'FACTURE', 'FA-2026-0001', '2026-12-08T10:00:00Z', ali, [ligne('Lycée', 20, 1, 19)]);
  const DV = doc(A, 'DEVIS', 'DV-2026-0001', '2026-12-08T10:00:00Z', ali, [ligne('Devis', 20, 1, 19)]);
  await db.collection('documentventes').insertMany([T1, T2, T3, FT1, BL1, FA1, FA2, FA3, FB, DV]);
  const avantDocs = await db.collection('documentventes').countDocuments();
  const avantCompteurs = await db.collection('counters').find({ _id: /^vente:/ }).toArray();
  const avant = await db.collection('documentventes').find({}).toArray();

  const ctxA = { organisation: org, boutiques: [A], boutique: A, allowed: [A, B] };
  const ctxB = { organisation: org, boutiques: [B], boutique: B, allowed: [A, B] };
  const enA = (fn) => runWithTenant(ctxA, async () => fn());
  const enB = (fn) => runWithTenant(ctxB, async () => fn());
  const etats = async (q = {}) => {
    const r = await enA(() => svc.aCopier({ from: new Date('2026-12-01'), to: new Date('2026-12-31T23:59:59Z'), ...q }));
    return { r, de: (d) => r.documents.find((x) => String(x._id) === String(d._id)) };
  };

  check('Droit « copies_internes » dans la liste des droits', AVAILABLE_MODULES.includes('copies_internes'));

  // --- Liste « à copier »
  let { r, de } = await etats();
  check('À copier : 7 ventes de la boutique (factures, facture de tickets, tickets, BL) ; ni annulée, ni devis, ni autre boutique',
    r.documents.length === 7 && !de(FA3) && !de(DV) && !de(FB), r.documents.map((d) => d.numero));
  check('Toutes « à copier » au départ', r.documents.every((d) => d.etat === 'a_copier') && r.resume.a_copier.nombre === 7, r.resume);
  const filtre = await enA(() => svc.aCopier({ type: 'TICKET' }));
  check('Filtre par type (tickets) : 3', filtre.documents.length === 3, filtre.documents.map((d) => d.numero));

  // --- Copie individuelle d'une facture
  const [c1] = await enA(() => svc.creer({ documents: [String(FA2._id)] }, admin));
  check('Copie de FA-2026-0005 : numéro FA-2026-0001 (compteur des copies)', c1.numero === 'FA-2026-0001', c1.numero);
  check('Copie identique : client, date, lignes, totaux, timbre, net, mode, échéance, observation',
    c1.clientSnapshot.nom === 'Ali Ben Salah' && c1.clientSnapshot.matriculeFiscal === '1234567/A' && +c1.date === +FA2.date
      && c1.lignes.length === 2 && c1.lignes[0].designation === 'Écran A12' && c1.lignes[0].prixUnitaire === 120
      && c1.totalHT === FA2.totalHT && c1.totalTVA === FA2.totalTVA && c1.totalTTC === 150 && c1.timbreFiscal === 1 && c1.netAPayer === 151
      && c1.modePaiement === 'TRAITE' && +c1.dateEcheance === +FA2.dateEcheance && c1.observation === 'Livré au client'
      && c1.vendeurSnapshot.raisonSociale === 'Safi Info', c1);
  check('Référence de l\'article reprise sur la ligne (4996)', c1.lignes[0].reference === '4996' && c1.lignes[1].reference === '', c1.lignes.map((l) => l.reference));
  const e1 = await erreur(() => enA(() => svc.creer({ documents: [String(FA2._id)] }, admin)));
  check('Copier deux fois la même facture : refusé', e1?.code === 'DEJA_COPIE' && /FA-2026-0005/.test(e1.message), e1?.message);
  ({ de } = await etats());
  check('FA-2026-0005 marquée « copiée » → FA-2026-0001', de(FA2).etat === 'copie' && de(FA2).copie.numero === 'FA-2026-0001', de(FA2));

  // --- Documents liés : ticket ↔ facture de tickets, BL ↔ facture
  const e2 = await erreur(() => enA(() => svc.creer({ documents: [String(BL1._id), String(FA1._id)] }, admin)));
  check('BL + sa facture cochés ensemble : refusé (même vente)', e2?.code === 'DEJA_COPIE' && /deux fois/.test(e2.message), e2?.message);
  const [c2] = await enA(() => svc.creer({ documents: [String(T1._id)] }, admin));
  check('Ticket TK-0001 copié : FA-2026-0002', c2.numero === 'FA-2026-0002', c2.numero);
  const e3 = await erreur(() => enA(() => svc.creer({ documents: [String(FT1._id)] }, admin)));
  check('Facture de tickets du ticket déjà copié : refusée', e3?.code === 'DEJA_COPIE' && /lié à la copie FA-2026-0002/.test(e3.message), e3?.message);
  const [c3] = await enA(() => svc.creer({ documents: [String(FA1._id)] }, admin));
  check('Facture FA-2026-0006 copiée : FA-2026-0003', c3.numero === 'FA-2026-0003', c3.numero);
  const e4 = await erreur(() => enA(() => svc.creer({ documents: [String(BL1._id)] }, admin)));
  check('BL de la facture déjà copiée : refusé', e4?.code === 'DEJA_COPIE', e4?.message);
  ({ r, de } = await etats());
  check('États : FT1 et BL1 « liés », T1 et FA1 « copiés »', de(FT1).etat === 'lie' && de(BL1).etat === 'lie' && de(T1).etat === 'copie' && de(FA1).etat === 'copie', r.documents.map((d) => `${d.numero}:${d.etat}`));
  check('Résumé : 2 à copier, 3 copiées, 2 liées', r.resume.a_copier.nombre === 2 && r.resume.copie.nombre === 3 && r.resume.lie.nombre === 2, r.resume);

  // --- Regroupement
  const e5 = await erreur(() => enA(() => svc.creer({ documents: [String(T2._id), String(FT1._id)], mode: 'regroupe' }, admin)));
  check('Regroupement avec un document déjà lié : refusé', e5?.code === 'DEJA_COPIE', e5?.message);
  const [g] = await enA(() => svc.creer({ documents: [String(T3._id), String(T2._id)], mode: 'regroupe' }, admin));
  check('Regroupement de 2 tickets : une seule copie FA-2026-0004', g.numero === 'FA-2026-0004' && g.sourceIds.length === 2, g.numero);
  check('Regroupement : lignes à la suite (ordre des ventes), totaux additionnés, date de la dernière vente',
    g.lignes.map((l) => l.designation).join(',') === 'Chargeur,Écouteurs' && g.totalTTC === 85 && g.netAPayer === 85 && +g.date === +T3.date
      && g.tvaParTaux.length === 1 && Math.abs(g.tvaParTaux[0].base + g.tvaParTaux[0].montant - 85) < 0.01, g);

  // --- Rien ne change dans les vraies ventes
  const apres = await db.collection('documentventes').find({}).toArray();
  check('Aucun document de vente créé ni modifié', apres.length === avantDocs && JSON.stringify(apres) === JSON.stringify(avant));
  const compteurs = await db.collection('counters').find({ _id: /^vente:/ }).toArray();
  check('Compteur des vraies factures intact', JSON.stringify(compteurs) === JSON.stringify(avantCompteurs), compteurs);

  // --- Ce que voit un employé / l'administrateur
  const listeEmp = await enA(() => svc.lister({}, { admin: false }));
  check('Liste employé : 4 copies, jamais le lien avec les vraies ventes', listeEmp.length === 4 && listeEmp.every((c) => !c.sources && !c.sourceIds && !c.liesIds), listeEmp[0]);
  const vueEmp = await enA(() => svc.lire(c1._id, { admin: false }));
  check('Détail employé : numéro de la copie, sans source ni numéro réel', vueEmp.numero === 'FA-2026-0001' && !vueEmp.sources && !JSON.stringify(vueEmp).includes('FA-2026-0005'), Object.keys(vueEmp));
  const vueAdm = await enA(() => svc.lire(c1._id, { admin: true }));
  check('Détail admin : lien vers la vraie facture FA-2026-0005', vueAdm.sources?.[0]?.numero === 'FA-2026-0005', vueAdm.sources);
  const recherche = await enA(() => svc.lister({ q: 'FA-2026-0005' }, { admin: true }));
  check('Recherche admin par numéro réel : trouve la copie', recherche.length === 1 && recherche[0].numero === 'FA-2026-0001', recherche.map((c) => c.numero));
  const rechercheEmp = await enA(() => svc.lister({ q: 'FA-2026-0005' }, { admin: false }));
  check('Recherche employé par numéro réel : rien', rechercheEmp.length === 0, rechercheEmp.map((c) => c.numero));
  const parClient = await enA(() => svc.lister({ client: String(ali) }, { admin: false }));
  check('Filtre client', parClient.length === 1, parClient.length);

  // --- Autre boutique : compteur séparé, rien de A
  const listeB = await enB(() => svc.aCopier({}));
  check('Boutique Lycée : seulement sa facture', listeB.documents.length === 1 && listeB.documents[0].numero === 'FA-2026-0001', listeB.documents.map((d) => d.numero));
  const [cb] = await enB(() => svc.creer({ documents: [String(FB._id)] }, admin));
  check('Boutique Lycée : sa propre série (FA-2026-0001)', cb.numero === 'FA-2026-0001', cb.numero);
  const eB = await erreur(() => enB(() => svc.creer({ documents: [String(FA2._id)] }, admin)));
  check('Copier une vente d\'une autre boutique : refusé', eB?.statusCode === 404, eB?.message);
  const lB = await enB(() => svc.lister({}, { admin: true }));
  check('Liste Lycée : 1 copie', lB.length === 1, lB.length);

  // --- Suppression : la vente redevient « à copier », le numéro n'est pas réutilisé
  await enA(() => svc.supprimer(c3._id));
  ({ de } = await etats());
  check('Copie supprimée : FA1 et BL1 de nouveau « à copier »', de(FA1).etat === 'a_copier' && de(BL1).etat === 'a_copier', [de(FA1).etat, de(BL1).etat]);
  const [c5] = await enA(() => svc.creer({ documents: [String(BL1._id)] }, admin));
  check('Nouvelle copie : FA-2026-0005 (le numéro supprimé n\'est pas réutilisé)', c5.numero === 'FA-2026-0005', c5.numero);

  // --- Double clic simultané
  const T4 = doc(A, 'TICKET', 'TK-2026-0004', '2026-12-09T10:00:00Z', comptoir, [ligne('Film', 8, 1, 19)]);
  await db.collection('documentventes').insertOne(T4);
  const essais = await Promise.allSettled([1, 2, 3].map(() => enA(() => svc.creer({ documents: [String(T4._id)] }, admin))));
  const nbCopies = await db.collection('copieinternes').countDocuments({ sourceIds: T4._id });
  check('3 créations simultanées du même ticket : une seule copie', essais.filter((x) => x.status === 'fulfilled').length === 1 && nbCopies === 1, essais.map((x) => x.status));

  // --- Erreurs
  const e6 = await erreur(() => enA(() => svc.creer({ documents: [] }, admin)));
  check('Rien de coché : refusé', e6 && /Cochez/.test(e6.message), e6?.message);
  const e7 = await erreur(() => enA(() => svc.creer({ documents: [String(DV._id)] }, admin)));
  check('Devis : ne se copie pas', e7 && /seuls/.test(e7.message), e7?.message);
  const e8 = await erreur(() => enA(() => svc.creer({ documents: [String(FA3._id)] }, admin)));
  check('Facture annulée : ne se copie pas', e8?.statusCode === 409, e8?.message);
  const T5 = doc(A, 'TICKET', 'TK-2026-0005', '2026-12-10T10:00:00Z', sami, [ligne('Câble', 10, 1, 19)]);
  const T6 = doc(A, 'TICKET', 'TK-2026-0006', '2026-12-10T11:00:00Z', comptoir, [ligne('Câble', 10, 1, 19)]);
  await db.collection('documentventes').insertMany([T5, T6]);
  const T7 = doc(A, 'TICKET', 'TK-2026-0007', '2026-12-10T12:00:00Z', ali, [ligne('Câble', 10, 1, 19)]);
  const T8 = doc(A, 'TICKET', 'TK-2026-0008', '2026-12-11T10:00:00Z', comptoir, [ligne('Housse', 12, 1, 19)]);
  const T9 = doc(A, 'TICKET', 'TK-2026-0009', '2026-12-11T11:00:00Z', comptoir, [ligne('Film', 8, 2, 19)]);
  const T10 = doc(A, 'TICKET', 'TK-2026-0010', '2026-12-12T10:00:00Z', comptoir, [ligne('Support', 20, 1, 19)]);
  await db.collection('documentventes').insertMany([T7, T8, T9, T10]);
  const e9 = await erreur(() => enA(() => svc.creer({ documents: [String(T5._id), String(T7._id)], mode: 'regroupe' }, admin)));
  check('Regroupement de deux clients nommés différents : refusé', e9?.code === 'AUTRE_CLIENT' && /clients différents/.test(e9.message), e9?.message);
  // --- Ventes « Client comptoir »
  const fc = await enA(() => svc.aCopier({ clients: 'comptoir', etat: 'a_copier' }));
  check('Filtre « Client comptoir » : seulement les ventes comptoir à copier (T6, T8, T9, T10)', fc.documents.length === 4 && fc.documents.every((d) => d.client?.comptoir), fc.documents.map((d) => d.numero));
  const fn = await enA(() => svc.aCopier({ clients: 'nommes' }));
  check('Filtre « Clients nommés » : aucune vente comptoir', fn.documents.length > 0 && fn.documents.every((d) => !d.client?.comptoir), fn.documents.map((d) => d.numero));
  const [gc] = await enA(() => svc.creer({ documents: [String(T8._id), String(T9._id)], mode: 'regroupe' }, admin));
  check('2 ventes « Client comptoir » en une seule copie (au nom de Client comptoir)', gc.sourceIds.length === 2 && gc.clientSnapshot.nom === 'Client comptoir' && gc.totalTTC === 28, gc);
  const [gs] = await enA(() => svc.creer({ documents: [String(T6._id), String(T5._id)], mode: 'regroupe' }, admin));
  check('Comptoir + un client nommé (Sami) : une copie au nom de Sami', gs.sourceIds.length === 2 && gs.clientSnapshot.nom === 'Sami' && String(gs.client) === String(sami), gs.clientSnapshot);
  const eAutre = await erreur(() => enA(() => svc.creer({ documents: [String(T7._id)], client: String(sami) }, admin)));
  check('Vente d\'Ali mise au nom de Sami : refusé', eAutre?.code === 'AUTRE_CLIENT', eAutre?.message);
  const [ga] = await enA(() => svc.creer({ documents: [String(T10._id)], client: String(ali) }, admin));
  check('Ticket « Client comptoir » copié au nom d\'Ali (client choisi, matricule repris)', ga.clientSnapshot.nom === 'Ali Ben Salah' && String(ga.client) === String(ali), ga.clientSnapshot);
  const parAli = await enA(() => svc.lister({ client: String(ali) }, { admin: false }));
  check('La copie au nom d\'Ali apparaît dans le filtre client Ali', parAli.some((c) => c.numero === ga.numero), parAli.map((c) => c.numero));

  // --- Modifier une copie existante (ajouter / retirer des ventes, client), numéro inchangé
  const ventesAvantModif = JSON.stringify(await db.collection('documentventes').find({}).sort({ _id: 1 }).toArray());
  const cptAvantModif = JSON.stringify(await db.collection('counters').find({ _id: /^vente:/ }).toArray());
  const m1 = await enA(() => svc.modifier(gc._id, { ajouter: [String(T7._id)] }));
  check('Ajouter le ticket d\'Ali à la copie comptoir : 3 ventes, au nom d\'Ali, même numéro, totaux recalculés',
    m1.numero === gc.numero && m1.sourceIds.length === 3 && m1.clientSnapshot.nom === 'Ali Ben Salah' && m1.totalTTC === 38 && m1.lignes.length === 3, m1);
  ({ de } = await etats());
  check('T7 marqué « copié » dans la copie modifiée', de(T7).etat === 'copie' && de(T7).copie.numero === gc.numero, de(T7));
  const eM1 = await erreur(() => enA(() => svc.modifier(ga._id, { ajouter: [String(T7._id)] })));
  check('Ajouter une vente déjà dans une autre copie : refusé', eM1?.code === 'DEJA_COPIE', eM1?.message);
  const eM2 = await erreur(() => enA(() => svc.modifier(gc._id, { ajouter: [String(FT1._id)] })));
  check('Ajouter une facture de tickets liée à une autre copie : refusé', eM2?.code === 'DEJA_COPIE', eM2?.message);
  const T11 = doc(A, 'TICKET', 'TK-2026-0011', '2026-12-13T10:00:00Z', sami, [ligne('Câble', 10, 1, 19)]);
  await db.collection('documentventes').insertOne(T11);
  const eM3 = await erreur(() => enA(() => svc.modifier(ga._id, { ajouter: [String(T11._id)] })));
  check('Ajouter la vente de Sami à une copie au nom d\'Ali : refusé', eM3?.code === 'AUTRE_CLIENT', eM3?.message);
  const m2 = await enA(() => svc.modifier(gc._id, { retirer: [String(T7._id)] }));
  check('Retirer T7 : 2 ventes, total 28', m2.sourceIds.length === 2 && m2.totalTTC === 28 && m2.numero === gc.numero, m2);
  ({ de } = await etats());
  check('T7 de nouveau « à copier »', de(T7).etat === 'a_copier', de(T7));
  const m3 = await enA(() => svc.modifier(gc._id, { client: null }));
  check('Client remis automatiquement : Client comptoir', m3.clientSnapshot.nom === 'Client comptoir', m3.clientSnapshot);
  const m4 = await enA(() => svc.modifier(gc._id, { client: String(sami) }));
  check('Changer le client de la copie comptoir : Sami', m4.clientSnapshot.nom === 'Sami' && String(m4.client) === String(sami), m4.clientSnapshot);
  const eM4 = await erreur(() => enA(() => svc.modifier(c1._id, { client: String(sami) })));
  check('Mettre la facture d\'Ali au nom de Sami : refusé', eM4?.code === 'AUTRE_CLIENT', eM4?.message);
  const eM5 = await erreur(() => enA(() => svc.modifier(c1._id, { retirer: [String(FA2._id)] })));
  check('Retirer la dernière vente : refusé (supprimer la copie)', eM5?.code === 'COPIE_VIDE', eM5?.message);
  const eM6 = await erreur(() => enA(() => svc.modifier(c1._id, {})));
  check('Rien à modifier : refusé', eM6 && /Rien/.test(eM6.message), eM6?.message);
  const eM7 = await erreur(() => enB(() => svc.modifier(c1._id, { client: null })));
  check('Modifier une copie d\'une autre boutique : introuvable', eM7?.statusCode === 404, eM7?.message);

  const T11id = String(T11._id);
  const ventesApres = (await db.collection('documentventes').find({}).sort({ _id: 1 }).toArray()).filter((d) => String(d._id) !== T11id);
  check('Modifier les copies (ajouter, retirer, client) : aucune vraie vente modifiée', JSON.stringify(ventesApres) === ventesAvantModif);
  check('Modifier les copies : compteur des vraies factures intact', JSON.stringify(await db.collection('counters').find({ _id: /^vente:/ }).toArray()) === cptAvantModif);

  // --- Copie saisie à la main (sans vente)
  const docsAvantMan = JSON.stringify(await db.collection('documentventes').find({}).sort({ _id: 1 }).toArray());
  const cptAvantMan = JSON.stringify(await db.collection('counters').find({ _id: /^vente:/ }).toArray());
  const seqAvant = (await db.collection('counters').findOne({ _id: `copieInterne:${A}:2026` })).seq;
  const saisie = { client: String(ali), date: '2026-12-20', modePaiement: 'ESPECES', lignes: [
    { reference: 'R1', designation: 'Écran', quantite: 2, prixUnitaire: 119, tauxTVA: 19 },
    { designation: 'Pose', quantite: 1, prixUnitaire: 107, tauxTVA: 7, remisePct: 50 },
  ] };
  const man = await enA(() => svc.creerManuelle(saisie, admin));
  check('Copie manuelle : numéro suivant de la série des copies', man.numero === `FA-2026-${String(seqAvant + 1).padStart(4, '0')}`, man.numero);
  check('Copie manuelle : totaux (HT 250, TVA 41,5, timbre 1, net 292,5)', man.totalHT === 250 && man.totalTVA === 41.5 && man.timbreFiscal === 1 && man.netAPayer === 292.5 && man.tvaParTaux.length === 2, man);
  check('Copie manuelle : client, référence, paiement', man.clientSnapshot.nom === 'Ali Ben Salah' && man.lignes[0].reference === 'R1' && man.modePaiement === 'ESPECES', man);
  const man2 = await enA(() => svc.creerManuelle({ ...saisie, date: '2027-01-02', appliquerTimbre: false, prixSaisis: 'HT' }, admin));
  check('Deuxième copie manuelle acceptée, compteur 2027, HT, sans timbre', man2.numero === 'FA-2027-0001' && man2.timbreFiscal === 0 && man2.totalHT === 291.5, man2);
  const vueAdmin = await enA(() => svc.lire(man._id, { admin: true }));
  const listeAdmin = await enA(() => svc.lister({}, { admin: true }));
  check('Admin : marquée « saisie à la main », sans vraie vente', vueAdmin.manuelle === true && vueAdmin.sources.length === 0 && listeAdmin.find((x) => x.numero === man.numero)?.manuelle === true, vueAdmin);
  for (const [nom, x] of [['sans client', { client: null }], ['sans ligne', { lignes: [] }], ['date invalide', { date: 'x' }],
    ['quantité 0', { lignes: [{ designation: 'A', quantite: 0, prixUnitaire: 1 }] }], ['prix vide', { lignes: [{ designation: 'A', quantite: 1, prixUnitaire: '' }] }],
    ['sans désignation', { lignes: [{ quantite: 1, prixUnitaire: 1 }] }]]) {
    const e = await erreur(() => enA(() => svc.creerManuelle({ ...saisie, ...x }, admin)));
    check(`Copie manuelle ${nom} : refusée`, e?.name !== 'TypeError' && !!e?.statusCode, e?.message);
  }
  const eMan = await erreur(() => enA(() => svc.modifier(man._id, { ajouter: [String(T7._id)] })));
  check('Ajouter une vente à une copie manuelle : refusé', eMan?.code === 'COPIE_MANUELLE', eMan?.message);
  check('Copie manuelle : aucune vente créée ni modifiée', JSON.stringify(await db.collection('documentventes').find({}).sort({ _id: 1 }).toArray()) === docsAvantMan);
  check('Copie manuelle : compteurs des vraies ventes intacts', JSON.stringify(await db.collection('counters').find({ _id: /^vente:/ }).toArray()) === cptAvantMan);
  await enA(() => svc.supprimer(man2._id));
  check('Copie manuelle supprimée', !(await enA(() => svc.lister({}, { admin: true }))).some((x) => x.numero === man2.numero));

  const ok = results.filter((x) => x.ok).length;
  console.log(`\n${ok}/${results.length} vérifications réussies`);
  await mongoose.disconnect();
  process.exit(ok === results.length ? 0 : 1);
})().catch(async (e) => {
  console.error(e);
  try { await mongoose.disconnect(); } catch { /* */ }
  process.exit(1);
});
