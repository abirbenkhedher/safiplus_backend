const mongoose = require('mongoose');
const DocumentVente = require('../models/DocumentVente');
const Reglement = require('../models/Reglement');
const Reparation = require('../models/Reparation');
const Client = require('../models/Client');
const Stock = require('../models/Stock');
const Status = require('../models/Status');
const Boutique = require('../models/Boutique');
const Counter = require('../models/Counter');
const User = require('../models/User');
const valorisation = require('./valorisationService');
const commissionService = require('./commissionService');
const { getParametres, requireBoutiqueId } = require('./atelierService');
const { withTransaction, so } = require('./transaction');
const { toM, fromM, round3 } = require('../utils/money');
const { prixTotalReparation, doitEtreCloturee } = require('../utils/statutReparation');
const { AppError } = require('../utils/appError');
const promotionService = require('./promotionService');
const logger = require('../config/logger');

// ============================================================
// ✅ GESTION COMMERCIALE — documents de vente et règlements
// ============================================================

const sameId = (a, b) => a && b && String(a) === String(b);
const ACTIFS = ['brouillon', 'valide'];
// Documents qui portent un montant dû (règlements, avoirs, soldes)
const PAYABLES = ['FACTURE', 'TICKET'];

/** Numéro suivant, dans la transaction (pas de trou si elle est annulée). */
const nextSeq = async (key, session) => {
  const doc = await Counter.findOneAndUpdate(
    { _id: key }, { $inc: { seq: 1 } }, so(session, { new: true, upsert: true })
  );
  return doc.seq;
};

