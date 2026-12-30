const mongoose = require('mongoose');
const CopieInterne = require('../models/CopieInterne');
const DocumentVente = require('../models/DocumentVente');
const Counter = require('../models/Counter');
const Stock = require('../models/Stock');
const Client = require('../models/Client');
const { getParametres, requireBoutiqueId } = require('./atelierService');
const { snapshotClient, snapshotVendeur } = require('./venteService');
const { withTransaction, so } = require('./transaction');
const { toM, fromM } = require('../utils/money');
const { AppError, jourBounds, isJour } = require('../utils/appError');

// ============================================================
// ✅ COPIES INTERNES (registre de factures à l'écran seulement)
//   Voir le modèle CopieInterne : compteur FA propre, aucun effet sur les chiffres,
//   un document copié une seule fois, documents liés refusés, pas d'impression.
// ============================================================
const TYPES = CopieInterne.TYPES_SOURCE;
const STATUTS_SOURCE = { FACTURE: ['valide'], FACTURE_TICKETS: ['valide'], TICKET: ['valide'], BL: ['valide', 'transforme'] };
const ws = (q, session) => (session ? q.session(session) : q);
const ids = (arr) => (arr || []).filter(Boolean).map((x) => String(x._id || x));
const oid = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Identifiant invalide');
  return new mongoose.Types.ObjectId(String(id));
};
const anonyme = (c) => !!(c && (c.comptoir || c.passager)); // client comptoir / passager
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Documents liés à chaque document (dans les deux sens) : Map id → [ids]. */
const liesDe = async (docs, session = null) => {
  const out = new Map(docs.map((d) => [String(d._id), new Set()]));
  const bls = [];
  for (const d of docs) {
    const s = out.get(String(d._id));
    if (d.type === 'FACTURE') ids(d.origines).forEach((x) => s.add(x));
    if (d.type === 'FACTURE_TICKETS') ids(d.tickets).forEach((x) => s.add(x));
    if (d.type === 'TICKET' && d.facturation?.facture) s.add(String(d.facturation.facture._id || d.facturation.facture));
    if (d.type === 'BL') bls.push(d._id);
  }
  if (bls.length) {
    const factures = await ws(DocumentVente.find({ origines: { $in: bls }, isDeleted: false }).select('origines').lean(), session);
    for (const f of factures) {
      for (const o of ids(f.origines)) if (out.has(o)) out.get(o).add(String(f._id));
    }
  }
  return new Map([...out].map(([k, v]) => [k, [...v]]));
};

/** Copies existantes qui touchent ces documents : { parSource: Map id → copie, parLie: Map id → copie }. */
const copiesExistantes = async (docIds, liesIds, session = null) => {
  const tous = [...new Set([...docIds, ...liesIds])].map((x) => new mongoose.Types.ObjectId(x));
  if (!tous.length) return { parSource: new Map(), parLie: new Map() };
  const copies = await ws(CopieInterne.find({ $or: [{ sourceIds: { $in: tous } }, { liesIds: { $in: tous } }] })
    .select('numero sourceIds liesIds').lean(), session);
  const parSource = new Map(); const parLie = new Map();
  for (const c of copies) {
    ids(c.sourceIds).forEach((x) => parSource.set(x, c));
    ids(c.liesIds).forEach((x) => parLie.set(x, c));
  }
  return { parSource, parLie };
};

/** État d'un document : déjà copié, lié à une copie, ou à copier. */
const etatDe = (id, lies, { parSource, parLie }) => {
  const c = parSource.get(id);
  if (c) return { etat: 'copie', copie: { _id: c._id, numero: c.numero } };
  const l = parLie.get(id) || lies.map((x) => parSource.get(x)).find(Boolean);
  if (l) return { etat: 'lie', copie: { _id: l._id, numero: l.numero } };
  return { etat: 'a_copier', copie: null };
};