const numeroDocument = async (doc, session) => {
  const year = new Date(doc.date || Date.now()).getFullYear();
  // ✅ Bon de retour : numérotation propre (BR-AAAA-0001), distincte des avoirs
  const retour = doc.type === 'AVOIR' && doc.nature === 'retour';
  const prefix = retour ? 'BR' : DocumentVente.PREFIXES[doc.type];
  // ✅ §2.5 Facture de tickets : MÊME série que les factures (unique et chronologique)
  const serie = retour ? 'RETOUR' : doc.type === 'FACTURE_TICKETS' ? 'FACTURE' : doc.type;
  const seq = await nextSeq(`vente:${serie}:${doc.boutique}:${year}`, session);
  return `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
};

const numeroReglement = async (boutique, date, session) => {
  const year = new Date(date || Date.now()).getFullYear();
  const seq = await nextSeq(`reglement:${boutique}:${year}`, session);
  return `RG-${year}-${String(seq).padStart(4, '0')}`;
};

const withSession = (q, session) => (session ? q.session(session) : q);

// ------------------------------------------------------------
// Lignes
// ------------------------------------------------------------
const nomOf = (x) => (x && typeof x === 'object' ? x.nom || x.label || '' : '');

const designationReparation = (r) => {
  const appareil = [nomOf(r.marque), nomOf(r.modele)].filter(Boolean).join(' ');
  const pannes = (r.panneType || []).join(', ');
  return `Réparation ${r.numero || ''}${appareil ? ` — ${appareil}` : ''}${pannes ? ` (${pannes})` : ''}`.trim();
};

const designationStock = (st) => Stock.nomDe(st);

const num = (v, def = 0) => (v === undefined || v === null || v === '' ? def : Number(v));

// ✅ Commerce : prix saisis TTC par défaut (réglage commerce.prixTTC), indépendant du
//    réglage atelier prixTTC (réparations, commissions). Prix des articles : stockés
//    dans la base atelier → convertis vers la base du document.
const prixCommerceTTC = (params) => params.commerce?.prixTTC !== false;
const baseCommerce = (params) => (prixCommerceTTC(params) ? 'TTC' : 'HT');
const versBaseDocument = (prix, params, prixSaisis, tva) => {
  const p = Number(prix) || 0;
  const sourceTTC = params.prixTTC !== false; // base atelier (articles, réparations)
  const cibleTTC = prixSaisis !== 'HT';
  if (sourceTTC === cibleTTC || !tva) return p;
  return round3(cibleTTC ? p * (1 + tva / 100) : p / (1 + tva / 100));
};
const prixArticle = (st, params, prixSaisis, tva) => versBaseDocument(Stock.prixVenteDe(st), params, prixSaisis, tva);

/**
 * Normalise les lignes reçues du client.
 * Les lignes « article » doivent appartenir à la boutique ; les lignes
 * « réparation » au même client et à la même boutique.
 */
const buildLignes = async (raw, { boutique, client, params, type, nature = null, origines = {}, prixSaisis = baseCommerce(params), date = new Date() }) => {
  if (!Array.isArray(raw)) throw new AppError('Lignes invalides');
  const tvaDefaut = Number(params.tauxTVA) || 0;
  const coutsBL = origines.coutsBL || new Map();         // `${blId}:${stockId}` → coût (stock déjà sorti)
  const coutsFacture = origines.coutsFacture || new Map(); // avoir : stockId → coût figé de la facture
  const lignesOrigine = origines.lignesOrigine || new Set(); // _id des lignes des documents d'origine
  // ✅ Prix de gros : client « revendeur » (lu une seule fois, seulement si une ligne article le demande)
  let revendeur;
  const estRevendeur = async () => {
    if (revendeur === undefined) {
      revendeur = type !== 'AVOIR' && !!client && mongoose.isValidObjectId(client)
        && !!(await Client.findById(client).select('revendeur').lean())?.revendeur;
    }
    return revendeur;
  };
  const out = [];
  for (const l of raw) {
    const quantite = num(l.quantite, 1);
    if (!(quantite > 0)) throw new AppError('Quantité invalide sur une ligne');
    const remisePct = num(l.remisePct, 0);
    if (!(remisePct >= 0 && remisePct <= 100)) throw new AppError('Remise invalide (0 à 100 %)');
    const remiseType = l.remiseType === 'montant' ? 'montant' : 'pct';
    const remiseMontant = remiseType === 'montant' ? num(l.remiseMontant, 0) : 0;
    if (!(remiseMontant >= 0)) throw new AppError('Remise en montant invalide');
    const tauxTVA = num(l.tauxTVA, tvaDefaut);
    if (!(tauxTVA >= 0 && tauxTVA <= 100)) throw new AppError('Taux de TVA invalide');
    // Jamais pris du client : « stock déjà sorti » et coût viennent du BL / de la facture d'origine
    const cleBL = l.origineDocument && l.stock ? `${l.origineDocument}:${l.stock}` : null;
    const depuisBL = !!cleBL && coutsBL.has(cleBL);
    const base = {
      quantite, remisePct: remiseType === 'pct' ? remisePct : 0, remiseType, remiseMontant, tauxTVA,
      // ✅ Bon de retour : la marchandise revient en stock ; avoir : jamais (l'argent seul sort)
      retourStock: type === 'AVOIR' && nature === 'retour',
      stockSorti: depuisBL,
      coutUnitaire: depuisBL ? coutsBL.get(cleBL) : type === 'AVOIR' && l.stock ? coutsFacture.get(String(l.stock)) ?? null : null,
      origineDocument: depuisBL ? l.origineDocument : null,
      // Lien vers la ligne d'origine : seulement une ligne d'un des documents d'origine
      ligneOrigine: l.ligneOrigine && lignesOrigine.has(String(l.ligneOrigine)) ? l.ligneOrigine : null,
      mouvementStock: null,
    };

    if (l.type === 'reparation' || l.reparation) {
      if (!mongoose.isValidObjectId(l.reparation)) throw new AppError('Réparation invalide sur une ligne');
      const r = await Reparation.findOne({ _id: l.reparation, isDeleted: { $ne: true } })
        .populate('marque modele', 'nom').lean({ virtuals: false });
      if (!r) throw new AppError('Réparation introuvable');
      if (!sameId(r.boutique, boutique)) throw new AppError(`Réparation ${r.numero} : autre boutique`);
      if (!sameId(r.client, client)) throw new AppError(`Réparation ${r.numero} : autre client`);
      out.push({
        ...base, retourStock: false, type: 'reparation', reparation: r._id, stock: null, code: r.numero || '',
        designation: String(l.designation || '').trim() || designationReparation(r),
        quantite: 1, unite: '',
        prixUnitaire: num(l.prixUnitaire, versBaseDocument(prixTotalReparation(r), params, prixSaisis, base.tauxTVA)),
      });
      continue;
    }

    if (l.type === 'article' || l.stock) {
      if (!mongoose.isValidObjectId(l.stock)) throw new AppError('Article invalide sur une ligne');
      const st = await Stock.findById(l.stock).populate('typeArticle marque modele qualite', 'nom').lean();
      if (!st) throw new AppError('Article introuvable');
      if (!sameId(st.boutique, boutique)) throw new AppError("Article d'une autre boutique");
      // ✅ Une pièce de réparation ne se vend pas seule (sauf usage « les deux »)
      if (type !== 'AVOIR' && !depuisBL && !Stock.utilisablePour(st, 'vente')) {
        throw new AppError(`« ${designationStock(st)} » est une pièce de réparation : changez son usage en « Produit de vente » ou « Les deux » pour la vendre`, 400, 'USAGE_ARTICLE');
      }
      if (!Number.isInteger(quantite)) throw new AppError('La quantité d\'un article doit être un nombre entier');
      const sansTVA = l.tauxTVA === undefined || l.tauxTVA === null || l.tauxTVA === '';
      const tvaLigne = sansTVA && st.tauxTVA !== null && st.tauxTVA !== undefined ? st.tauxTVA : base.tauxTVA;
      // ✅ Prix promotionnel : promotion en cours à la date du document (ou déjà portée par la ligne)
      const promo = type !== 'AVOIR' ? await promotionService.promoDeLigne(st, l, date) : null;
      const prixPromoDoc = promo ? versBaseDocument(promotionService.prixPromo(promo, st), params, prixSaisis, tvaLigne) : null;
      // ✅ Prix de gros (client revendeur) ; avec une promo en même temps : le plus bas des deux
      const avecGros = st.prixGros !== null && st.prixGros !== undefined && await estRevendeur();
      const prixGrosDoc = avecGros ? versBaseDocument(st.prixGros, params, prixSaisis, tvaLigne) : null;
      const normal = prixArticle(st, params, prixSaisis, tvaLigne);
      const candidats = [prixPromoDoc, prixGrosDoc].filter((p) => p !== null);
      const prixUnitaire = num(l.prixUnitaire, candidats.length ? Math.min(...candidats) : normal);
      if (!(prixUnitaire >= 0)) throw new AppError('Prix unitaire invalide');
      // La ligne est « en promo » seulement si elle est vendue au prix promo (prix changé à la main = pas de promo)
      const enPromo = promo && Math.abs(prixUnitaire - prixPromoDoc) < 0.0005;
      const enGros = !enPromo && prixGrosDoc !== null && (Math.abs(prixUnitaire - prixGrosDoc) < 0.0005 || l.tarifGros === true);
      const garde = (enPromo && l.promotion && sameId(l.promotion, promo._id)) || (enGros && l.tarifGros === true);
      out.push({
        ...base,
        promotion: enPromo ? promo._id : null,
        tarifGros: !!enGros,
        prixNormal: enPromo || enGros ? (garde && num(l.prixNormal, null) !== null ? num(l.prixNormal, null) : normal) : null,
        // TVA propre à l'article si la ligne n'en précise pas
        tauxTVA: tvaLigne,
        type: 'article', stock: st._id, reparation: null, code: st.code || '',
        designation: String(l.designation || '').trim() || designationStock(st),
        unite: st.unite || '', prixUnitaire,
      });
      continue;
    }

    const designation = String(l.designation || '').trim();
    if (!designation) throw new AppError('Désignation obligatoire pour une ligne libre');
    const prixUnitaire = num(l.prixUnitaire, NaN);
    if (!(prixUnitaire >= 0)) throw new AppError('Prix unitaire invalide');
    out.push({
      ...base, type: 'libre', stock: null, reparation: null, code: String(l.code || '').trim(),
      designation, unite: String(l.unite || '').trim(), prixUnitaire, retourStock: false,
    });
  }
  return out;
};

// ------------------------------------------------------------
// Paiement d'une facture (calcul « en direct »)
// ------------------------------------------------------------
/**
 * Pour des factures validées : réglé = acomptes (réparations liées) + règlements directs.
 * Renvoie Map(id → { du, regle, reste, credit, etat }).
 */
const infosPaiementMany = async (docs, session = null) => {
  const res = new Map();
  const factures = docs.filter((d) => PAYABLES.includes(d.type));
  const repIds = [...new Set(factures.flatMap((d) => (d.reparations || []).map(String)))];
  const acomptes = new Map();
  if (repIds.length) {
    const reps = await withSession(Reparation.find({ _id: { $in: repIds } }).select('acompte').lean(), session);
    reps.forEach((r) => acomptes.set(String(r._id), toM(r.acompte)));
  }
  for (const d of factures) {
    const duM = toM(d.netAPayer) - toM(d.montantAvoirs);
    const regleM = toM(d.montantRegleDirect) + (d.reparations || []).reduce((s, id) => s + (acomptes.get(String(id)) || 0), 0);
    const resteM = Math.max(0, duM - regleM);
    res.set(String(d._id), {
      du: fromM(duM),
      regle: fromM(regleM),
      reste: fromM(resteM),
      credit: fromM(Math.max(0, regleM - duM)),
      etat: d.statut !== 'valide' ? null : resteM === 0 ? 'paye' : regleM > 0 ? 'partiel' : 'non_paye',
    });
  }
  return res;
};

const infosPaiement = async (doc, session = null) => (await infosPaiementMany([doc], session)).get(String(doc._id));

/**
 * ✅ Date de règlement complet (regleLe) des factures / tickets, et de leurs avoirs.
 * Soldé (reste 0) → garde la date déjà connue, sinon maintenant ; plus soldé → null.
 * Avoir : compte dans le « clôturé » quand sa facture est soldée, au plus tôt à sa propre date.
 */
const majRegleLe = async (ids, session = null) => {
  const uniq = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!uniq.length) return;
  const docs = await withSession(DocumentVente.find({ _id: { $in: uniq }, type: { $in: PAYABLES } })
    .select('type statut netAPayer montantAvoirs montantRegleDirect reparations regleLe date').lean(), session);
  const infos = await infosPaiementMany(docs, session);
  const maintenant = new Date();
  for (const d of docs) {
    const i = infos.get(String(d._id));
    const solde = d.statut === 'valide' && i && toM(i.reste) === 0;
    const val = solde ? (d.regleLe || maintenant) : null;
    if (String(val) !== String(d.regleLe || null)) {
      await DocumentVente.updateOne({ _id: d._id }, { $set: { regleLe: val } }, so(session));
    }
    const avoirs = await withSession(DocumentVente.find({ factureOrigine: d._id, type: 'AVOIR', statut: 'valide' }).select('date regleLe').lean(), session);
    for (const a of avoirs) {
      const v = val ? (a.regleLe || new Date(Math.max(new Date(a.date).getTime(), new Date(val).getTime()))) : null;
      if (String(v) !== String(a.regleLe || null)) await DocumentVente.updateOne({ _id: a._id }, { $set: { regleLe: v } }, so(session));
    }
  }
};

/** Commercial d'une vente : utilisateur de la société (vide → défaut). */
const verifierCommercial = async (id, defaut = null) => {
  if (!id) return defaut || null;
  if (!mongoose.isValidObjectId(id)) throw new AppError('Commercial invalide');
  const org = require('../config/tenantContext').getTenant()?.organisation;
  const u = await User.findOne({ _id: id, ...(org ? { organisation: org } : {}) }).select('_id').lean();
  if (!u) throw new AppError('Commercial introuvable');
  return u._id;
};

/**
 * ✅ Changer le commercial d'une vente (même validée) : les commissions suivent au prochain calcul.
 * Les avoirs de la facture suivent le même commercial.
 */
const changerCommercial = async (id, commercialId) => {
  const doc = await DocumentVente.findOne({ _id: id, isDeleted: false });
  if (!doc) throw new AppError('Document introuvable', 404);
  if (doc.type === 'AVOIR') throw new AppError("Le commercial d'un avoir est celui de sa facture");
  const ancien = doc.commercial;
  doc.commercial = await verifierCommercial(commercialId, doc.createdBy);
  await DocumentVente.updateOne({ _id: doc._id }, { $set: { commercial: doc.commercial } });
  if (PAYABLES.includes(doc.type)) {
    await DocumentVente.updateMany({ factureOrigine: doc._id, type: 'AVOIR' }, { $set: { commercial: doc.commercial } });
  }
  return { doc, ancien };
};

// ------------------------------------------------------------
// Réparations : report d'un montant sur l'acompte (+ clôture auto)
// ------------------------------------------------------------
const majPaymentType = (rep) => {
  const prix = prixTotalReparation(rep);
  const a = Number(rep.acompte) || 0;
  rep.paymentType = a <= 0 ? 'unpaid' : prix > 0 && a >= prix ? 'paid' : 'partial';
};

/** delta > 0 : encaissement ; delta < 0 : annulation. Retourne true si la réparation vient d'être clôturée. */
const ajusterAcompte = async (repId, deltaM, { session, userId }) => {
  const rep = await withSession(Reparation.findById(repId), session);
  if (!rep) return { applique: 0, cloturee: false };
  const prixM = toM(prixTotalReparation(rep));
  const avantM = toM(rep.acompte);
  const apresM = Math.min(prixM, Math.max(0, avantM + deltaM));
  if (apresM === avantM) return { applique: 0, cloturee: false };
  rep.acompte = fromM(apresM);
  majPaymentType(rep);
  rep.modifications.push({ field: 'acompte', oldValue: fromM(avantM), newValue: rep.acompte, modifiedBy: userId, modifiedAt: new Date(), source: 'reglement' });
  let cloturee = false;
  if (!rep.dateCloture && deltaM > 0) {
    const st = rep.status ? await withSession(Status.findById(rep.status).select('label').lean(), session) : null;
    if (doitEtreCloturee(rep, st?.label)) {
      rep.dateCloture = new Date();
      rep.modifications.push({ field: 'dateCloture', oldValue: null, newValue: rep.dateCloture, modifiedBy: userId, modifiedAt: new Date() });
      cloturee = true;
    }
  } else if (rep.dateCloture && deltaM < 0 && toM(prixTotalReparation(rep)) - apresM > 0) {
    // Acompte annulé → le reste n'est plus 0 : la réparation n'est plus clôturée
    rep.modifications.push({ field: 'dateCloture', oldValue: rep.dateCloture, newValue: null, modifiedBy: userId, modifiedAt: new Date(), comment: 'Déclôture automatique (reste à payer > 0)' });
    rep.dateCloture = null;
    cloturee = true; // changement de clôture → commissions à recalculer
  }
  await rep.save(so(session));
  return { applique: apresM - avantM, cloturee };
};

const syncCommissions = (repIds, userId) => {
  for (const id of new Set(repIds.map(String))) commissionService.syncReparationSafe(id, userId);
};

// ------------------------------------------------------------
// Création / modification des brouillons
// ------------------------------------------------------------
const verifierClient = async (clientId) => {
  if (!mongoose.isValidObjectId(clientId)) throw new AppError('Client invalide');
  const c = await Client.findById(clientId).lean();
  if (!c) throw new AppError('Client introuvable');
  return c;
};

const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + Number(n || 0)); return x; };

/** Réparation déjà portée par une facture validée (non entièrement annulée par avoir). */
const factureActiveDeReparation = async (repId, exclude = null, session = null) => {
  const q = { type: 'FACTURE', statut: 'valide', isDeleted: false, reparations: repId };
  if (exclude) q._id = { $ne: exclude };
  const list = await withSession(DocumentVente.find(q).select('numero netAPayer montantAvoirs').lean(), session);
  return list.find((f) => toM(f.montantAvoirs) < toM(f.netAPayer)) || null;
};

/** Coûts connus côté serveur : lignes des BL d'origine, lignes de la facture d'un avoir. */
const contexteOrigines = async (doc) => {
  const coutsBL = new Map();
  const coutsFacture = new Map();
  const lignesOrigine = new Set();
  if (doc.origines?.length) {
    const srcs = await DocumentVente.find({ _id: { $in: doc.origines } }).select('type lignes').lean();
    srcs.forEach((src) => src.lignes.forEach((l) => {
      lignesOrigine.add(String(l._id));
      if (src.type === 'BL' && l.stock && l.stockSorti) coutsBL.set(`${src._id}:${l.stock}`, l.coutUnitaire ?? null);
    }));
  }
  if (doc.type === 'AVOIR' && doc.factureOrigine) {
    const f = await DocumentVente.findById(doc.factureOrigine).select('lignes').lean();
    (f?.lignes || []).forEach((l) => { if (l.stock) coutsFacture.set(String(l.stock), l.coutUnitaire ?? null); });
  }
  return { coutsBL, coutsFacture, lignesOrigine };
};

const appliquerChamps = async (doc, body, params, { creation }) => {
  if (body.client !== undefined || creation) {
    await verifierClient(body.client ?? doc.client);
    if (body.client !== undefined) doc.client = body.client;
  }
  if (body.prixSaisis !== undefined) {
    if (!['HT', 'TTC'].includes(body.prixSaisis)) throw new AppError('Prix saisis : HT ou TTC');
    doc.prixSaisis = body.prixSaisis;
  } else if (creation) {
    doc.prixSaisis = baseCommerce(params);
  }
  if (body.date !== undefined) doc.date = body.date ? new Date(body.date) : new Date();
  if (body.commercial !== undefined) doc.commercial = await verifierCommercial(body.commercial, doc.createdBy);
  if (body.dateEcheance !== undefined) doc.dateEcheance = body.dateEcheance ? new Date(body.dateEcheance) : null;
  if (body.dateValidite !== undefined) doc.dateValidite = body.dateValidite ? new Date(body.dateValidite) : null;
  if (body.appliquerTimbre !== undefined) doc.appliquerTimbre = !!body.appliquerTimbre;
  // ✅ Remise globale (% ou montant)
  if (body.remiseGlobaleType !== undefined) doc.remiseGlobaleType = body.remiseGlobaleType === 'montant' ? 'montant' : 'pct';
  if (body.remiseGlobaleValeur !== undefined) {
    const v = num(body.remiseGlobaleValeur, 0);
    if (!(v >= 0) || (doc.remiseGlobaleType !== 'montant' && v > 100)) throw new AppError('Remise globale invalide');
    doc.remiseGlobaleValeur = v;
  }
  // ✅ Mode de paiement prévu (BL, facture…) : espèces, chèque, traite…
  if (body.modePaiement !== undefined) {
    const m = body.modePaiement || null;
    if (m && !Reglement.MODES.includes(m)) throw new AppError('Mode de paiement invalide');
    doc.modePaiement = m;
  }
  ['conditionsPaiement', 'observation'].forEach((k) => { if (body[k] !== undefined) doc[k] = String(body[k] || ''); });
  if (body.lignes !== undefined) {
    doc.lignes = await buildLignes(body.lignes, {
      boutique: doc.boutique, client: doc.client, params, type: doc.type, nature: doc.nature, origines: await contexteOrigines(doc), prixSaisis: doc.prixSaisis, date: doc.date || new Date(),
    });
  }
  const c = params.commerce || {};
  doc.timbreFiscal = doc.type === 'FACTURE' ? round3(c.timbreFiscal ?? 1) : 0;
  if (creation) {
    if (doc.type === 'DEVIS' && !doc.dateValidite && c.validiteDevisJours) doc.dateValidite = addDays(doc.date, c.validiteDevisJours);
    if (doc.type === 'FACTURE' && !doc.dateEcheance) doc.dateEcheance = addDays(doc.date, c.delaiPaiementJours || 0);
  }
  doc.reparations = [...new Set(doc.lignes.filter((l) => l.reparation).map((l) => String(l.reparation)))];
  // ✅ Transformation partielle : jamais plus que le reste (brouillons des autres dérivés compris)
  if (body.lignes !== undefined) await verifierRestes(doc);
  // ✅ Contrôles des remises : jamais plus que le montant
  for (const l of doc.lignes) {
    const brut = Math.round(toM(l.prixUnitaire) * Number(l.quantite));
    if (l.remiseType === 'montant' && toM(l.remiseMontant) > brut) {
      throw new AppError(`« ${l.designation} » : remise (${l.remiseMontant}) supérieure au montant de la ligne (${fromM(brut)})`);
    }
  }
  if (doc.remiseGlobaleType === 'montant') {
    const somme = doc.lignes.reduce((s, l) => s + DocumentVente.netLigneM(l), 0);
    if (toM(doc.remiseGlobaleValeur) > somme) throw new AppError(`Remise globale (${doc.remiseGlobaleValeur}) supérieure au total (${fromM(somme)})`);
  }
};

const creerBrouillon = async (body, userId) => {
  const type = body.type;
  if (!DocumentVente.TYPES.includes(type)) throw new AppError('Type de document invalide');
  if (type === 'AVOIR') throw new AppError("Un avoir se crée depuis une facture validée");
  if (type === 'TICKET') throw new AppError('Un ticket se crée depuis la vente comptoir');
  if (type === 'FACTURE_TICKETS') throw new AppError('Une facture de tickets se crée depuis « Facturer des tickets »');
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  const doc = new DocumentVente({ type, boutique, createdBy: userId, client: body.client });
  await appliquerChamps(doc, body, params, { creation: true });
  await doc.save();
  return doc;
};

const chargerBrouillon = async (id) => {
  const doc = await DocumentVente.findOne({ _id: id, isDeleted: false });
  if (!doc) throw new AppError('Document introuvable', 404);
  if (doc.statut !== 'brouillon') {
    throw new AppError(
      doc.type === 'FACTURE' ? 'Facture validée : modification impossible (faites un avoir).' : 'Document validé : modification impossible.',
      409, 'DOCUMENT_VALIDE'
    );
  }
  return doc;
};

const modifierBrouillon = async (id, body) => {
  const doc = await chargerBrouillon(id);
  const params = await getParametres(doc.boutique);
  // Le client d'un avoir est celui de la facture d'origine
  if (doc.type === 'AVOIR') delete body.client;
  await appliquerChamps(doc, body, params, { creation: false });
  await doc.save();
  return doc;
};

const supprimerBrouillon = async (id) => {
  const doc = await chargerBrouillon(id);
  doc.isDeleted = true;
  await doc.save();
  return doc;
};

// ------------------------------------------------------------
// Conversion : devis → BL/facture, BL → facture, réparations → facture, facture → avoir
// ------------------------------------------------------------
// ------------------------------------------------------------
// ✅ Transformations partielles
//   Chaque ligne d'un document dérivé pointe sa ligne d'origine (ligneOrigine).
//   Reste d'une ligne = quantité d'origine − quantités des dérivés actifs.
//   Un ancien dérivé (sans suiviLignes) reprend tout son document d'origine.
// ------------------------------------------------------------
const Q = (x) => Math.round(Number(x || 0) * 1000); // quantités au millième (entiers)

/** Quantités reprises par les dérivés de `src`, par _id de ligne d'origine. */
const quantitesReprises = async (src, { statuts = ACTIFS, exclure = null, session = null } = {}) => {
  const q = { origines: src._id, statut: { $in: statuts }, isDeleted: false };
  if (exclure) q._id = { $ne: exclure };
  const enfants = await withSession(
    DocumentVente.find(q).select('type numero statut suiviLignes lignes.ligneOrigine lignes.quantite').lean(), session
  );
  const pris = new Map(); // ligne d'origine → quantité (millièmes)
  let complet = null;     // ancien dérivé : tout le document est repris
  for (const e of enfants) {
    if (!e.suiviLignes) { complet = complet || e; continue; }
    for (const l of e.lignes) {
      if (l.ligneOrigine) pris.set(String(l.ligneOrigine), (pris.get(String(l.ligneOrigine)) || 0) + Q(l.quantite));
    }
  }
  return { pris, complet, enfants };
};

/** Reste à reprendre de chaque ligne de `src` (millièmes) ; null si un ancien dérivé a tout repris. */
const restesLignes = async (src, opts) => {
  const { pris, complet } = await quantitesReprises(src, opts);
  if (complet) return { restes: null, complet };
  const restes = new Map(src.lignes.map((l) => [String(l._id), Math.max(0, Q(l.quantite) - (pris.get(String(l._id)) || 0))]));
  return { restes, complet: null };
};

const motReste = (type) => (type === 'BL' ? 'reste à livrer' : type === 'FACTURE' ? 'reste à facturer' : 'quantité restante');

/**
 * Contrôle « jamais plus que le reste » des lignes de `doc` (dérivé suivi ligne à ligne).
 * À l'enregistrement : brouillons + validés des autres dérivés ; à la validation : validés seulement.
 */
const verifierRestes = async (doc, { statuts = ACTIFS, session = null } = {}) => {
  if (!doc.suiviLignes || !doc.origines?.length) return;
  const demande = new Map();
  doc.lignes.forEach((l) => {
    if (l.ligneOrigine) demande.set(String(l.ligneOrigine), (demande.get(String(l.ligneOrigine)) || 0) + Q(l.quantite));
  });
  if (!demande.size) return;
  const srcs = await withSession(DocumentVente.find({ _id: { $in: doc.origines }, isDeleted: false }), session);
  for (const src of srcs) {
    if (['annule', 'brouillon'].includes(src.statut)) {
      throw new AppError(`${src.type} ${src.numero || ''} : document d'origine ${src.statut === 'annule' ? 'annulé' : 'non finalisé'}`, 409);
    }
    const { restes, complet } = await restesLignes(src, { statuts, exclure: doc._id, session });
    for (const l of src.lignes) {
      const d = demande.get(String(l._id));
      if (!d) continue;
      if (complet) throw new AppError(`Déjà transformé : ${complet.type} ${complet.numero || '(brouillon)'}`, 409, 'DEJA_TRANSFORME');
      const reste = restes.get(String(l._id));
      if (d > reste) {
        throw new AppError(
          `« ${l.designation} » : ${d / 1000} demandé(s), ${motReste(doc.type)} ${reste / 1000} sur ${l.quantite} (${src.type} ${src.numero || ''})`,
          409, 'RESTE_DEPASSE'
        );
      }
    }
  }
};