/** GET à copier : ventes de la période (factures, factures de tickets, tickets, BL) et leur état. */
const aCopier = async ({ from, to, type, client, clients, etat, q } = {}) => {
  const filtre = {
    isDeleted: false,
    $or: Object.entries(STATUTS_SOURCE)
      .filter(([t]) => !type || t === type)
      .map(([t, st]) => ({ type: t, statut: { $in: st } })),
  };
  if (from || to) filtre.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (client) filtre.client = oid(client);
  else if (clients === 'comptoir' || clients === 'nommes') {
    const anon = await Client.find({ $or: [{ comptoir: true }, { passager: true }] }).distinct('_id');
    filtre.client = clients === 'comptoir' ? { $in: anon } : { $nin: anon };
  }
  if (q && String(q).trim()) {
    const re = new RegExp(esc(String(q).trim()), 'i');
    filtre.$and = [{ $or: [{ numero: re }, { 'clientSnapshot.nom': re }] }];
  }
  const docs = await DocumentVente.find(filtre)
    .select('type numero date statut client clientSnapshot totalHT totalTVA netAPayer montantAvoirs origines tickets facturation prixSaisis')
    .populate('client', 'nom comptoir passager matriculeFiscal')
    .sort({ date: -1, numero: -1 }).limit(2000).lean();
  const lies = await liesDe(docs);
  const ex = await copiesExistantes(docs.map((d) => String(d._id)), [...lies.values()].flat());
  const liste = docs.map((d) => {
    const id = String(d._id);
    return {
      _id: d._id, type: d.type, numero: d.numero, date: d.date, statut: d.statut,
      client: d.client ? { _id: d.client._id, nom: d.client.nom, comptoir: anonyme(d.client) } : null,
      clientNom: d.clientSnapshot?.nom || d.client?.nom || '',
      totalHT: d.totalHT, totalTVA: d.totalTVA, netAPayer: d.netAPayer, montantAvoirs: d.montantAvoirs || 0,
      prixSaisis: d.prixSaisis,
      ...etatDe(id, lies.get(id) || [], ex),
    };
  });
  const resume = { a_copier: { nombre: 0, ttc: 0 }, copie: { nombre: 0, ttc: 0 }, lie: { nombre: 0, ttc: 0 } };
  for (const d of liste) {
    resume[d.etat].nombre += 1;
    resume[d.etat].ttc = fromM(toM(resume[d.etat].ttc) + toM(d.netAPayer));
  }
  return { documents: etat ? liste.filter((d) => d.etat === etat) : liste, resume };
};

const sommeM = (arr, f) => fromM(arr.reduce((s, x) => s + toM(f(x)), 0));

/** Contenu figé d'une copie à partir de ses documents (même client, même base de prix). */
const contenu = (docs, refDe, vendeurParDefaut, clientCopie = null) => {
  const un = docs.length === 1 ? docs[0] : null;
  const dernier = docs.reduce((a, b) => (new Date(b.date) > new Date(a.date) ? b : a));
  const parTaux = new Map();
  for (const d of docs) {
    for (const t of d.tvaParTaux || []) {
      const x = parTaux.get(t.taux) || { taux: t.taux, base: 0, montant: 0 };
      x.base = fromM(toM(x.base) + toM(t.base)); x.montant = fromM(toM(x.montant) + toM(t.montant));
      parTaux.set(t.taux, x);
    }
  }
  const modes = [...new Set(docs.map((d) => d.modePaiement || null))];
  const totalTTC = sommeM(docs, (d) => d.totalTTC);
  const timbre = Math.max(0, ...docs.map((d) => Number(d.timbreFiscal) || 0));
  const vendeur = dernier.vendeurSnapshot && Object.values(dernier.vendeurSnapshot).some(Boolean) ? dernier.vendeurSnapshot : vendeurParDefaut;
  return {
    date: dernier.date,
    dateEcheance: un ? un.dateEcheance || null : null,
    client: clientCopie ? clientCopie._id : dernier.client?._id || dernier.client || null,
    clientSnapshot: clientCopie ? snapshotClient(clientCopie)
      : dernier.clientSnapshot && dernier.clientSnapshot.nom ? dernier.clientSnapshot : snapshotClient(dernier.client || {}),
    vendeurSnapshot: vendeur,
    prixSaisis: dernier.prixSaisis || 'TTC',
    lignes: docs.flatMap((d) => (d.lignes || []).map((l) => ({
      reference: (l.stock && refDe.get(String(l.stock))) || l.code || '',
      designation: l.designation, quantite: l.quantite, unite: l.unite || '',
      prixUnitaire: l.prixUnitaire, remiseType: l.remiseType || 'pct', remisePct: l.remisePct || 0, remiseMontant: l.remiseMontant || 0,
      remiseGlobale: l.remiseGlobale || 0, tauxTVA: l.tauxTVA || 0,
      montantHT: l.montantHT, montantTVA: l.montantTVA, montantTTC: l.montantTTC,
    }))),
    totalAvantRemise: sommeM(docs, (d) => d.totalAvantRemise),
    remiseGlobaleType: un ? un.remiseGlobaleType || 'pct' : 'montant',
    remiseGlobaleValeur: un ? un.remiseGlobaleValeur || 0 : sommeM(docs, (d) => d.remiseGlobaleMontant),
    remiseGlobaleMontant: sommeM(docs, (d) => d.remiseGlobaleMontant),
    totalHT: sommeM(docs, (d) => d.totalHT),
    totalTVA: sommeM(docs, (d) => d.totalTVA),
    totalTTC,
    tvaParTaux: [...parTaux.values()].sort((a, b) => a.taux - b.taux),
    timbreFiscal: timbre,
    netAPayer: un ? un.netAPayer : fromM(toM(totalTTC) + toM(timbre)),
    modePaiement: modes.length === 1 ? modes[0] : null,
    observation: un ? un.observation || '' : '',
  };
};