/**
 * Recalcule l'état des documents d'origine après validation / annulation d'un dérivé :
 * tout repris → « transformé » ; sinon reste « finalisé » (ou « accepté ») avec transformePartiel.
 */
const majAvancement = async (ids, session) => {
  for (const id of ids || []) {
    const src = await withSession(DocumentVente.findOne({ _id: id, isDeleted: false }), session);
    if (!src || !['valide', 'accepte', 'transforme'].includes(src.statut)) continue;
    const { restes, complet } = await restesLignes(src, { statuts: ['valide'], session });
    const toutRepris = !!complet || [...restes.values()].every((r) => r === 0);
    const partiel = !complet && src.lignes.some((l) => restes.get(String(l._id)) < Q(l.quantite));
    let statut = src.statut;
    if (toutRepris || src.soldeLe) statut = 'transforme';
    else if (src.statut === 'transforme') statut = src.type === 'DEVIS' ? 'accepte' : 'valide';
    await DocumentVente.updateOne(
      { _id: src._id },
      { $set: { statut, transformePartiel: partiel && !toutRepris } },
      so(session)
    );
  }
};

/** Copie des lignes d'origine ; `restes` (millièmes) limite chaque ligne à ce qui n'est pas encore repris. */
const copieLignes = (src, restes = null) => src.lignes.flatMap((l) => {
  const reste = restes ? restes.get(String(l._id)) : Q(l.quantite);
  if (!(reste > 0)) return [];
  const quantite = reste / 1000;
  const ratio = quantite / l.quantite;
  return [{
    type: l.type, stock: l.stock, reparation: l.reparation, code: l.code, designation: l.designation,
    quantite, unite: l.unite, prixUnitaire: l.prixUnitaire, remisePct: l.remisePct, tauxTVA: l.tauxTVA,
    remiseType: l.remiseType || 'pct',
    // Remise en montant : au prorata de la quantité reprise
    remiseMontant: l.remiseType === 'montant' ? round3((l.remiseMontant || 0) * ratio) : (l.remiseMontant || 0),
    // Lignes d'un BL : stock déjà sorti
    stockSorti: src.type === 'BL' && l.stockSorti, coutUnitaire: l.coutUnitaire,
    origineDocument: src.type === 'BL' ? src._id : null,
    ligneOrigine: l._id,
    promotion: l.promotion || null, prixNormal: l.prixNormal ?? null, tarifGros: !!l.tarifGros, // ✅ prix promo / gros du devis / BL conservé
  }];
});

// ✅ Bon de commande client : devis → BC → BL / facture
const TRANSFORMATIONS = { DEVIS: ['BC', 'BL', 'FACTURE'], BC: ['BL', 'FACTURE'], BL: ['FACTURE'] };

/** Vérifie la transformation et retourne le reste de chaque ligne (millièmes). */
const assertSourceTransformable = async (src, typeCible) => {
  if (!(TRANSFORMATIONS[src.type] || []).includes(typeCible)) {
    throw new AppError(`Transformation ${src.type} → ${typeCible} impossible`);
  }
  if (!['valide', 'accepte'].includes(src.statut)) {
    throw new AppError(`Le document ${src.numero || ''} doit être validé (statut actuel : ${src.statut})`, 409);
  }
  const { restes, complet } = await restesLignes(src, { statuts: ACTIFS });
  if (complet) throw new AppError(`Déjà transformé : ${complet.type} ${complet.numero || '(brouillon)'}`, 409, 'DEJA_TRANSFORME');
  if ([...restes.values()].every((r) => r === 0)) {
    const { enfants } = await quantitesReprises(src, { statuts: ACTIFS });
    const liste = enfants.map((e) => `${e.type} ${e.numero || '(brouillon)'}`).join(', ');
    throw new AppError(`Déjà transformé : tout est repris (${liste})`, 409, 'DEJA_TRANSFORME');
  }
  return restes;
};

const transformer = async (id, typeCible, userId) => {
  const src = await DocumentVente.findOne({ _id: id, isDeleted: false });
  if (!src) throw new AppError('Document introuvable', 404);
  const restes = await assertSourceTransformable(src, typeCible);
  const params = await getParametres(src.boutique);
  const lignes = copieLignes(src, restes);
  const partiel = src.lignes.some((l) => restes.get(String(l._id)) !== Q(l.quantite));
  // Remise globale en montant : au prorata de ce qui est repris
  let remiseGlobaleValeur = src.remiseGlobaleValeur || 0;
  if (partiel && src.remiseGlobaleType === 'montant' && remiseGlobaleValeur > 0) {
    const total = src.lignes.reduce((s, l) => s + DocumentVente.netLigneM(l), 0);
    const repris = lignes.reduce((s, l) => s + DocumentVente.netLigneM(l), 0);
    remiseGlobaleValeur = total > 0 ? round3(remiseGlobaleValeur * (repris / total)) : 0;
  }
  const doc = new DocumentVente({
    type: typeCible, boutique: src.boutique, client: src.client, createdBy: userId, suiviLignes: true,
    commercial: src.commercial || src.createdBy,
    prixSaisis: src.prixSaisis, origines: [src._id], conditionsPaiement: src.conditionsPaiement,
    modePaiement: src.modePaiement || null, dateEcheance: src.modePaiement === 'TRAITE' ? src.dateEcheance : null,
    observation: src.observation, appliquerTimbre: src.appliquerTimbre,
    remiseGlobaleType: src.remiseGlobaleType || 'pct', remiseGlobaleValeur,
  });
  doc.lignes = lignes;
  await appliquerChamps(doc, { prixSaisis: src.prixSaisis }, params, { creation: true });
  await doc.save();
  return doc;
};

/** Facture (ou devis) groupée depuis des réparations et/ou des BL d'un même client. */
const depuis = async ({ type = 'FACTURE', client, reparations = [], bls = [] }, userId) => {
  if (!['FACTURE', 'DEVIS'].includes(type)) throw new AppError('Type invalide');
  if (!reparations.length && !bls.length) throw new AppError('Choisissez au moins une réparation ou un BL');
  if (type === 'DEVIS' && bls.length) throw new AppError('Un devis ne se crée pas depuis un BL');
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  const lignes = [];
  const origines = [];
  let commercialBl = null;
  let clientId = client || null;
  for (const id of bls) {
    const bl = await DocumentVente.findOne({ _id: id, type: 'BL', isDeleted: false });
    if (!bl) throw new AppError('BL introuvable', 404);
    const restes = await assertSourceTransformable(bl, 'FACTURE');
    clientId = clientId || bl.client;
    if (!sameId(bl.client, clientId)) throw new AppError(`BL ${bl.numero} : autre client`);
    origines.push(bl._id);
    commercialBl = commercialBl || bl.commercial || null;
    lignes.push(...copieLignes(bl, restes)); // seulement ce qui n'est pas encore facturé
  }
  for (const rid of reparations) {
    if (!clientId) {
      const r = await Reparation.findById(rid).select('client').lean();
      if (!r) throw new AppError('Réparation introuvable', 404);
      clientId = r.client;
    }
    if (type === 'FACTURE') {
      const f = await factureActiveDeReparation(rid);
      if (f) throw new AppError(`Réparation déjà facturée (${f.numero})`, 409, 'DEJA_FACTUREE');
    }
    lignes.push({ type: 'reparation', reparation: rid });
  }
  const doc = new DocumentVente({ type, boutique, client: clientId, createdBy: userId, origines, suiviLignes: true, commercial: commercialBl });
  await appliquerChamps(doc, { lignes: [] }, params, { creation: true });
  // buildLignes : réparations normalisées, lignes de BL conservées (stock déjà sorti)
  doc.lignes = await buildLignes(lignes, { boutique, client: clientId, params, type, origines: await contexteOrigines(doc), prixSaisis: doc.prixSaisis, date: doc.date || new Date() });
  doc.reparations = [...new Set(doc.lignes.filter((l) => l.reparation).map((l) => String(l.reparation)))];
  await doc.save();
  return doc;
};

/**
 * Avoir (nature « avoir ») : l'argent sort, la marchandise ne revient pas.
 * Bon de retour (nature « retour ») : articles seulement, retour en stock + l'argent sort.
 */
const creerAvoir = async (factureId, userId, nature = 'avoir') => {
  if (!['avoir', 'retour'].includes(nature)) throw new AppError('Nature invalide (avoir ou retour)');
  const f = await DocumentVente.findOne({ _id: factureId, type: { $in: PAYABLES }, isDeleted: false });
  if (!f) throw new AppError('Facture introuvable', 404);
  if (f.statut !== 'valide') throw new AppError('Seule une facture (ou un ticket) validée peut recevoir un avoir ou un retour', 409);
  if (toM(f.montantAvoirs) >= toM(f.netAPayer)) throw new AppError('Facture déjà entièrement annulée par avoir', 409);
  const retour = nature === 'retour';
  const sources = retour ? f.lignes.filter((l) => l.type === 'article' && l.stockSorti) : f.lignes;
  if (!sources.length) throw new AppError('Aucun article sorti du stock sur cette facture : faites un avoir', 409);
  const doc = new DocumentVente({
    type: 'AVOIR', nature, boutique: f.boutique, client: f.client, createdBy: userId, prixSaisis: f.prixSaisis,
    commercial: f.commercial || f.createdBy,
    factureOrigine: f._id, observation: `${retour ? 'Bon de retour' : 'Avoir'} sur ${f.numero}`,
  });
  doc.lignes = sources.map((l) => ligneAvoir(l, l.quantite, retour));
  doc.reparations = retour ? [] : f.reparations;
  await doc.save();
  return doc;
};

/**
 * ✅ Ligne d'avoir copiée d'une ligne de facture. Remises de la facture reprises en % équivalent
 *    (remise de ligne + quote-part de la remise globale), exact pour la quantité facturée et
 *    proportionnel si on la réduit.
 */
/** Prix payé TTC par unité sur une ligne vendue (remises de ligne et globale comprises). */
const prixPayeTTC = (l) => (Number(l.quantite) > 0 ? round3(Number(l.montantTTC || 0) / Number(l.quantite)) : 0);

/**
 * prixTTC (facultatif) : prix remboursé par unité, TTC, saisi par le vendeur (ex. vendu 20 au lieu de 22).
 *    Jamais plus que ce que le client a payé ; converti dans la base du document (TTC / HT), sans remise.
 */
const ligneAvoir = (l, quantite, retour, prixTTC, prixSaisis = 'TTC', etat = {}) => {
  const defectueux = !!(retour && l.type === 'article' && etat.defectueux);
  const commun = {
    type: l.type, stock: l.stock, reparation: l.reparation, code: l.code, designation: l.designation,
    quantite, unite: l.unite, tauxTVA: l.tauxTVA, retourStock: retour && l.type === 'article', coutUnitaire: l.coutUnitaire,
    defectueux, panne: defectueux ? String(etat.panne || '').trim() : '',
  };
  if (prixTTC !== undefined && prixTTC !== null && prixTTC !== '') {
    const p = Number(prixTTC);
    if (!(p > 0)) throw new AppError(`« ${l.designation} » : prix remboursé invalide`);
    const max = prixPayeTTC(l);
    if (toM(p) > toM(max)) {
      throw new AppError(`« ${l.designation} » : le prix remboursé (${p.toFixed(3)}) dépasse le prix payé par le client (${max.toFixed(3)} TTC)`, 400, 'PRIX_RETOUR_TROP_ELEVE');
    }
    const base = prixSaisis === 'TTC' ? round3(p) : round3(p / (1 + (Number(l.tauxTVA) || 0) / 100));
    return { ...commun, prixUnitaire: base, remiseType: 'pct', remisePct: 0 };
  }
  const brut = Math.round(toM(l.prixUnitaire) * Number(l.quantite));
  const final = DocumentVente.netLigneM(l) - toM(l.remiseGlobale || 0);
  const pct = brut > 0 ? Math.min(100, Math.max(0, ((brut - final) / brut) * 100)) : 0;
  return { ...commun, prixUnitaire: l.prixUnitaire, remiseType: 'pct', remisePct: pct };
};

/** Avoir (brouillon en mémoire) sur une facture, pour une sélection { l, quantite }. */
const construireAvoir = (f, sources, nature, userId) => {
  const retour = nature === 'retour';
  const doc = new DocumentVente({
    type: 'AVOIR', nature, boutique: f.boutique, client: f.client, createdBy: userId, prixSaisis: f.prixSaisis,
    commercial: f.commercial || f.createdBy,
    factureOrigine: f._id, observation: `${retour ? 'Bon de retour' : 'Avoir'} sur ${f.numero}`,
  });
  doc.lignes = sources.map((s) => ligneAvoir(s.l, s.quantite, retour, s.prix, f.prixSaisis, { defectueux: s.defectueux, panne: s.panne }));
  doc.reparations = retour ? [] : [...new Set(sources.filter((s) => s.l.reparation).map((s) => String(s.l.reparation)))];
  return doc;
};