/**
 * POST : crée les copies. body { documents: [ids], mode: 'individuel' | 'regroupe', client? }.
 *  - individuel : une copie par document ; regroupe : une seule copie (même base de prix).
 *  - Regroupement : même client, ou ventes « Client comptoir / passager » (avec au plus un client nommé).
 *  - client (facultatif) : nom mis sur la copie ; seulement pour des ventes comptoir / passager ou de ce client
 *    (une vente d'un client nommé n'est jamais mise au nom d'un autre client).
 *  - Numéros FA-AAAA-NNNN de la série des copies, dans l'ordre chronologique des ventes.
 */
const creer = async ({ documents, mode = 'individuel', client = null } = {}, userId) => {
  const liste = [...new Set((Array.isArray(documents) ? documents : []).map(String))];
  if (!liste.length) throw new AppError('Cochez au moins un document à copier');
  if (!['individuel', 'regroupe'].includes(mode)) throw new AppError('Mode invalide');
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  const b = await require('../models/Boutique').findById(boutique).select('nom adresse telephone email').lean();
  const vendeurParDefaut = snapshotVendeur(params, b);
  const clientCopie = client ? await Client.findById(oid(client)).lean() : null;
  if (client && !clientCopie) throw new AppError('Client introuvable', 404);

  return withTransaction(async (session) => {
    const docs = await ws(DocumentVente.find({ _id: { $in: liste.map(oid) }, isDeleted: false })
      .populate('client', 'code nom phone email adresse matriculeFiscal comptoir passager').lean(), session);
    if (docs.length !== liste.length) throw new AppError('Document introuvable dans cette boutique', 404);
    for (const d of docs) {
      if (!TYPES.includes(d.type)) throw new AppError(`${d.numero || 'Document'} : seuls les factures, factures de tickets, tickets et BL se copient`);
      if (!STATUTS_SOURCE[d.type].includes(d.statut)) throw new AppError(`${d.numero || 'Document'} : document non finalisé ou annulé`, 409);
    }
    const lies = await liesDe(docs, session);
    const ex = await copiesExistantes(liste, [...lies.values()].flat(), session);
    const refus = docs.map((d) => ({ d, ...etatDe(String(d._id), lies.get(String(d._id)) || [], ex) })).filter((x) => x.etat !== 'a_copier');
    if (refus.length) {
      throw new AppError(`Déjà copié : ${refus.map((x) => `${x.d.numero} (${x.etat === 'copie' ? 'copie' : 'lié à la copie'} ${x.copie.numero})`).join(', ')}`, 409, 'DEJA_COPIE');
    }
    // Deux documents liés entre eux dans la même sélection (ticket + sa facture de tickets…) : un seul
    const choisis = new Set(liste);
    const doublons = docs.filter((d) => (lies.get(String(d._id)) || []).some((x) => choisis.has(x)));
    if (doublons.length) {
      throw new AppError(`Même vente cochée deux fois : ${doublons.map((d) => d.numero).join(', ')} (gardez la facture OU ses tickets / son BL)`, 409, 'DEJA_COPIE');
    }

    // Client de la copie : jamais à la place d'un autre client nommé
    const cleClient = (d) => String(d.client?._id || d.client);
    if (clientCopie) {
      const autres = docs.filter((d) => !anonyme(d.client) && cleClient(d) !== String(clientCopie._id));
      if (autres.length) throw new AppError(`${autres.map((d) => `${d.numero} (${d.client?.nom || d.clientSnapshot?.nom || 'client'})`).join(', ')} : vente d'un autre client, elle ne peut pas être mise au nom de ${clientCopie.nom}`, 400, 'AUTRE_CLIENT');
    }
    const parDate = [...docs].sort((a, b) => new Date(a.date) - new Date(b.date) || String(a.numero).localeCompare(String(b.numero)));
    let groupes;
    if (mode === 'regroupe' && parDate.length > 1) {
      // Ventes « Client comptoir / passager » : regroupées entre elles ou avec UN client nommé (copie à son nom)
      const nommes = new Set(parDate.filter((d) => !anonyme(d.client)).map(cleClient));
      if (!clientCopie && nommes.size > 1) throw new AppError('Regroupement : ventes de clients différents : gardez un seul client (les ventes « Client comptoir » peuvent s\'y ajouter)', 400, 'AUTRE_CLIENT');
      if (new Set(parDate.map((d) => d.prixSaisis || 'TTC')).size > 1) throw new AppError('Regroupement : documents saisis en HT et en TTC mélangés : copiez-les séparément');
      groupes = [parDate];
    } else {
      groupes = parDate.map((d) => [d]);
    }

    const stocks = parDate.flatMap((d) => (d.lignes || []).map((l) => l.stock)).filter(Boolean);
    const refs = stocks.length ? await ws(Stock.find({ _id: { $in: stocks } }).select('reference code').lean(), session) : [];
    const refDe = new Map(refs.map((x) => [String(x._id), x.reference || x.code || '']));

    const crees = [];
    for (const g of groupes) {
      // Client de la copie : choisi, sinon le client nommé du groupe, sinon celui de la dernière vente
      const nomme = g.find((d) => !anonyme(d.client));
      const c = contenu(g, refDe, vendeurParDefaut, clientCopie || (g.length > 1 && nomme ? nomme.client : null));
      const annee = new Date(c.date).getFullYear();
      const cpt = await Counter.findOneAndUpdate({ _id: `copieInterne:${boutique}:${annee}` }, { $inc: { seq: 1 } }, so(session, { new: true, upsert: true }));
      const gIds = g.map((d) => String(d._id));
      const [copie] = await CopieInterne.create([{
        ...c,
        numero: `FA-${annee}-${String(cpt.seq).padStart(4, '0')}`,
        annee,
        sourceIds: gIds,
        sources: g.map((d) => ({ document: d._id, type: d.type, numero: d.numero, date: d.date, netAPayer: d.netAPayer })),
        liesIds: [...new Set(g.flatMap((d) => lies.get(String(d._id)) || []))].filter((x) => !gIds.includes(x)),
        createdBy: userId,
      }], so(session));
      crees.push(copie);
    }
    return crees;
  });
};