/**
 * Crée ET valide des avoirs en une seule transaction (tout ou rien).
 * remboursement : { mode } → ce que le client avait payé lui est rendu ; absent → crédit client.
 */
const validerAvoirs = async (docs, remboursement, userId) => {
  const mode = remboursement?.mode || null;
  if (mode && !Reglement.MODES.includes(mode)) throw new AppError('Mode de remboursement invalide');
  if (mode === 'AVOIR') throw new AppError("Pour garder l'argent en crédit client, ne choisissez pas de mode de remboursement");
  const clients = await Client.find({ _id: { $in: docs.map((d) => d.client) } }).select('comptoir').lean();
  if (!mode && clients.some((c) => c.comptoir)) {
    throw new AppError('Vente au « Client comptoir » : remboursez le client (espèces…) ou choisissez son nom pour lui garder un crédit.', 400, 'REMBOURSEMENT_REQUIS');
  }
  return withTransaction(async (session) => {
    const out = [];
    for (const d of docs) {
      const b = new DocumentVente(d.toObject());
      b.isNew = true;
      await b.save(so(session));
      out.push(await validerSession(b._id, userId, session, { remboursement: mode ? { mode, reference: remboursement.reference } : undefined }));
    }
    return out;
  });
};

/**
 * ✅ Avoir / retour rapide depuis une facture (ou un ticket) : lignes choisies, créé et validé.
 * body : { nature: 'retour' | 'avoir', lignes?: [{ index, quantite, prix? (TTC / unité) }] (absent = tout), remboursement?: { mode } }
 */
const avoirRapide = async (factureId, body, userId) => {
  const nature = body.nature === 'retour' ? 'retour' : 'avoir';
  const f = await DocumentVente.findOne({ _id: factureId, type: { $in: PAYABLES }, isDeleted: false });
  if (!f) throw new AppError('Facture introuvable', 404);
  if (f.statut !== 'valide') throw new AppError('Seule une facture (ou un ticket) validée peut recevoir un avoir ou un retour', 409);
  if (toM(f.montantAvoirs) >= toM(f.netAPayer)) throw new AppError('Facture déjà entièrement annulée par avoir', 409);
  let sources;
  if (Array.isArray(body.lignes)) {
    sources = body.lignes.filter((c) => Number(c.quantite) > 0).map((c) => {
      const l = f.lignes[Number(c.index)];
      if (!l) throw new AppError('Ligne de facture invalide');
      const quantite = Number(c.quantite);
      if (quantite > l.quantite) throw new AppError(`« ${l.designation} » : ${quantite} > ${l.quantite} facturé(s)`);
      if (l.type === 'article' && !Number.isInteger(quantite)) throw new AppError("La quantité d'un article doit être un nombre entier");
      return { l, quantite, prix: c.prix, defectueux: !!c.defectueux, panne: c.panne };
    });
  } else {
    sources = f.lignes.map((l) => ({ l, quantite: l.quantite }));
  }
  if (nature === 'retour') sources = sources.filter((s) => s.l.type === 'article' && s.l.stockSorti);
  if (!sources.length) {
    throw new AppError(nature === 'retour' ? 'Aucun article sorti du stock parmi les lignes choisies : faites un avoir' : 'Choisissez au moins une ligne', 400);
  }
  return validerAvoirs([construireAvoir(f, sources, nature, userId)], body.remboursement, userId);
};

/**
 * ✅ Retour client rapide (comptoir) : articles + quantités ; la vente d'origine est retrouvée
 *    toute seule (ticket / facture validé(e) le plus récent qui contient l'article et dont la
 *    quantité n'est pas déjà retournée), ou imposée par son numéro.
 * body : { client?, numero?, nature: 'retour' | 'avoir', lignes: [{ stock, quantite, prix? (TTC / unité) }], remboursement?: { mode } }
 */
const retourRapide = async (body, userId) => {
  if (!body.client && !String(body.numero || '').trim() && !body.remboursement?.mode) {
    // ✅ Ni client ni n° : dernière vente de l'article dans la boutique, quel que soit le client.
    //    Le client n'a pas été choisi : on rembourse (pas de crédit laissé à un client deviné).
    throw new AppError('Sans client choisi : remboursez le client (espèces…) ou choisissez son nom pour lui garder un crédit.', 400, 'REMBOURSEMENT_REQUIS');
  }
  const { docs } = await preparerRetour(body, userId);
  return validerAvoirs(docs, body.remboursement, userId);
};

/**
 * Avoirs (non enregistrés) d'un retour client : vente(s) d'origine retrouvée(s) par article.
 * lignes : [{ stock, quantite, prix?, defectueux?, panne? }] — défectueux : hors stock vendable.
 */
const preparerRetour = async (body, userId) => {
  const boutique = requireBoutiqueId();
  const nature = body.nature === 'avoir' ? 'avoir' : 'retour';
  const demandes = new Map(); // « stock|état » → quantité
  const prixDemandes = new Map(); // « stock|état » → prix remboursé TTC / unité (facultatif)
  const etats = new Map(); // « stock|état » → { stock, defectueux, panne }
  for (const l of Array.isArray(body.lignes) ? body.lignes : []) {
    const q = Number(l.quantite);
    if (!(q > 0)) continue;
    if (!mongoose.isValidObjectId(l.stock)) throw new AppError('Article invalide');
    if (!Number.isInteger(q)) throw new AppError("La quantité d'un article doit être un nombre entier");
    const defectueux = nature === 'retour' && !!l.defectueux;
    const cle = `${String(l.stock)}|${defectueux ? 1 : 0}`;
    demandes.set(cle, (demandes.get(cle) || 0) + q);
    const e = etats.get(cle) || { stock: String(l.stock), defectueux, panne: '' };
    if (defectueux && l.panne) e.panne = [e.panne, String(l.panne).trim()].filter(Boolean).join(' ; ');
    etats.set(cle, e);
    if (l.prix !== undefined && l.prix !== null && l.prix !== '') prixDemandes.set(cle, l.prix);
  }
  // ✅ Lignes « argent seulement » d'une vente précise (service, réparation, article non sorti du stock)
  const argent = (Array.isArray(body.lignesArgent) ? body.lignesArgent : []).filter((c) => Number(c.quantite) > 0);
  if (!demandes.size && !argent.length) throw new AppError('Ajoutez au moins un article retourné');
  if (argent.length && !String(body.numero || '').trim()) throw new AppError('Lignes à rembourser : indiquez le n° de la vente');
  const stockIds = [...new Set([...etats.values()].map((e) => e.stock))];

  const q = {
    type: { $in: PAYABLES }, statut: 'valide', isDeleted: false, boutique,
    'facturation.statut': null, // ✅ §2.5 un ticket déjà facturé ne reçoit pas de retour rapide
    'lignes.stock': { $in: stockIds.map((id) => new mongoose.Types.ObjectId(id)) },
  };
  const numero = String(body.numero || '').trim().toUpperCase();
  if (numero) q.numero = numero;
  else if (body.client) q.client = (await verifierClient(body.client))._id;
  const ventes = demandes.size ? await DocumentVente.find(q).sort({ date: -1 }).limit(300) : [];
  if (numero && demandes.size && !ventes.length) throw new AppError(`Aucune vente « ${numero} » validée contenant ces articles`, 404);

  const parVente = new Map(); // id → { f, sources }
  const prisParVente = new Map(); // « vente|stock » → quantité déjà prise dans ce retour (états mélangés)
  for (const [cle, demande] of demandes) {
    const { stock: stockId, defectueux, panne } = etats.get(cle);
    let reste = demande;
    for (const f of ventes) {
      if (reste <= 0) break;
      if (toM(f.montantAvoirs) >= toM(f.netAPayer)) continue;
      const lignes = f.lignes.filter((l) => l.type === 'article' && String(l.stock) === stockId && (nature === 'avoir' || l.stockSorti));
      if (!lignes.length) continue;
      const vendu = lignes.reduce((s, l) => s + l.quantite, 0);
      const deja = (await quantitesRetournees(f._id, null)).get(stockId) || 0;
      const kv = `${f._id}|${stockId}`;
      const dispo = vendu - deja - (prisParVente.get(kv) || 0);
      if (dispo <= 0) continue;
      const pris = Math.min(reste, dispo);
      const e = parVente.get(String(f._id)) || { f, sources: [] };
      e.sources.push({ l: lignes[0], quantite: pris, prix: prixDemandes.get(cle), defectueux, panne });
      parVente.set(String(f._id), e);
      prisParVente.set(kv, (prisParVente.get(kv) || 0) + pris);
      reste -= pris;
    }
    if (reste > 0) {
      const st = await Stock.findById(stockId).populate('typeArticle marque modele qualite', 'nom').lean();
      const ou = numero ? ` sur ${numero}` : body.client ? ' pour ce client' : ' dans cette boutique';
      // ✅ Aide : dernières ventes de cet article dans la boutique (autre client / autre n°)
      const autres = await DocumentVente.find({
        type: { $in: PAYABLES }, statut: 'valide', isDeleted: false, boutique,
        'lignes.stock': new mongoose.Types.ObjectId(stockId),
      }).sort({ date: -1 }).limit(3).select('numero client facturation').populate('client', 'nom comptoir').lean();
      const pistes = autres.map((d) => (d.facturation?.statut
        ? `${d.numero} (déjà facturé : retour sur la facture)`
        : `${d.numero} — ${d.client?.comptoir ? 'Client comptoir' : d.client?.nom || '?'}`));
      const aide = pistes.length
        ? ` Vendu sur : ${pistes.join(' ; ')}. Choisissez ce client ou saisissez ce n°.`
        : " Aucune vente validée de cet article dans cette boutique.";
      throw new AppError(
        `« ${st ? Stock.nomDe(st) : 'Article'} » : ${reste} retour(s) sans vente correspondante${ou}.${aide}`,
        404, 'VENTE_INTROUVABLE'
      );
    }
  }
  const docs = [...parVente.values()].map(({ f, sources }) => construireAvoir(f, sources, nature, userId));
  const lesVentes = [...parVente.values()].map((x) => x.f);
  if (argent.length) {
    const f = lesVentes.find((v) => v.numero === numero)
      || await DocumentVente.findOne({ type: { $in: PAYABLES }, statut: 'valide', isDeleted: false, boutique, numero });
    if (!f) throw new AppError(`Aucune vente « ${numero} » validée`, 404);
    if (f.facturation?.statut) throw new AppError(`Ticket ${f.numero} déjà facturé : faites le retour sur la facture`, 409, 'TICKET_FACTURE');
    const sources = argent.map((c) => {
      const l = f.lignes[Number(c.index)];
      if (!l) throw new AppError('Ligne de la vente invalide');
      const quantite = Number(c.quantite);
      if (quantite > l.quantite) throw new AppError(`« ${l.designation} » : ${quantite} > ${l.quantite} vendu(s)`);
      if (l.type === 'article' && !Number.isInteger(quantite)) throw new AppError("La quantité d'un article doit être un nombre entier");
      return { l, quantite, prix: c.prix };
    });
    docs.push(construireAvoir(f, sources, 'avoir', userId));
    if (!lesVentes.includes(f)) lesVentes.push(f);
  }
  return { docs, ventes: lesVentes };
};

/** Brouillons en attente de validation (badge du menu). */
const nombreBrouillons = async () => {
  const docs = await DocumentVente.find({ statut: 'brouillon', isDeleted: false }).select('type nature').lean();
  const parType = {};
  docs.forEach((d) => { parType[d.type] = (parType[d.type] || 0) + 1; });
  return { total: docs.length, parType };
};

// ------------------------------------------------------------
// Validation (numérotation + stock + liens)
// ------------------------------------------------------------
const snapshotClient = (c) => ({
  code: c.code || '', nom: c.nom || '', phone: c.phone || '', email: c.email || '',
  adresse: c.adresse || '', matriculeFiscal: c.matriculeFiscal || '',
});

const snapshotVendeur = (params, boutique) => {
  const c = params.commerce || {};
  return {
    raisonSociale: c.raisonSociale || boutique?.nom || '', matriculeFiscal: c.matriculeFiscal || '',
    registreCommerce: c.registreCommerce || '', adresse: c.adresse || boutique?.adresse || '',
    telephone: c.telephone || boutique?.telephone || '', telephone2: c.telephone2 || '', email: c.email || boutique?.email || '',
    rib: c.rib || '', piedPage: c.piedPage || '', boutique: boutique?.nom || '',
  };
};

/** Quantités d'articles déjà retournées par avoir sur une facture. */
const quantitesRetournees = async (factureId, excludeId, session) => {
  const avoirs = await withSession(DocumentVente.find({
    factureOrigine: factureId, type: 'AVOIR', statut: 'valide', isDeleted: false, _id: { $ne: excludeId },
  }).select('lignes').lean(), session);
  const m = new Map();
  avoirs.forEach((a) => a.lignes.forEach((l) => {
    if (l.stock) m.set(String(l.stock), (m.get(String(l.stock)) || 0) + l.quantite);
  }));
  return m;
};

const valider = async (id, userId, opts = {}) => {
  // Contrôles préalables hors transaction (messages clairs, pas de numéro consommé)
  const pre = await DocumentVente.findOne({ _id: id, isDeleted: false }).lean();
  if (!pre) throw new AppError('Document introuvable', 404);
  if (pre.statut !== 'brouillon') throw new AppError(`Document déjà ${pre.statut}`, 409, 'DEJA_TRAITE');
  if (!pre.lignes?.length) throw new AppError('Le document ne contient aucune ligne');

  return withTransaction((session) => validerSession(id, userId, session, opts));
};

/** Validation dans une transaction existante (utilisée aussi par la vente comptoir). */
const validerSession = async (id, userId, session, opts = {}) => {
  {
    const doc = await withSession(DocumentVente.findOne({ _id: id, isDeleted: false, statut: 'brouillon' }), session);
    if (!doc) throw new AppError('Document déjà traité', 409, 'DEJA_TRAITE');
    const params = await getParametres(doc.boutique, session);
    const client = await withSession(Client.findById(doc.client).lean(), session);
    if (!client) throw new AppError('Client introuvable');
    const boutique = await withSession(Boutique.findById(doc.boutique).select('nom adresse telephone email').lean(), session);

    // ✅ Transformation partielle : verrou sur les documents d'origine (deux validations
    //    simultanées entrent en conflit, la transaction rejouée relit les quantités à jour)
    if (doc.origines?.length) {
      await DocumentVente.updateMany({ _id: { $in: doc.origines } }, { $inc: { verrouTransformation: 1 } }, so(session));
      await verifierRestes(doc, { statuts: ['valide'], session });
    }

    if (['FACTURE', 'AVOIR', 'TICKET'].includes(doc.type)) doc.date = new Date(); // numérotation chronologique
    if (doc.type === 'FACTURE') doc.timbreFiscal = round3(params.commerce?.timbreFiscal ?? 1);
    doc.calculer();

    // ✅ §2.8 Entreprise assujettie : pas de facture / BL avec un article à la TVA « non renseignée »
    if (['FACTURE', 'BL'].includes(doc.type) && params.commerce?.assujettiTVA !== false) {
      const nq = await articlesTvaNonQualifiee(doc, session);
      if (nq.length) {
        const e = new AppError(
          `TVA non renseignée pour ${nq.length} article(s) : ${nq.map((a) => `« ${a.designation} »`).join(', ')}. Choisissez un taux, « 0 % voulu » ou « exonéré » avant de valider.`,
          409, 'TVA_NON_QUALIFIEE'
        );
        e.details = { articles: nq };
        throw e;
      }
    }

    // Réparations : une seule facture active par réparation
    if (doc.type === 'FACTURE') {
      for (const rid of doc.reparations || []) {
        const f = await factureActiveDeReparation(rid, doc._id, session);
        if (f) throw new AppError(`Réparation déjà facturée (${f.numero})`, 409, 'DEJA_FACTUREE');
      }
    }

    // Avoir : plafonné au reste de la facture d'origine
    let facture = null;
    if (doc.type === 'AVOIR') {
      facture = await withSession(DocumentVente.findOne({ _id: doc.factureOrigine, type: { $in: PAYABLES }, statut: 'valide' }), session);
      if (!facture) throw new AppError("Facture d'origine introuvable ou non validée");
      // ✅ §2.5 Ticket déjà repris par une facture : la facture deviendrait fausse
      if (facture.type === 'TICKET' && facture.facturation?.statut) {
        const fa = await withSession(DocumentVente.findById(facture.facturation.facture).select('numero').lean(), session);
        throw new AppError(`Ticket ${facture.numero} déjà facturé (${fa?.numero || 'facture de tickets'}) : annulez d'abord cette facture de tickets, faites le retour, puis refacturez.`, 409, 'TICKET_FACTURE');
      }
      if (!sameId(facture.client, doc.client)) throw new AppError("Client différent de celui de la facture");
      const dispoM = toM(facture.netAPayer) - toM(facture.montantAvoirs);
      if (toM(doc.netAPayer) > dispoM) {
        throw new AppError(`Montant de l'avoir (${doc.netAPayer}) supérieur au montant restant de la facture (${fromM(dispoM)})`);
      }
      if (doc.nature === 'retour' && doc.lignes.some((l) => l.type !== 'article' || !l.stock)) {
        throw new AppError('Un bon de retour ne contient que des articles du stock (sinon : faites un avoir)');
      }
      const deja = await quantitesRetournees(facture._id, doc._id, session);
      const factures = new Map();
      facture.lignes.forEach((l) => { if (l.stock) factures.set(String(l.stock), (factures.get(String(l.stock)) || 0) + l.quantite); });
      for (const l of doc.lignes) {
        if (!l.stock || !l.retourStock) continue;
        const max = (factures.get(String(l.stock)) || 0) - (deja.get(String(l.stock)) || 0);
        if (l.quantite > max) throw new AppError(`« ${l.designation} » : retour ${l.quantite} > quantité facturée restante ${max}`);
      }
    }

    // Stock : BL, facture directe et ticket comptoir → sortie ; avoir → retour
    if (['BL', 'FACTURE', 'TICKET'].includes(doc.type)) {
      for (const l of doc.lignes) {
        if (l.type !== 'article' || l.stockSorti) continue;
        const s = await valorisation.sortie({
          stockId: l.stock, quantite: l.quantite, params, session, userId, type: 'SORTIE_VENTE',
          motif: `Vente ${client.nom}`, sourceType: 'DocumentVente', sourceId: doc._id,
        });
        l.stockSorti = true;
        l.coutUnitaire = s.coutUnitaire;
        l.mouvementStock = s.mouvementId;
      }
    }
    const defectueuxAFaire = [];
    const physiqueAvoir = doc.type === 'AVOIR' && (facture.modeStockApplique || params.modeStock) !== 'desactive';
    if (doc.type === 'AVOIR') {
      const physique = physiqueAvoir;
      for (const l of doc.lignes) {
        if (l.type !== 'article' || !l.retourStock) continue;
        if (l.defectueux) { defectueuxAFaire.push(l); continue; } // ✅ hors stock vendable (après numérotation)
        const r = await valorisation.retour({
          stockId: l.stock, quantite: l.quantite, coutUnitaire: l.coutUnitaire, stockPhysique: physique,
          params, session, userId, type: 'RETOUR_VENTE', motif: `Avoir sur ${facture.numero}`,
          sourceType: 'DocumentVente', sourceId: doc._id,
        });
        l.mouvementStock = r.mouvementId;
      }
    }

    doc.numero = await numeroDocument(doc, session);
    for (const l of defectueuxAFaire) {
      const r = await require('./defectueuxService').creerDepuisRetour(session, {
        doc, ligne: l, facture, client, physique: physiqueAvoir, userId, origine: opts.origineDefectueux || 'RETOUR_CLIENT',
      });
      l.mouvementStock = r.mouvementId;
    }
    doc.statut = 'valide';
    doc.valideLe = new Date();
    doc.validePar = userId;
    doc.clientSnapshot = snapshotClient(client);
    doc.vendeurSnapshot = snapshotVendeur(params, boutique);
    doc.modeStockApplique = params.modeStock;
    await doc.save(so(session));

    if (facture) {
      await DocumentVente.updateOne({ _id: facture._id }, { $inc: { montantAvoirs: doc.netAPayer } }, so(session));
      // ✅ L'argent sort : remboursement immédiat de ce que le client avait déjà payé (sinon crédit client)
      const mode = opts.remboursement?.mode;
      if (mode) {
        if (!Reglement.MODES.includes(mode)) throw new AppError('Mode de remboursement invalide');
        const info = await infosPaiement({
          ...facture.toObject(), montantAvoirs: fromM(toM(facture.montantAvoirs) + toM(doc.netAPayer)),
        }, session);
        const montantM = Math.min(toM(info?.credit || 0), toM(doc.netAPayer));
        if (montantM > 0) {
          const reg = await enregistrerReglement(session, {
            boutique: doc.boutique, clientId: doc.client, sens: 'REMBOURSEMENT', montantM,
            body: { mode, reference: opts.remboursement.reference, observation: `Remboursement ${doc.numero}` },
            userId, cloturees: [],
          });
          doc.reglementRemboursement = reg._id;
          await doc.save(so(session));
        }
        doc.$locals.rembourse = fromM(montantM);
      }
    }
    if (doc.origines?.length) await majAvancement(doc.origines, session);
    // ✅ Commissions « clôturées » : facture déjà soldée (acomptes) ? avoir sur facture soldée ?
    if (['FACTURE', 'TICKET', 'AVOIR'].includes(doc.type)) await majRegleLe([facture?._id || doc._id], session);
    return doc;
  }
};

/** Devis : accepté / refusé. */
const changerStatutDevis = async (id, statut) => {
  if (!['accepte', 'refuse', 'valide'].includes(statut)) throw new AppError('Statut invalide');
  const doc = await DocumentVente.findOneAndUpdate(
    { _id: id, type: 'DEVIS', isDeleted: false, statut: { $in: ['valide', 'accepte', 'refuse'] } },
    { $set: { statut } }, { new: true }
  );
  if (!doc) throw new AppError('Devis introuvable ou non modifiable', 409);
  return doc;
};

/** Annulation : devis et BL seulement (une facture se corrige par avoir). */
const annuler = async (id, motif, userId) => {
  if (!String(motif || '').trim()) throw new AppError("Le motif d'annulation est obligatoire");
  const pre = await DocumentVente.findOne({ _id: id, isDeleted: false }).lean();
  if (!pre) throw new AppError('Document introuvable', 404);
  if (['FACTURE', 'AVOIR', 'TICKET'].includes(pre.type)) {
    throw new AppError('Une facture, un ticket ou un avoir validé ne s\'annule pas : créez un avoir.', 409);
  }
  if (pre.statut === 'brouillon') throw new AppError('Brouillon : supprimez-le.', 409);
  // ✅ §2.5 Facture de tickets : procédure d'annulation propre (les tickets redeviennent « non facturés »)
  if (pre.type === 'FACTURE_TICKETS') return require('./facturationTicketsService').annulerFactureTickets(pre._id, motif, userId);
  if (pre.statut === 'transforme') throw new AppError('Document déjà transformé : annulez d\'abord le document créé.', 409);
  // ✅ Partiellement livré / facturé : les documents créés depuis celui-ci passent d'abord
  const derive = await DocumentVente.findOne({ origines: pre._id, statut: 'valide', isDeleted: false }).select('type numero').lean();
  if (derive) {
    throw new AppError(`${derive.type} ${derive.numero} a été créé depuis ce document : annulez-le d'abord (ou « Solder le reste »).`, 409);
  }
  return withTransaction(async (session) => {
    const doc = await withSession(DocumentVente.findOneAndUpdate(
      { _id: id, statut: { $in: ['valide', 'accepte', 'refuse'] } },
      { $set: { statut: 'annule', annuleLe: new Date(), annulePar: userId, motifAnnulation: motif } },
      { new: true }
    ), session);
    if (!doc) throw new AppError('Document déjà traité', 409);
    if (doc.type === 'BL') {
      const params = await getParametres(doc.boutique, session);
      const physique = (doc.modeStockApplique || params.modeStock) !== 'desactive';
      for (const l of doc.lignes) {
        if (l.type !== 'article' || !l.stockSorti) continue;
        await valorisation.retour({
          stockId: l.stock, quantite: l.quantite, coutUnitaire: l.coutUnitaire, stockPhysique: physique,
          params, session, userId, type: 'RETOUR_VENTE', motif: `Annulation ${doc.numero} : ${motif}`,
          sourceType: 'DocumentVente', sourceId: doc._id,
        });
      }
    }
    // ✅ Le document d'origine retrouve son reste à livrer / facturer
    if (doc.origines?.length) await majAvancement(doc.origines, session);
    return doc;
  });
};

/**
 * « Solder le reste » : le client ne veut plus le reste d'une commande partiellement
 * livrée / facturée. Le document passe à « transformé » ; ce qui est livré ne change pas.
 */
const solder = async (id, motif, userId) => {
  if (!String(motif || '').trim()) throw new AppError('Le motif est obligatoire');
  const pre = await DocumentVente.findOne({ _id: id, isDeleted: false });
  if (!pre) throw new AppError('Document introuvable', 404);
  if (!['DEVIS', 'BC', 'BL'].includes(pre.type) || !['valide', 'accepte'].includes(pre.statut)) {
    throw new AppError('Seul un devis, un bon de commande ou un BL en cours se solde', 409);
  }
  const { enfants } = await quantitesReprises(pre, { statuts: ACTIFS });
  const brouillon = enfants.find((e) => e.statut === 'brouillon');
  if (brouillon) throw new AppError(`${brouillon.type} brouillon en cours depuis ce document : finalisez-le ou supprimez-le d'abord`, 409);
  if (!enfants.length) throw new AppError('Rien n\'a encore été repris : annulez plutôt le document', 409);
  const doc = await DocumentVente.findOneAndUpdate(
    { _id: id, statut: { $in: ['valide', 'accepte'] } },
    { $set: { statut: 'transforme', soldeLe: new Date(), motifSolde: String(motif).trim() } },
    { new: true }
  );
  if (!doc) throw new AppError('Document déjà traité', 409);
  return doc;
};

/** Avancement ligne à ligne d'un devis / BC / BL : quantités reprises (finalisées) et en brouillon. */
const avancementDocument = async (doc) => {
  if (!['DEVIS', 'BC', 'BL'].includes(doc.type) || doc.statut === 'brouillon') return null;
  const [valides, actifs] = await Promise.all([
    quantitesReprises(doc, { statuts: ['valide'] }),
    quantitesReprises(doc, { statuts: ACTIFS }),
  ]);
  if (!actifs.enfants.length) return null;
  if (valides.complet || actifs.complet) return { complet: true, lignes: {} };
  const lignes = {};
  doc.lignes.forEach((l) => {
    const fait = (valides.pris.get(String(l._id)) || 0) / 1000;
    const enCours = ((actifs.pris.get(String(l._id)) || 0) / 1000) - fait;
    lignes[String(l._id)] = { fait, enCours: Math.round(enCours * 1000) / 1000, reste: Math.max(0, Math.round((l.quantite - fait - enCours) * 1000) / 1000) };
  });
  return { complet: false, lignes };
};

// ------------------------------------------------------------
// Règlements
// ------------------------------------------------------------
/** Affecte un montant (millimes) à une facture. Retourne l'affectation (ou null). */
const affecterFacture = async (factureId, montantM, { clientId, boutique, session, userId, cloturees }) => {
  const f = await withSession(DocumentVente.findOne({ _id: factureId, type: { $in: PAYABLES }, isDeleted: false }), session);
  if (!f || f.statut !== 'valide') throw new AppError('Facture introuvable ou non validée');
  if (!sameId(f.client, clientId)) throw new AppError(`Facture ${f.numero} : autre client`);
  if (!sameId(f.boutique, boutique)) throw new AppError(`Facture ${f.numero} : autre boutique`);
  const info = await infosPaiement(f, session);
  let resteM = Math.min(montantM, toM(info.reste));
  if (resteM <= 0) return null;
  const total = resteM;
  const reparations = [];
  for (const rid of f.reparations || []) {
    if (resteM <= 0) break;
    const r = await ajusterAcompte(rid, resteM, { session, userId });
    if (r.applique > 0) {
      reparations.push({ reparation: rid, montant: fromM(r.applique) });
      resteM -= r.applique;
    }
    if (r.cloturee) cloturees.push(rid);
  }
  if (resteM > 0) {
    await DocumentVente.updateOne({ _id: f._id }, { $inc: { montantRegleDirect: fromM(resteM) } }, so(session));
  }
  await majRegleLe([f._id], session);
  return { document: f._id, montant: fromM(total), direct: fromM(Math.max(0, resteM)), reparations };
};