const MODES_PAIEMENT = ['ESPECES', 'CHEQUE', 'TRAITE', 'VIREMENT', 'CARTE', 'AUTRE'];

/**
 * POST manuelle (admin) : copie saisie à la main, SANS vente derrière.
 * body { client, date, lignes: [{ reference, designation, quantite, prixUnitaire, remiseType, remisePct, remiseMontant, tauxTVA }],
 *        prixSaisis, appliquerTimbre, modePaiement, observation }.
 *  - Même série de numéros que les autres copies ; aucun DocumentVente enregistré, aucun effet sur les chiffres.
 *  - Totaux : mêmes calculs qu'une facture (DocumentVente.calculer sur un document jamais enregistré).
 */
const creerManuelle = async (body = {}, userId) => {
  const boutique = requireBoutiqueId();
  if (!body.client) throw new AppError('Choisissez le client de la copie');
  if (!isJour(body.date)) throw new AppError('Date invalide');
  const date = jourBounds(body.date)[0];
  if (isNaN(date)) throw new AppError('Date invalide');
  if (!Array.isArray(body.lignes) || !body.lignes.length) throw new AppError('Ajoutez au moins une ligne');
  if (body.modePaiement && !MODES_PAIEMENT.includes(body.modePaiement)) throw new AppError('Mode de paiement invalide');
  const client = await Client.findById(oid(body.client)).lean();
  if (!client) throw new AppError('Client introuvable', 404);
  const params = await getParametres(boutique);
  const nombre = (v, def) => (v === undefined || v === null || v === '' ? def : Number(v));
  const lignes = body.lignes.map((l, i) => {
    const designation = String(l?.designation || '').trim();
    const x = {
      type: 'libre', code: String(l?.reference || '').trim(), designation,
      quantite: nombre(l?.quantite, NaN), prixUnitaire: nombre(l?.prixUnitaire, NaN),
      remiseType: l?.remiseType === 'montant' ? 'montant' : 'pct',
      remisePct: nombre(l?.remisePct, 0), remiseMontant: nombre(l?.remiseMontant, 0),
      tauxTVA: nombre(l?.tauxTVA, Number(params.tauxTVA) || 0),
    };
    if (!designation) throw new AppError(`Ligne ${i + 1} : désignation obligatoire`);
    if (!(x.quantite > 0 && Number.isFinite(x.quantite))) throw new AppError(`Ligne ${i + 1} : quantité invalide`);
    if (!(x.prixUnitaire >= 0 && Number.isFinite(x.prixUnitaire))) throw new AppError(`Ligne ${i + 1} : prix invalide`);
    if (!(x.remisePct >= 0 && x.remisePct <= 100 && x.remiseMontant >= 0)) throw new AppError(`Ligne ${i + 1} : remise invalide`);
    if (!(x.tauxTVA >= 0 && x.tauxTVA <= 100)) throw new AppError(`Ligne ${i + 1} : TVA invalide`);
    return x;
  });
  const b = await require('../models/Boutique').findById(boutique).select('nom adresse telephone email').lean();
  const appliquerTimbre = body.appliquerTimbre !== false;
  const doc = new DocumentVente({
    type: 'FACTURE', date, client: client._id, prixSaisis: body.prixSaisis === 'HT' ? 'HT' : 'TTC', lignes,
    appliquerTimbre, timbreFiscal: appliquerTimbre ? Number(params.commerce?.timbreFiscal ?? 1) : 0,
    modePaiement: body.modePaiement || null, observation: String(body.observation || '').trim(), createdBy: userId,
  });
  doc.calculer(); // jamais enregistré
  const c = contenu([doc.toObject()], new Map(), snapshotVendeur(params, b), client);
  const annee = date.getFullYear();
  return withTransaction(async (session) => {
    const cpt = await Counter.findOneAndUpdate({ _id: `copieInterne:${boutique}:${annee}` }, { $inc: { seq: 1 } }, so(session, { new: true, upsert: true }));
    const _id = new mongoose.Types.ObjectId();
    const [copie] = await CopieInterne.create([{
      ...c, _id, numero: `FA-${annee}-${String(cpt.seq).padStart(4, '0')}`, annee,
      manuelle: true, sourceIds: [_id], sources: [], liesIds: [], createdBy: userId,
    }], so(session));
    return copie;
  });
};