const facturesImpayees = async (clientId, session) => {
  const fs = await withSession(DocumentVente.find({
    client: clientId, type: { $in: PAYABLES }, statut: 'valide', isDeleted: false,
  }).sort({ date: 1, numero: 1 }).lean(), session);
  const infos = await infosPaiementMany(fs, session);
  return fs.filter((f) => infos.get(String(f._id)).reste > 0).map((f) => ({ ...f, paiement: infos.get(String(f._id)) }));
};

/** Répartit `disponibleM` sur des factures (explicites, ou les plus anciennes impayées). */
const repartir = async (reg, disponibleM, { affectations, auto, session, userId, cloturees }) => {
  const out = [];
  let resteM = disponibleM;
  let cibles = [];
  if (Array.isArray(affectations) && affectations.length) {
    cibles = affectations.map((a) => ({ id: a.document, montantM: toM(a.montant) }));
    const totalM = cibles.reduce((s, c) => s + c.montantM, 0);
    if (cibles.some((c) => !(c.montantM > 0))) throw new AppError('Montant affecté invalide');
    if (totalM > disponibleM) throw new AppError('Le total affecté dépasse le montant disponible du règlement');
  } else if (auto) {
    const fs = await facturesImpayees(reg.client, session);
    cibles = fs.map((f) => ({ id: f._id, montantM: Infinity }));
  }
  for (const c of cibles) {
    if (resteM <= 0) break;
    const a = await affecterFacture(c.id, Math.min(c.montantM, resteM), {
      clientId: reg.client, boutique: reg.boutique, session, userId, cloturees,
    });
    if (!a) {
      if (Number.isFinite(c.montantM)) throw new AppError('Facture déjà réglée');
      continue;
    }
    if (Number.isFinite(c.montantM) && toM(a.montant) < c.montantM) {
      throw new AppError(`Montant affecté supérieur au reste à payer de la facture`);
    }
    out.push(a);
    resteM -= toM(a.montant);
  }
  return out;
};

const creerReglement = async (body, userId) => {
  const boutique = requireBoutiqueId();
  const sens = body.sens === 'REMBOURSEMENT' ? 'REMBOURSEMENT' : 'ENCAISSEMENT';
  const montantM = toM(body.montant);
  if (!(montantM > 0)) throw new AppError('Montant invalide');
  if (!Reglement.MODES.includes(body.mode)) throw new AppError('Mode de paiement invalide');
  const client = await verifierClient(body.client);
  if (sens === 'REMBOURSEMENT' && body.mode === 'AVOIR') throw new AppError('Mode « crédit client » : seulement pour payer une facture');
  if (sens === 'REMBOURSEMENT') {
    const s = await soldeClient(client._id);
    if (montantM > toM(-s.solde)) throw new AppError(`Remboursement supérieur au crédit du client (${fromM(Math.max(0, toM(-s.solde)))})`);
  }

  const cloturees = [];
  const reg = await withTransaction(async (session) => {
    cloturees.length = 0;
    return enregistrerReglement(session, { boutique, clientId: client._id, sens, montantM, body, userId, cloturees });
  });
  if (cloturees.length) syncCommissions(cloturees, userId);
  return reg;
};

/**
 * ✅ Date d'un règlement : une date seule (« 2026-11-14 », formulaire) reçoit l'heure actuelle,
 *    pour rester dans l'ordre réel des opérations (relevé, caisse). Jamais dans le futur.
 */
const dateOperation = (v) => {
  const now = new Date();
  if (!v) return now;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
  if (!m) return new Date(v);
  const d = new Date(now);
  d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d > now ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : d;
};

/** Création d'un règlement dans une transaction existante. */
const enregistrerReglement = async (session, args) => {
  if (args.body.ancienSolde && (args.body.mode === 'AVOIR' || args.sens !== 'ENCAISSEMENT')) throw new AppError('Un ancien solde se règle par un encaissement (espèces, chèque, traite…)');
  if (args.body.mode === 'AVOIR') return enregistrerParCredit(session, args);
  const { boutique, clientId, sens, montantM, body, userId, cloturees } = args;
  const date = dateOperation(body.date);
  // Espèces : rattachées à la caisse ouverte (obligatoire si paramétré)
  let sessionCaisse = null;
  if (body.mode === 'ESPECES') {
    const SessionCaisse = require('../models/SessionCaisse');
    const sc = await withSession(SessionCaisse.findOne({ boutique, statut: 'ouverte' }).select('_id'), session);
    if (sc) sessionCaisse = sc._id;
    else {
      const params = await getParametres(boutique, session);
      if (params.commerce?.caisseObligatoire) {
        throw new AppError('Caisse fermée : ouvrez la caisse avant d\'encaisser ou de rembourser en espèces.', 409, 'CAISSE_FERMEE');
      }
    }
  }
  const r = new Reglement({
    boutique, client: clientId, sens, date, mode: body.mode, montant: fromM(montantM),
    reference: String(body.reference || '').trim(), banque: String(body.banque || '').trim(),
    dateEcheance: body.dateEcheance ? new Date(body.dateEcheance) : null,
    etatCheque: Reglement.MODES_ECHEANCE.includes(body.mode) ? (['encaisse', 'en_portefeuille'].includes(body.etatCheque) ? body.etatCheque : 'en_portefeuille') : null,
    observation: String(body.observation || '').trim(), createdBy: userId, sessionCaisse,
  });
  // ✅ V1.9 §6 : date d'émission du titre et premier pas de son suivi
  if (Reglement.MODES_ECHEANCE.includes(body.mode) && sens === 'ENCAISSEMENT') {
    if (body.dateEmission) r.dateEmission = new Date(body.dateEmission);
    if (r.etatCheque === 'encaisse') r.dateEncaissement = date;
    r.suiviTitre = [{ date, etat: r.etatCheque === 'encaisse' ? 'encaisse' : 'recu', par: userId }];
  }
  if (sens === 'ENCAISSEMENT' && body.ancienSolde) {
    // ✅ V1.9 §14 : règlement d'un ancien solde — aucune facture, pas d'avance disponible
    await require('./ancienSoldeService').imputer(session, body.ancienSolde, montantM, { tiers: 'client', tiersId: clientId, boutique });
    r.ancienSolde = body.ancienSolde;
    r.montantAffecte = r.montant;
  } else if (sens === 'ENCAISSEMENT') {
    r.affectations = await repartir(r, montantM, {
      affectations: body.affectations, auto: body.auto !== false, session, userId, cloturees,
    });
    r.montantAffecte = fromM(r.affectations.reduce((s, a) => s + toM(a.montant), 0));
  }
  r.numero = await numeroReglement(boutique, date, session);
  await r.save(so(session));
  return r;
};

/**
 * ✅ Paiement par crédit client (avoirs, avances) : aucune entrée d'argent.
 *    Paire liée : encaissement « AVOIR » affecté aux factures + remboursement « AVOIR »
 *    du même montant (le crédit du client diminue d'autant).
 */
const enregistrerParCredit = async (session, { boutique, clientId, sens, montantM, body, userId, cloturees, creditInterneM = null }) => {
  if (sens !== 'ENCAISSEMENT') throw new AppError('Le crédit client sert à payer une facture, pas à rembourser');
  // creditInterneM : crédit créé dans la même transaction (échange), pas encore visible hors transaction
  const dispoM = creditInterneM !== null ? creditInterneM : toM(await creditDisponible(clientId));
  if (montantM > dispoM) throw new AppError(`Crédit client insuffisant : ${fromM(dispoM)} disponible`, 409, 'CREDIT_INSUFFISANT');
  const date = dateOperation(body.date);
  const enc = new Reglement({
    boutique, client: clientId, sens: 'ENCAISSEMENT', date, mode: 'AVOIR', montant: fromM(montantM),
    observation: String(body.observation || '').trim() || 'Paiement par crédit client', createdBy: userId,
  });
  enc.affectations = await repartir(enc, montantM, {
    affectations: body.affectations, auto: body.auto !== false, session, userId, cloturees,
  });
  const affM = enc.affectations.reduce((s, a) => s + toM(a.montant), 0);
  if (affM <= 0) throw new AppError('Aucune facture impayée à régler avec le crédit', 409);
  enc.montant = fromM(affM);
  enc.montantAffecte = fromM(affM);
  const remb = new Reglement({
    boutique, client: clientId, sens: 'REMBOURSEMENT', date, mode: 'AVOIR', montant: fromM(affM),
    observation: 'Crédit client utilisé', createdBy: userId,
  });
  enc.numero = await numeroReglement(boutique, date, session);
  remb.numero = await numeroReglement(boutique, date, session);
  enc.liaison = remb._id;
  remb.liaison = enc._id;
  await remb.save(so(session));
  await enc.save(so(session));
  return enc;
};

// ------------------------------------------------------------
// Vente comptoir : ticket créé, validé (sortie de stock) et encaissé
// en une seule transaction. Sans client : « Client comptoir ».
// ------------------------------------------------------------
const clientComptoir = async () => {
  const c = await Client.findOneAndUpdate(
    { comptoir: true },
    { $setOnInsert: { nom: 'Client comptoir', phone: '00000000', comptoir: true, isActive: true } },
    { upsert: true, new: true }
  ).lean();
  return c;
};

/** ✅ §2.8 Articles d'un document dont la TVA n'est pas qualifiée (suivent une catégorie sans taux). */
const articlesTvaNonQualifiee = async (doc, session) => {
  const ids = [...new Set((doc.lignes || []).filter((l) => l.type === 'article' && l.stock).map((l) => String(l.stock)))];
  if (!ids.length) return [];
  const tva = require('./tvaArticle');
  const arts = await withSession(Stock.find({ _id: { $in: ids } }).select('designation reference tvaSource catalogue typeArticle tauxTVA organisation marque modele').populate('typeArticle marque modele', 'nom').lean(), session);
  if (!arts.length) return [];
  const ctx = await tva.chargerContexte(arts[0].organisation);
  return arts.filter((a) => !tva.estQualifiee({ ...a, typeArticle: a.typeArticle?._id || a.typeArticle }, ctx))
    .map((a) => ({ _id: a._id, designation: Stock.nomDe(a), reference: a.reference || '' }));
};

/** ✅ §2.5 Client technique « Client passager » (factures regroupant des tickets). */
const clientPassager = async () => Client.findOneAndUpdate(
  { passager: true },
  { $setOnInsert: { nom: 'Client passager', phone: '00000000', passager: true, isActive: true } },
  { upsert: true, new: true }
).lean();

const venteComptoir = async (body, userId) => {
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  const lignesBrutes = Array.isArray(body.lignes) ? body.lignes : [];
  if (!lignesBrutes.length) throw new AppError('Ajoutez au moins un article');
  if (lignesBrutes.some((l) => l.reparation || l.type === 'reparation')) {
    throw new AppError('Une réparation se facture depuis son dossier, pas au comptoir');
  }
  const client = body.client ? await verifierClient(body.client) : await clientComptoir();
  const anonyme = !!client.comptoir;

  // Paiements (plusieurs modes possibles) — la monnaie rendue n'est pas encaissée
  const paiements = (Array.isArray(body.paiements) ? body.paiements : [])
    .map((p) => ({ ...p, montantM: toM(p.montant) }))
    .filter((p) => p.montantM > 0);
  for (const p of paiements) if (!Reglement.MODES.includes(p.mode)) throw new AppError('Mode de paiement invalide');

  const doc = new DocumentVente({ type: 'TICKET', boutique, client: client._id, createdBy: userId });
  if (body.commercial) doc.commercial = await verifierCommercial(body.commercial, userId);
  doc.prixSaisis = body.prixSaisis === 'HT' ? 'HT' : (body.prixSaisis === 'TTC' ? 'TTC' : baseCommerce(params));
  doc.observation = String(body.observation || '').trim();
  doc.lignes = await buildLignes(lignesBrutes, { boutique, client: client._id, params, type: 'TICKET', prixSaisis: doc.prixSaisis });
  doc.calculer();
  const netM = toM(doc.netAPayer);
  const recuM = paiements.reduce((s, p) => s + p.montantM, 0);
  const especesM = paiements.filter((p) => p.mode === 'ESPECES').reduce((s, p) => s + p.montantM, 0);
  const renduM = Math.max(0, recuM - netM);
  if (renduM > especesM) throw new AppError('Seules les espèces peuvent dépasser le total (monnaie rendue)');
  if (anonyme && recuM < netM) {
    throw new AppError(`Paiement incomplet : ${fromM(recuM)} reçu pour ${fromM(netM)}. Choisissez un client pour vendre à crédit.`);
  }
  // ✅ Vente à crédit : limite de crédit annuelle de l'employé
  const creditVenteM = Math.max(0, netM - (recuM - renduM));
  if (creditVenteM > 0) await require('./creditEmployeService').verifier({ userId, montant: fromM(creditVenteM) });

  const cloturees = [];
  const result = await withTransaction(async (session) => {
    cloturees.length = 0;
    const brouillon = new DocumentVente(doc.toObject());
    brouillon.isNew = true;
    await brouillon.save(so(session));
    const valide = await validerSession(brouillon._id, userId, session);
    // Montants encaissés : la monnaie rendue est retirée des espèces
    let aRendreM = renduM;
    const reglements = [];
    for (const p of paiements) {
      let m = p.montantM;
      if (p.mode === 'ESPECES' && aRendreM > 0) { const x = Math.min(m, aRendreM); m -= x; aRendreM -= x; }
      if (m <= 0) continue;
      reglements.push(await enregistrerReglement(session, {
        boutique, clientId: client._id, sens: 'ENCAISSEMENT', montantM: m, userId, cloturees,
        body: { mode: p.mode, reference: p.reference, banque: p.banque, etatCheque: 'encaisse', affectations: [{ document: valide._id, montant: fromM(m) }] },
      }));
    }
    return { ticket: valide, reglements };
  });
  if (creditVenteM > 0) {
    require('./creditEmployeService').noterSafe({
      userId, source: 'vente', ref: result.ticket._id, numero: result.ticket.numero, client: client._id, montant: fromM(creditVenteM), boutique,
    });
  }
  // ✅ §2.8 Comptoir : simple avertissement (on ne bloque pas une vente devant le client)
  const nqTva = params.commerce?.assujettiTVA !== false ? await articlesTvaNonQualifiee(result.ticket, null).catch(() => []) : [];
  return {
    ...result,
    ...(nqTva.length ? { avertissementTva: `TVA non renseignée pour : ${nqTva.map((a) => a.designation).join(', ')} (taux 0 % appliqué). Renseignez la TVA de leur catégorie ou de l'article.` } : {}),
    recu: fromM(recuM),
    rendu: fromM(renduM),
    reste: fromM(Math.max(0, netM - (recuM - renduM))),
  };
};

/**
 * ✅ ÉCHANGE au comptoir : le client rend un ou plusieurs articles (bons → remis en stock ;
 *    défectueux → stock « défectueux ») et repart avec d'autres articles. Une seule transaction :
 *    bon de retour sur la vente d'origine, ticket des nouveaux articles payé d'abord par la valeur
 *    rendue (crédit), puis le complément (paiements) ; un trop rendu est remboursé (mode) ou gardé en crédit.
 * body : { client?, numero?, rendus: [{ stock, quantite, prix?, defectueux?, panne? }], lignes: [...], paiements: [...],
 *          remboursement?: { mode }, commercial?, prixSaisis?, observation? }
 */
const echange = async (body, userId) => {
  const boutique = requireBoutiqueId();
  const params = await getParametres(boutique);
  const rendus = Array.isArray(body.rendus) ? body.rendus : [];
  const argentEchange = (Array.isArray(body.lignesArgent) ? body.lignesArgent : []).filter((c) => Number(c.quantite) > 0);
  if (!rendus.some((l) => Number(l.quantite) > 0) && !argentEchange.length) throw new AppError('Ajoutez au moins un article rendu par le client');
  const lignesBrutes = Array.isArray(body.lignes) ? body.lignes : [];
  // Aperçu sans article donné : montant d'un simple retour (valeur reprise = à rendre)
  if (!lignesBrutes.length && !body.apercu) throw new AppError('Ajoutez au moins un article donné au client');
  if (lignesBrutes.some((l) => l.reparation || l.type === 'reparation')) throw new AppError('Une réparation se facture depuis son dossier, pas au comptoir');

  const { docs: avoirs, ventes } = await preparerRetour({ client: body.client, numero: body.numero, nature: 'retour', lignes: rendus, lignesArgent: argentEchange }, userId);
  const clientsIds = [...new Set(avoirs.map((d) => String(d.client)))];
  if (clientsIds.length > 1) {
    throw new AppError('Les articles rendus viennent de ventes à des clients différents : choisissez le client ou saisissez le n° du ticket.', 400, 'CLIENTS_DIFFERENTS');
  }
  const client = await Client.findById(clientsIds[0]).lean();
  if (!client) throw new AppError('Client introuvable');
  const anonyme = !!client.comptoir;
  const mode = body.remboursement?.mode || null;
  if (mode && (!Reglement.MODES.includes(mode) || mode === 'AVOIR')) throw new AppError('Mode de remboursement invalide');

  const paiements = (Array.isArray(body.paiements) ? body.paiements : [])
    .map((p) => ({ ...p, montantM: toM(p.montant) }))
    .filter((p) => p.montantM > 0);
  for (const p of paiements) if (!Reglement.MODES.includes(p.mode) || p.mode === 'AVOIR') throw new AppError('Mode de paiement invalide');

  const ticket = new DocumentVente({ type: 'TICKET', boutique, client: client._id, createdBy: userId });
  if (body.commercial) ticket.commercial = await verifierCommercial(body.commercial, userId);
  ticket.prixSaisis = body.prixSaisis === 'HT' ? 'HT' : (body.prixSaisis === 'TTC' ? 'TTC' : baseCommerce(params));
  ticket.observation = String(body.observation || '').trim() || 'Échange';
  ticket.lignes = await buildLignes(lignesBrutes, { boutique, client: client._id, params, type: 'TICKET', prixSaisis: ticket.prixSaisis });
  ticket.calculer();
  const netM = toM(ticket.netAPayer);

  // ✅ Aperçu (avant de valider) : valeur rendue (prix payé, dans la limite de ce qui a été réglé), complément, différence
  if (body.apercu) {
    let creditM = 0;
    for (const d of avoirs) {
      d.calculer();
      const f = ventes.find((v) => String(v._id) === String(d.factureOrigine));
      const info = await infosPaiement({ ...f.toObject(), montantAvoirs: fromM(toM(f.montantAvoirs) + toM(d.netAPayer)) });
      creditM += Math.min(toM(info?.credit || 0), toM(d.netAPayer));
    }
    const utiliseM = Math.min(creditM, netM);
    return {
      apercu: true, anonyme, client: { _id: client._id, nom: anonyme ? 'Client comptoir' : client.nom },
      ventes: ventes.map((v) => v.numero), valeurRendue: fromM(creditM), nouveau: fromM(netM),
      complement: fromM(netM - utiliseM), aRendre: fromM(creditM - utiliseM),
    };
  }

  const cloturees = [];
  const r = await withTransaction(async (session) => {
    cloturees.length = 0;
    // 1. Bon(s) de retour validé(s) sans remboursement : la valeur rendue devient un crédit
    const avoirsValides = [];
    let creditM = 0;
    for (const d of avoirs) {
      const b = new DocumentVente(d.toObject());
      b.isNew = true;
      await b.save(so(session));
      const v = await validerSession(b._id, userId, session, { origineDefectueux: 'ECHANGE' });
      const f = await withSession(DocumentVente.findById(v.factureOrigine), session);
      const info = await infosPaiement(f.toObject(), session);
      creditM += Math.min(toM(info?.credit || 0), toM(v.netAPayer));
      avoirsValides.push(v);
    }
    // 2. Ticket des articles donnés
    const brouillon = new DocumentVente(ticket.toObject());
    brouillon.isNew = true;
    await brouillon.save(so(session));
    const valide = await validerSession(brouillon._id, userId, session);
    const reglements = [];
    // 3. Payé d'abord par la valeur rendue
    const utiliseM = Math.min(creditM, netM);
    if (utiliseM > 0) {
      reglements.push(await enregistrerParCredit(session, {
        boutique, clientId: client._id, sens: 'ENCAISSEMENT', montantM: utiliseM, userId, cloturees, creditInterneM: creditM,
        body: { mode: 'AVOIR', observation: `Échange : valeur rendue (${avoirsValides.map((a) => a.numero).join(', ')})`, affectations: [{ document: valide._id, montant: fromM(utiliseM) }] },
      }));
    }
    // 4. Complément payé par le client (monnaie rendue sur les espèces)
    const resteM = netM - utiliseM;
    const recuM = paiements.reduce((t, p) => t + p.montantM, 0);
    const especesM = paiements.filter((p) => p.mode === 'ESPECES').reduce((t, p) => t + p.montantM, 0);
    const renduM = Math.max(0, recuM - resteM);
    if (renduM > especesM) throw new AppError('Seules les espèces peuvent dépasser le complément (monnaie rendue)');
    if (anonyme && recuM < resteM) {
      throw new AppError(`Complément à payer : ${fromM(resteM)} (reçu ${fromM(recuM)}). Choisissez un client pour lui laisser une dette.`, 400, 'PAIEMENT_INCOMPLET');
    }
    // ✅ Complément laissé en dette : limite de crédit annuelle de l'employé
    const detteEchangeM = Math.max(0, resteM - (recuM - renduM));
    if (detteEchangeM > 0) await require('./creditEmployeService').verifier({ userId, montant: fromM(detteEchangeM) });
    let aRendreM = renduM;
    for (const p of paiements) {
      let m = p.montantM;
      if (p.mode === 'ESPECES' && aRendreM > 0) { const x = Math.min(m, aRendreM); m -= x; aRendreM -= x; }
      if (m <= 0) continue;
      reglements.push(await enregistrerReglement(session, {
        boutique, clientId: client._id, sens: 'ENCAISSEMENT', montantM: m, userId, cloturees,
        body: { mode: p.mode, reference: p.reference, banque: p.banque, etatCheque: 'encaisse', affectations: [{ document: valide._id, montant: fromM(m) }] },
      }));
    }
    // 5. Valeur rendue supérieure : remboursée (ou gardée en crédit pour un client nommé)
    const excesM = creditM - utiliseM;
    let rembourseM = 0;
    if (excesM > 0) {
      if (mode) {
        reglements.push(await enregistrerReglement(session, {
          boutique, clientId: client._id, sens: 'REMBOURSEMENT', montantM: excesM, userId, cloturees,
          body: { mode, observation: `Échange ${valide.numero} : différence rendue` },
        }));
        rembourseM = excesM;
      } else if (anonyme) {
        throw new AppError(`L'article rendu vaut plus : rendez la différence (${fromM(excesM)}) au client, ou choisissez son nom pour lui garder un crédit.`, 400, 'REMBOURSEMENT_REQUIS');
      }
    }
    return {
      avoirs: avoirsValides, ticket: valide, reglements,
      valeurRendue: fromM(creditM), utilise: fromM(utiliseM), complement: fromM(resteM),
      recu: fromM(recuM), rendu: fromM(renduM), rembourse: fromM(rembourseM),
      creditGarde: fromM(excesM - rembourseM), reste: fromM(Math.max(0, resteM - (recuM - renduM))),
    };
  });
  if (cloturees.length) syncCommissions(cloturees, userId);
  if (r?.ticket && Number(r.reste) > 0) {
    require('./creditEmployeService').noterSafe({
      userId, source: 'vente', ref: r.ticket._id, numero: r.ticket.numero, client: r.ticket.client, montant: r.reste, boutique: r.ticket.boutique,
    });
  }
  return r;
};

/** Ventes comptoir du jour (ou d'une période) : tickets, totaux par mode, marge. */
const comptoirJour = async ({ from, to }) => {
  const tickets = await DocumentVente.find({ type: 'TICKET', statut: 'valide', isDeleted: false, date: { $gte: from, $lte: to } })
    .select('numero date client clientSnapshot netAPayer totalHT lignes createdBy montantAvoirs')
    .populate('createdBy', 'username firstName lastName').sort({ date: -1 }).lean();
  const ids = tickets.map((t) => t._id);
  const regs = ids.length
    ? await Reglement.find({ statut: 'valide', 'affectations.document': { $in: ids } }).select('mode affectations').lean()
    : [];
  const parMode = {};
  const idSet = new Set(ids.map(String));
  regs.forEach((r) => r.affectations.forEach((a) => {
    if (idSet.has(String(a.document))) parMode[r.mode] = fromM(toM(parMode[r.mode] || 0) + toM(a.montant));
  }));
  const marge = margeArticles(tickets);
  return {
    tickets: tickets.map(({ lignes, ...t }) => ({ ...t, nbArticles: lignes.reduce((s, l) => s + (l.quantite || 0), 0) })),
    totaux: {
      nombre: tickets.length,
      ttc: fromM(tickets.reduce((s, t) => s + toM(t.netAPayer), 0)),
      ht: fromM(tickets.reduce((s, t) => s + toM(t.totalHT), 0)),
      ...marge,
      parMode,
    },
  };
};

/** Marge sur les lignes d'articles (HT − coût figé à la sortie). */
const margeArticles = (docs, signe = 1) => {
  let htM = 0; let coutM = 0;
  docs.forEach((d) => (d.lignes || []).forEach((l) => {
    if (l.type !== 'article' || l.coutUnitaire === null || l.coutUnitaire === undefined) return;
    if (d.type === 'AVOIR' && !l.retourStock) return;
    htM += toM(l.montantHT);
    coutM += Math.round(toM(l.coutUnitaire) * Number(l.quantite));
  }));
  return { venteArticlesHT: fromM(signe * htM), coutArticles: fromM(signe * coutM), margeArticles: fromM(signe * (htM - coutM)) };
};

/** Affecte la partie non affectée d'un règlement (avance) à des factures. */
const affecterReste = async (id, body, userId) => {
  const cloturees = [];
  const reg = await withTransaction(async (session) => {
    cloturees.length = 0;
    const r = await withSession(Reglement.findOne({ _id: id, statut: 'valide', sens: 'ENCAISSEMENT' }), session);
    if (!r) throw new AppError('Règlement introuvable ou annulé', 404);
    const dispoM = toM(r.montant) - toM(r.montantAffecte);
    if (dispoM <= 0) throw new AppError('Règlement déjà entièrement affecté', 409);
    const nouvelles = await repartir(r, dispoM, {
      affectations: body.affectations, auto: !body.affectations?.length, session, userId, cloturees,
    });
    if (!nouvelles.length) throw new AppError('Aucune facture impayée à régler', 409);
    r.affectations.push(...nouvelles);
    r.montantAffecte = fromM(r.affectations.reduce((s, a) => s + toM(a.montant), 0));
    await r.save(so(session));
    return r;
  });
  if (cloturees.length) syncCommissions(cloturees, userId);
  return reg;
};