/** Retire le lien avec les vraies ventes pour un employé. */
const pourEmploye = (c) => {
  const { sources, sourceIds, liesIds, manuelle, ...reste } = c; // eslint-disable-line no-unused-vars
  return reste;
};

/** GET liste des copies (filtres période, client, recherche). */
const lister = async ({ from, to, client, q } = {}, { admin = false } = {}) => {
  const filtre = {};
  if (from || to) filtre.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (client) filtre.client = oid(client);
  if (q && String(q).trim()) {
    const re = new RegExp(esc(String(q).trim()), 'i');
    filtre.$or = [{ numero: re }, { 'clientSnapshot.nom': re }, ...(admin ? [{ 'sources.numero': re }] : [])];
  }
  const copies = await CopieInterne.find(filtre)
    .select(`numero date client clientSnapshot totalHT totalTVA totalTTC timbreFiscal netAPayer modePaiement createdAt${admin ? ' sources manuelle' : ''}`)
    .sort({ date: -1, numero: -1 }).limit(5000).lean();
  return admin ? copies : copies.map(pourEmploye);
};

/** GET une copie. */
const lire = async (id, { admin = false } = {}) => {
  const c = await CopieInterne.findById(oid(id)).populate('createdBy', 'username firstName lastName').lean();
  if (!c) throw new AppError('Facture introuvable', 404);
  return admin ? c : pourEmploye(c);
};

/**
 * PATCH (admin) : modifier une copie existante sans changer son numéro.
 * body { ajouter: [ids], retirer: [ids], client? } — mêmes règles qu'à la création :
 *  - une vente ajoutée doit être « à copier » (ni copiée ailleurs, ni liée à une autre copie) ;
 *  - jamais la vente d'un client nommé au nom d'un autre client ;
 *  - une copie garde au moins une vente (sinon : supprimer la copie).
 * Le contenu (lignes, totaux, TVA) est recalculé à partir des vraies ventes.
 */
const modifier = async (id, { ajouter = [], retirer = [], client } = {}) => {
  const aj = [...new Set((Array.isArray(ajouter) ? ajouter : []).map(String))];
  const ret = new Set((Array.isArray(retirer) ? retirer : []).map(String));
  if (!aj.length && !ret.size && client === undefined) throw new AppError('Rien à modifier');
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  const b = await require('../models/Boutique').findById(boutique).select('nom adresse telephone email').lean();
  const vendeurParDefaut = snapshotVendeur(params, b);

  return withTransaction(async (session) => {
    const copie = await ws(CopieInterne.findById(oid(id)).lean(), session);
    if (!copie) throw new AppError('Copie introuvable', 404);
    if (copie.manuelle) throw new AppError('Copie saisie à la main : supprimez-la et refaites-la pour la changer', 400, 'COPIE_MANUELLE');
    const actuels = ids(copie.sourceIds);
    const absents = [...ret].filter((x) => !actuels.includes(x));
    if (absents.length) throw new AppError('Vente absente de cette copie', 400);
    const garder = actuels.filter((x) => !ret.has(x));
    const nouveaux = aj.filter((x) => !actuels.includes(x));
    const tous = [...new Set([...garder, ...nouveaux])];
    if (!tous.length) throw new AppError('Une copie garde au moins une vente : supprimez la copie à la place', 400, 'COPIE_VIDE');

    const docs = await ws(DocumentVente.find({ _id: { $in: tous.map(oid) }, isDeleted: false })
      .populate('client', 'code nom phone email adresse matriculeFiscal comptoir passager').lean(), session);
    if (docs.length !== tous.length) throw new AppError('Vente introuvable ou supprimée : retirez-la de la copie', 404);
    const ajoutes = docs.filter((d) => nouveaux.includes(String(d._id)));
    for (const d of ajoutes) {
      if (!TYPES.includes(d.type)) throw new AppError(`${d.numero || 'Document'} : seuls les factures, factures de tickets, tickets et BL se copient`);
      if (!STATUTS_SOURCE[d.type].includes(d.statut)) throw new AppError(`${d.numero || 'Document'} : document non finalisé ou annulé`, 409);
    }
    const lies = await liesDe(docs, session);
    if (ajoutes.length) {
      const ex = await copiesExistantes(nouveaux, ajoutes.flatMap((d) => lies.get(String(d._id)) || []), session);
      for (const m of [ex.parSource, ex.parLie]) for (const [k, c] of m) if (String(c._id) === String(copie._id)) m.delete(k);
      const refus = ajoutes.map((d) => ({ d, ...etatDe(String(d._id), (lies.get(String(d._id)) || []).filter((x) => !tous.includes(x)), ex) })).filter((x) => x.etat !== 'a_copier');
      if (refus.length) {
        throw new AppError(`Déjà copié : ${refus.map((x) => `${x.d.numero} (${x.etat === 'copie' ? 'copie' : 'lié à la copie'} ${x.copie.numero})`).join(', ')}`, 409, 'DEJA_COPIE');
      }
    }
    const choisis = new Set(tous);
    const doublons = docs.filter((d) => (lies.get(String(d._id)) || []).some((x) => choisis.has(x)));
    if (doublons.length) {
      throw new AppError(`Même vente deux fois dans la copie : ${doublons.map((d) => d.numero).join(', ')} (gardez la facture OU ses tickets / son BL)`, 409, 'DEJA_COPIE');
    }
    if (new Set(docs.map((d) => d.prixSaisis || 'TTC')).size > 1) throw new AppError('Documents saisis en HT et en TTC mélangés : ils ne vont pas dans la même copie');

    // Client de la copie : choisi (client), sinon celui de la copie ; jamais à la place d'un autre client nommé
    const cleClient = (d) => String(d.client?._id || d.client);
    const nommes = [...new Set(docs.filter((d) => !anonyme(d.client)).map(cleClient))];
    let clientCopie = null;
    if (client) {
      clientCopie = await ws(Client.findById(oid(client)).lean(), session);
      if (!clientCopie) throw new AppError('Client introuvable', 404);
    } else if (client === undefined && copie.client) {
      const c = await ws(Client.findById(copie.client).lean(), session);
      if (c && !anonyme(c)) clientCopie = c;
    }
    if (clientCopie) {
      const autres = docs.filter((d) => !anonyme(d.client) && cleClient(d) !== String(clientCopie._id));
      if (autres.length) throw new AppError(`${autres.map((d) => `${d.numero} (${d.client?.nom || d.clientSnapshot?.nom || 'client'})`).join(', ')} : vente d'un autre client, elle ne peut pas être mise au nom de ${clientCopie.nom}`, 400, 'AUTRE_CLIENT');
    } else if (nommes.length > 1) {
      throw new AppError('Ventes de clients différents dans la même copie : gardez un seul client (les ventes « Client comptoir » peuvent s\'y ajouter)', 400, 'AUTRE_CLIENT');
    }
    if (!clientCopie && nommes.length === 1) clientCopie = docs.find((d) => !anonyme(d.client)).client;

    const parDate = [...docs].sort((a, c) => new Date(a.date) - new Date(c.date) || String(a.numero).localeCompare(String(c.numero)));
    const stocks = parDate.flatMap((d) => (d.lignes || []).map((l) => l.stock)).filter(Boolean);
    const refs = stocks.length ? await ws(Stock.find({ _id: { $in: stocks } }).select('reference code').lean(), session) : [];
    const refDe = new Map(refs.map((x) => [String(x._id), x.reference || x.code || '']));
    const c = contenu(parDate, refDe, vendeurParDefaut, clientCopie);
    const gIds = parDate.map((d) => String(d._id));
    const maj = await CopieInterne.findOneAndUpdate({ _id: copie._id }, {
      $set: {
        ...c,
        sourceIds: gIds,
        sources: parDate.map((d) => ({ document: d._id, type: d.type, numero: d.numero, date: d.date, netAPayer: d.netAPayer })),
        liesIds: [...new Set(parDate.flatMap((d) => lies.get(String(d._id)) || []))].filter((x) => !gIds.includes(x)),
      },
    }, so(session, { new: true })).lean();
    return maj;
  });
};

/** DELETE (admin) : la vente redevient « à copier » ; le numéro n'est pas réutilisé. */
const supprimer = async (id) => {
  const c = await CopieInterne.findOneAndDelete({ _id: oid(id) }).lean();
  if (!c) throw new AppError('Copie introuvable', 404);
  return c;
};

module.exports = { aCopier, creer, creerManuelle, modifier, lister, lire, supprimer, liesDe, STATUTS_SOURCE };