/** Annulation (ou chèque impayé) : contre-écriture des affectations. */
const annulerReglement = async (id, motif, userId) => {
  if (!String(motif || '').trim()) throw new AppError("Le motif d'annulation est obligatoire");
  const declotures = [];
  const res = await withTransaction(async (session) => {
    const r = await withSession(Reglement.findOneAndUpdate(
      { _id: id, statut: 'valide' },
      { $set: { statut: 'annule', motifAnnulation: motif, annuleLe: new Date(), annulePar: userId } },
      { new: true }
    ), session);
    if (!r) throw new AppError('Règlement introuvable ou déjà annulé', 409);
    // ✅ Crédit client : l'encaissement et le remboursement « AVOIR » s'annulent ensemble
    const lie = r.liaison ? await withSession(Reglement.findOneAndUpdate(
      { _id: r.liaison, statut: 'valide' },
      { $set: { statut: 'annule', motifAnnulation: motif, annuleLe: new Date(), annulePar: userId } },
      { new: true }
    ), session) : null;
    const touches = new Set();
    for (const x of [r, lie].filter(Boolean)) {
      for (const a of x.affectations) {
        if (toM(a.direct) > 0) {
          await DocumentVente.updateOne({ _id: a.document }, { $inc: { montantRegleDirect: -a.direct } }, so(session));
        }
        touches.add(String(a.document));
        for (const y of a.reparations || []) {
          const aj = await ajusterAcompte(y.reparation, -toM(y.montant), { session, userId });
          if (aj.cloturee) declotures.push(y.reparation);
        }
      }
    }
    await majRegleLe([...touches], session);
    if (r.ancienSolde) await require('./ancienSoldeService').desimputer(session, r.ancienSolde, r.montant);
    if (Reglement.MODES_ECHEANCE.includes(r.mode) && /impay/i.test(motif)) {
      r.etatCheque = 'impaye';
      await r.save(so(session));
    }
    return r;
  });
  if (declotures.length) syncCommissions(declotures, userId);
  return res;
};

const changerEtatCheque = async (id, etat, userId, extra = {}) => {
  // ✅ V1.9 §6 : cycle complet dans titresClientService (date réelle, suivi, rejet = crédit libre rétabli)
  const titres = require('./titresClientService');
  if (etat === 'impaye') return titres.rejeter(id, { motif: extra.motif || 'Chèque impayé', date: extra.date }, userId);
  if (etat === 'encaisse') return titres.encaisser(id, extra, userId);
  if (etat === 'remis_banque') return titres.remettre(id, extra, userId);
  if (!['en_portefeuille'].includes(etat)) throw new AppError('État de chèque invalide');
  const r = await Reglement.findOneAndUpdate(
    { _id: id, mode: { $in: Reglement.MODES_ECHEANCE }, statut: 'valide' }, { $set: { etatCheque: etat } }, { new: true }
  );
  if (!r) throw new AppError('Chèque introuvable ou annulé', 404);
  return r;
};

// ------------------------------------------------------------
// Solde, relevé, créances
// ------------------------------------------------------------
/** Données de paiement d'un ensemble de clients (scope boutique courant). */
const donneesClients = async (clientIds = null) => {
  const fMatch = { type: { $in: [...PAYABLES, 'AVOIR'] }, statut: 'valide', isDeleted: false };
  const rMatch = { statut: 'valide' };
  if (clientIds) { fMatch.client = { $in: clientIds }; rMatch.client = { $in: clientIds }; }
  const [docs, regs] = await Promise.all([
    DocumentVente.find(fMatch).select('type numero date client netAPayer montantAvoirs montantRegleDirect reparations factureOrigine statut').lean(),
    Reglement.find(rMatch).select('numero date client sens mode montant montantAffecte affectations reference').lean(),
  ]);
  const factures = docs.filter((d) => PAYABLES.includes(d.type));
  const infos = await infosPaiementMany(factures);
  // ✅ V1.9 §14 : anciennes créances sans document
  const anciens = [...(await require('./ancienSoldeService').parTiers('client', clientIds)).values()].flat();
  return { docs, factures, regs, infos, anciens };
};

const calculerSoldes = ({ factures, regs, infos, anciens = [] }) => {
  const m = new Map();
  const get = (id) => {
    const k = String(id);
    if (!m.has(k)) m.set(k, { client: k, factureM: 0, regleM: 0, avanceM: 0, nbImpayees: 0, plusAncienne: null });
    return m.get(k);
  };
  for (const f of factures) {
    const i = infos.get(String(f._id));
    const x = get(f.client);
    x.factureM += toM(i.du);
    x.regleM += toM(i.regle);
    if (i.reste > 0) {
      x.nbImpayees += 1;
      if (!x.plusAncienne || f.date < x.plusAncienne) x.plusAncienne = f.date;
    }
  }
  for (const a of anciens) {
    const x = get(a.client);
    if (a.sens === 'DIMINUE') { x.factureM -= toM(a.montant); continue; }
    x.factureM += toM(a.montant);
    x.regleM += toM(a.montantRegle);
    if (toM(a.montant) > toM(a.montantRegle)) {
      x.nbImpayees += 1;
      if (!x.plusAncienne || a.dateOrigine < x.plusAncienne) x.plusAncienne = a.dateOrigine;
    }
  }
  for (const r of regs) {
    const x = get(r.client);
    if (r.sens === 'REMBOURSEMENT') x.avanceM -= toM(r.montant);
    else x.avanceM += toM(r.montant) - toM(r.montantAffecte);
  }
  return [...m.values()].map((x) => ({
    client: x.client,
    totalFacture: fromM(x.factureM),
    totalRegle: fromM(x.regleM),
    avance: fromM(x.avanceM),
    solde: fromM(x.factureM - x.regleM - x.avanceM), // > 0 : le client doit ; < 0 : crédit client
    nbImpayees: x.nbImpayees,
    plusAncienne: x.plusAncienne,
  }));
};

/** ✅ Crédit utilisable : trop-perçus des factures (avoirs) + avances non affectées − remboursements. */
const creditDisponible = async (clientId) => {
  const d = await donneesClients([new mongoose.Types.ObjectId(String(clientId))]);
  let m = 0;
  d.factures.forEach((f) => { m += toM(d.infos.get(String(f._id)).credit); });
  d.regs.forEach((r) => { m += r.sens === 'REMBOURSEMENT' ? -toM(r.montant) : toM(r.montant) - toM(r.montantAffecte); });
  return fromM(Math.max(0, m));
};

const soldeClient = async (clientId) => {
  const d = await donneesClients([new mongoose.Types.ObjectId(String(clientId))]);
  return calculerSoldes(d)[0] || { client: String(clientId), totalFacture: 0, totalRegle: 0, avance: 0, solde: 0, nbImpayees: 0 };
};

/** Relevé client : écritures chronologiques (débit / crédit) + factures + réparations non facturées. */
const releve = async (clientId) => {
  const id = new mongoose.Types.ObjectId(String(clientId));
  const client = await verifierClient(id);
  const d = await donneesClients([id]);
  const solde = calculerSoldes(d)[0] || { totalFacture: 0, totalRegle: 0, avance: 0, solde: 0, nbImpayees: 0 };

  // Acomptes des réparations facturées non issus d'un règlement (saisis dans le dossier)
  const repIds = [...new Set(d.factures.flatMap((f) => (f.reparations || []).map(String)))];
  const reps = repIds.length ? await Reparation.find({ _id: { $in: repIds } }).select('acompte').lean() : [];
  const acompte = new Map(reps.map((r) => [String(r._id), toM(r.acompte)]));
  const reportes = new Map();
  d.regs.forEach((r) => r.affectations?.forEach((a) => a.reparations?.forEach((x) => {
    reportes.set(String(x.reparation), (reportes.get(String(x.reparation)) || 0) + toM(x.montant));
  })));

  const ecritures = [];
  for (const doc of d.docs) {
    if (PAYABLES.includes(doc.type)) {
      ecritures.push({ date: doc.date, libelle: `${doc.type === 'TICKET' ? 'Ticket' : 'Facture'} ${doc.numero}`, ref: doc._id, debit: doc.netAPayer, credit: 0 });
      const horsReglM = (doc.reparations || []).reduce((s, rid) => s + (acompte.get(String(rid)) || 0) - (reportes.get(String(rid)) || 0), 0);
      if (horsReglM !== 0) {
        ecritures.push({ date: doc.date, libelle: `Acomptes reçus sur réparations (${doc.numero})`, ref: doc._id, debit: 0, credit: fromM(horsReglM) });
      }
    } else {
      ecritures.push({ date: doc.date, libelle: `Avoir ${doc.numero}`, ref: doc._id, debit: 0, credit: doc.netAPayer });
    }
  }
  for (const r of d.regs) {
    const lib = `${r.sens === 'REMBOURSEMENT' ? 'Remboursement' : 'Règlement'} ${r.numero} (${r.mode}${r.reference ? ` ${r.reference}` : ''})`;
    ecritures.push(r.sens === 'REMBOURSEMENT'
      ? { date: r.date, libelle: lib, ref: r._id, debit: r.montant, credit: 0 }
      : { date: r.date, libelle: lib, ref: r._id, debit: 0, credit: r.montant });
  }
  // ✅ V1.9 §14 : anciennes créances sans document
  for (const a of d.anciens || []) {
    const lib = `${require('./ancienSoldeService').libelle(a)} : ${a.motif}`;
    ecritures.push(a.sens === 'DIMINUE' ? { date: a.dateOrigine, libelle: lib, ref: a._id, debit: 0, credit: a.montant } : { date: a.dateOrigine, libelle: lib, ref: a._id, debit: a.montant, credit: 0 });
  }
  ecritures.sort((a, b) => new Date(a.date) - new Date(b.date));
  let runM = 0;
  ecritures.forEach((e) => { runM += toM(e.debit) - toM(e.credit); e.solde = fromM(runM); });

  // Réparations non facturées avec reste à payer (information)
  const toutes = await Reparation.find({ client: id, isDeleted: { $ne: true } })
    .select('numero prix acompte diagnosticImprevus dateReception boutique').sort({ dateReception: -1 }).lean();
  const facturees = new Set(repIds);
  const nonFacturees = toutes.filter((r) => !facturees.has(String(r._id)))
    .map((r) => ({ _id: r._id, numero: r.numero, date: r.dateReception, prixTotal: prixTotalReparation(r), acompte: r.acompte || 0,
      reste: fromM(Math.max(0, toM(prixTotalReparation(r)) - toM(r.acompte))) }))
    .filter((r) => r.reste > 0);

  const factures = d.factures.map((f) => ({
    _id: f._id, numero: f.numero, date: f.date, netAPayer: f.netAPayer, ...d.infos.get(String(f._id)),
  })).sort((a, b) => new Date(b.date) - new Date(a.date));

  return {
    client: { _id: client._id, code: client.code, nom: client.nom, phone: client.phone, matriculeFiscal: client.matriculeFiscal || '' },
    solde, ecritures, factures, reparationsNonFacturees: nonFacturees,
    totalNonFacture: fromM(nonFacturees.reduce((s, r) => s + toM(r.reste), 0)),
  };
};

const creances = async () => {
  const d = await donneesClients();
  const soldes = calculerSoldes(d).filter((s) => s.solde !== 0);
  const clients = await Client.find({ _id: { $in: soldes.map((s) => s.client) } }).select('code nom phone').lean();
  const cm = new Map(clients.map((c) => [String(c._id), c]));
  return soldes.map((s) => ({ ...s, clientInfo: cm.get(s.client) || null })).sort((a, b) => b.solde - a.solde);
};

const journal = async ({ from, to }) => {
  const regs = await Reglement.find({ date: { $gte: from, $lte: to } })
    .populate('client', 'code nom').populate('createdBy', 'username firstName lastName')
    .populate('affectations.document', 'numero').sort({ date: -1 }).lean();
  const parMode = {};
  let encM = 0; let rembM = 0;
  // ✅ Le crédit client (mode AVOIR) n'est pas de l'argent : hors totaux encaissé / remboursé
  regs.filter((r) => r.statut === 'valide' && r.mode !== 'AVOIR').forEach((r) => {
    const s = r.sens === 'REMBOURSEMENT' ? -1 : 1;
    parMode[r.mode] = fromM(toM(parMode[r.mode] || 0) + s * toM(r.montant));
    if (s > 0) encM += toM(r.montant); else rembM += toM(r.montant);
  });
  return { reglements: regs, totaux: { encaisse: fromM(encM), rembourse: fromM(rembM), net: fromM(encM - rembM), parMode } };
};

/** Synthèse de la période : facturé, avoirs, encaissé, reste dû. */
const synthese = async ({ from, to }) => {
  const docs = await DocumentVente.find({ type: { $in: [...PAYABLES, 'AVOIR'] }, statut: 'valide', isDeleted: false, date: { $gte: from, $lte: to } })
    .select('type totalHT totalTVA netAPayer lignes').lean();
  const sumM = (list, k) => list.reduce((s, x) => s + toM(x[k]), 0);
  const f = docs.filter((d) => d.type === 'FACTURE');
  const t = docs.filter((d) => d.type === 'TICKET');
  const a = docs.filter((d) => d.type === 'AVOIR');
  const j = await journal({ from, to });
  const all = await creances();
  const plus = margeArticles([...f, ...t]);
  const moins = margeArticles(a);
  const bloc = (list) => ({ nombre: list.length, ht: fromM(sumM(list, 'totalHT')), tva: fromM(sumM(list, 'totalTVA')), ttc: fromM(sumM(list, 'netAPayer')) });
  return {
    factures: bloc(f),
    tickets: bloc(t),
    avoirs: bloc(a),
    caNetHT: fromM(sumM(f, 'totalHT') + sumM(t, 'totalHT') - sumM(a, 'totalHT')),
    // Marge sur les articles vendus (prix HT − coût CMP/FIFO figé à la sortie), nette des retours
    articles: {
      venteHT: fromM(toM(plus.venteArticlesHT) - toM(moins.venteArticlesHT)),
      cout: fromM(toM(plus.coutArticles) - toM(moins.coutArticles)),
      marge: fromM(toM(plus.margeArticles) - toM(moins.margeArticles)),
    },
    encaissements: j.totaux,
    creancesClients: fromM(all.filter((x) => x.solde > 0).reduce((s, x) => s + toM(x.solde), 0)),
  };
};

module.exports = {
  buildLignes, baseCommerce, prixArticle, dateOperation, infosPaiement, infosPaiementMany, factureActiveDeReparation,
  creerBrouillon, modifierBrouillon, supprimerBrouillon, transformer, depuis, creerAvoir,
  valider, changerStatutDevis, annuler, solder, avancementDocument,
  avoirRapide, retourRapide, nombreBrouillons, creditDisponible,
  creerReglement, affecterReste, annulerReglement, majRegleLe, changerCommercial, verifierCommercial, changerEtatCheque, facturesImpayees,
  soldeClient, releve, creances, journal, synthese,
  venteComptoir, echange, comptoirJour, clientComptoir, clientPassager,
  numeroDocument, snapshotClient, snapshotVendeur,
  _log: logger,
};
