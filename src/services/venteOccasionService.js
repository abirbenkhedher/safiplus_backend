const mongoose = require('mongoose');
const VenteOccasion = require('../models/VenteOccasion');
const Counter = require('../models/Counter');
const Famille = require('../models/Famille');
const Categorie = require('../models/Categorie');
const Panne = require('../models/Panne');
const Client = require('../models/Client');
const Stock = require('../models/Stock');
const { requireBoutiqueId, assertPeriodeOuverte, getParametres } = require('./atelierService');
const { withTransaction, so } = require('./transaction');
const occStock = require('./occasionStockService');
const { toM, fromM, round3 } = require('../utils/money');
const { AppError } = require('../utils/appError');
const creditEmploye = require('./creditEmployeService');

// ============================================================
// ✅ VENTE OCCASION — règles métier
//  - catégories : celles dont le nom contient « occasion » (famille VENTE OCCASION)
//  - états : les « pannes » de ces catégories (État neuf, Très bon état…)
//  - reste à payer > 0 → échéances obligatoires, dont la somme = reste
//  - encaissement : réparti sur les échéances non soldées, de la plus ancienne à la plus récente
//  - popup d'échéance : une seule fois par personne et par échéance (echeances[].vuPar)
// ============================================================
const { OCCASION_RE, filtreCategoriesOccasion, categorieOccasion } = require('../utils/categoriesOccasion');
const FAMILLE_OCCASION = 'VENTE OCCASION';
const CATEGORIES_DEFAUT = ['GSM OCCASION', 'INFORMATIQUE OCCASION'];
const ETATS_DEFAUT = ['État neuf', 'Très bon état', 'Bon état', 'État correct', 'Retour client', 'Accessoires manquants'];
const MODES = VenteOccasion.MODES;

const POPULATE = [
  { path: 'client', select: 'nom phone code' },
  { path: 'categorie', select: 'nom' },
  { path: 'objet', select: 'nom' },
  { path: 'marque', select: 'nom' },
  { path: 'modele', select: 'nom' },
  { path: 'createdBy', select: 'username firstName lastName' },
  { path: 'paiements.par', select: 'username firstName lastName' },
];

const oid = (id, label = 'Identifiant') => {
  if (!id || !mongoose.isValidObjectId(id)) throw new AppError(`${label} invalide`);
  return new mongoose.Types.ObjectId(String(id));
};
const creer = async (Model, data) => {
  try { return await Model.create(data); } catch (e) { if (e.code !== 11000) throw e; return null; }
};

/** Catégories occasion + leurs états. Crée famille / catégories / états s'il n'y en a aucun. */
const referentiel = async () => {
  let cats = await Categorie.find(await filtreCategoriesOccasion()).sort({ ordre: 1, nom: 1 }).lean();
  if (!cats.length) {
    const fam = (await Famille.findOne({ nom: FAMILLE_OCCASION })) || (await creer(Famille, { nom: FAMILLE_OCCASION, ordre: 99 }))
      || (await Famille.findOne({ nom: FAMILLE_OCCASION }));
    for (const nom of CATEGORIES_DEFAUT) {
      const c = (await Categorie.findOne({ famille: fam._id, nom })) || (await creer(Categorie, { famille: fam._id, nom }));
      if (!c) continue;
      for (const [i, etat] of ETATS_DEFAUT.entries()) await creer(Panne, { nom: etat, categorie: c._id, ordre: i });
    }
    cats = await Categorie.find(await filtreCategoriesOccasion()).sort({ ordre: 1, nom: 1 }).lean();
  }
  const etats = await Panne.find({ categorie: { $in: cats.map((c) => c._id) }, isActive: { $ne: false } })
    .sort({ ordre: 1, nom: 1 }).select('nom categorie').lean();
  return {
    famille: FAMILLE_OCCASION,
    categories: cats.map((c) => ({
      _id: c._id,
      nom: c.nom,
      etats: etats.filter((p) => String(p.categorie) === String(c._id)).map((p) => p.nom),
    })),
    // ✅ Stock détaillé : la vente prend obligatoirement un appareil du stock
    modeStock: await modeStockActif(),
  };
};

/** Mode de stock de la boutique active (null hors boutique : vue toutes boutiques). */
const modeStockActif = async () => {
  try { return (await getParametres(requireBoutiqueId())).modeStock || null; } catch { return null; }
};

/** Nouvel état pour une catégorie occasion (ex. « Écran rayé ») ; déjà présent → réutilisé. */
const ajouterEtat = async (body) => {
  const nom = String(body?.nom || '').trim().replace(/\s+/g, ' ');
  if (nom.length < 2 || nom.length > 60) throw new AppError("Nom de l'état : 2 à 60 caractères");
  const cat = await categorieOccasion(oid(body?.categorie, 'Catégorie'));
  if (!cat) throw new AppError('Catégorie occasion invalide');
  const existe = await Panne.findOne({ categorie: cat._id, nom }).collation({ locale: 'fr', strength: 1 }).lean(); // sans casse ni accents
  if (existe) {
    if (existe.isActive === false) await Panne.updateOne({ _id: existe._id }, { $set: { isActive: true } });
    return existe.nom;
  }
  const dernier = await Panne.findOne({ categorie: cat._id }).sort({ ordre: -1 }).select('ordre').lean();
  const p = await creer(Panne, { nom, categorie: cat._id, ordre: (dernier?.ordre ?? -1) + 1 });
  return p?.nom || nom;
};

const sommeM = (list, f) => list.reduce((t, x) => t + toM(f(x)), 0);
const payeM = (v) => sommeM(v.paiements || [], (p) => p.montant);

/** Échéances reçues du formulaire → [{ _id?, date, montant }] validées. */
const lireEcheances = (list) => {
  if (!Array.isArray(list)) return [];
  return list.map((e, i) => {
    const date = new Date(e.date);
    if (!e.date || Number.isNaN(date.getTime())) throw new AppError(`Tranche ${i + 1} : date d'échéance invalide`);
    const montant = round3(e.montant);
    if (!(montant > 0)) throw new AppError(`Tranche ${i + 1} : montant invalide`);
    return { _id: e._id && mongoose.isValidObjectId(e._id) ? String(e._id) : null, date, montant };
  });
};

/**
 * Applique la nouvelle liste d'échéances à la vente en gardant ce qui est déjà payé.
 * Une tranche (partiellement) payée ne peut ni disparaître ni descendre sous ce qui est payé.
 */
const appliquerEcheances = (vente, saisies) => {
  const anciennes = new Map((vente.echeances || []).map((e) => [String(e._id), e]));
  const gardees = new Set();
  const nouvelles = saisies.map((s, i) => {
    const old = s._id ? anciennes.get(s._id) : null;
    if (!old) return { date: s.date, montant: s.montant, montantPaye: 0, vuPar: [] };
    gardees.add(s._id);
    if (toM(s.montant) < toM(old.montantPaye)) {
      throw new AppError(`Tranche ${i + 1} : le montant ne peut pas être inférieur à ce qui est déjà payé (${old.montantPaye} DT)`);
    }
    const memeDate = new Date(old.date).getTime() === s.date.getTime();
    return {
      _id: old._id, date: s.date, montant: s.montant, montantPaye: old.montantPaye, encaisseLe: old.encaisseLe || null,
      payeeLe: toM(old.montantPaye) >= toM(s.montant) ? (old.payeeLe || old.encaisseLe || new Date()) : null,
      vuPar: memeDate ? old.vuPar : [], // nouvelle date → la popup revient pour tout le monde
    };
  });
  for (const [id, e] of anciennes) {
    if (!gardees.has(id) && toM(e.montantPaye) > 0) {
      throw new AppError('Une tranche déjà (partiellement) payée ne peut pas être supprimée');
    }
  }
  vente.echeances = nouvelles.sort((a, b) => a.date - b.date);
};

/** Le reste à payer doit être couvert exactement par les tranches non soldées. */
const verifierCouverture = (vente) => {
  if (vente.statut === 'annule') return;
  const resteM = toM(vente.prix) - payeM(vente);
  if (resteM < 0) throw new AppError(`Le prix ne peut pas être inférieur au montant déjà payé (${fromM(payeM(vente))} DT)`);
  const duM = sommeM(vente.echeances || [], (e) => e.montant) - sommeM(vente.echeances || [], (e) => e.montantPaye);
  if (resteM > 0 && !(vente.echeances || []).some((e) => toM(e.montantPaye) < toM(e.montant))) {
    throw new AppError(`Reste à payer ${fromM(resteM)} DT : ajoutez au moins une tranche avec sa date d'échéance`);
  }
  if (duM !== resteM) {
    throw new AppError(`Les tranches restantes (${fromM(duM)} DT) doivent être égales au reste à payer (${fromM(resteM)} DT)`);
  }
};

const verifierCategorie = async (id) => {
  const c = await categorieOccasion(oid(id, 'Catégorie'));
  if (!c) throw new AppError('Catégorie occasion invalide (catégorie de la famille Vente occasion)');
};

const lireMode = (m) => (MODES.includes(m) ? m : 'ESPECES');

const champsAppareil = (body) => ({
  client: oid(body.client, 'Client'),
  categorie: oid(body.categorie, 'Catégorie'),
  objet: oid(body.objet, 'Objet'),
  marque: oid(body.marque, 'Marque'),
  modele: body.modele ? oid(body.modele, 'Modèle') : null,
  numeroSerie: String(body.numeroSerie || '').trim(),
  etat: String(body.etat || '').trim(),
  accessoires: String(body.accessoires || '').trim(),
  note: String(body.note || '').trim(),
});

const charger = async (id) => {
  const v = await VenteOccasion.findOne({ _id: oid(id), isDeleted: { $ne: true } });
  if (!v) throw new AppError('Vente occasion introuvable', 404);
  return v;
};
const avecDetails = (id) => VenteOccasion.findById(id).populate(POPULATE);

// ------------------------------------------------------------
/** Prix d'achat saisi (ventes hors stock) : null = inconnu. */
const lirePrixAchat = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const p = round3(v);
  if (!(p >= 0)) throw new AppError("Prix d'achat invalide");
  return p;
};

const create = async (body, userId) => {
  const boutique = requireBoutiqueId();
  // ✅ Appareil pris dans le stock occasion : ses informations remplissent la vente
  let appareil = null;
  if (body.stock) {
    appareil = await Stock.findOne({ _id: oid(body.stock, 'Appareil'), usage: 'occasion' }).lean();
    if (!appareil?.occasion) throw new AppError('Appareil occasion introuvable', 404);
    body = {
      ...body,
      categorie: appareil.categorie, objet: appareil.objet, marque: appareil.marque, modele: appareil.modele,
      numeroSerie: body.numeroSerie || appareil.occasion.numeroSerie,
      etat: body.etat || appareil.occasion.etat,
      accessoires: body.accessoires || appareil.occasion.accessoires,
    };
  }
  // ✅ Stock détaillé : l'appareil vendu sort obligatoirement du stock (coût exact).
  //    Il s'achète d'abord dans « Pièces & stock » → Nouveau → Appareil d'occasion.
  if (!appareil) {
    const params = await getParametres(boutique);
    if (params.modeStock === 'detaille') {
      throw new AppError("Stock détaillé : choisissez l'appareil dans le stock. S'il n'y est pas, achetez-le d'abord dans « Pièces & stock » (Nouveau → Appareil d'occasion).", 409, 'APPAREIL_STOCK_REQUIS');
    }
  }
  const data = champsAppareil(body);
  if (!data.etat) throw new AppError("L'état de l'appareil est obligatoire");
  await verifierCategorie(data.categorie);
  if (!(await Client.exists({ _id: data.client }))) throw new AppError('Client introuvable');

  const prix = round3(body.prix);
  if (!(prix > 0)) throw new AppError('Le prix de vente est obligatoire');
  const acompte = round3(body.acompte || 0);
  if (acompte < 0 || toM(acompte) > toM(prix)) throw new AppError("L'acompte doit être entre 0 et le prix de vente");
  const statut = body.statut === 'vendu' ? 'vendu' : 'reserve';
  if (acompte > 0) await assertPeriodeOuverte(boutique);

  const vente = new VenteOccasion({
    ...data, boutique, prix, statut, createdBy: userId,
    dateVente: statut === 'vendu' ? new Date() : null,
    paiements: acompte > 0 ? [{ montant: acompte, mode: lireMode(body.modePaiement), type: 'acompte', par: userId }] : [],
  });
  appliquerEcheances(vente, toM(prix) > toM(acompte) ? lireEcheances(body.echeances) : []);
  verifierCouverture(vente);
  // ✅ Appareil remis avec un reste = crédit accordé par l'employé (limite annuelle)
  const creditM = statut === 'vendu' ? toM(prix) - toM(acompte) : 0;
  if (creditM > 0) await creditEmploye.verifier({ userId, montant: fromM(creditM) });

  const year = new Date().getFullYear();
  const seq = await Counter.next(`occasion:${boutique}:${year}`);
  vente.numero = `VO-${year}-${String(seq).padStart(4, '0')}`;
  if (appareil) {
    // Sortie du stock au coût exact (prix d'achat + frais), dans la même transaction que la vente
    await withTransaction(async (session) => {
      const r = await occStock.sortirPourVente({ stockId: appareil._id, venteId: vente._id, userId, session });
      vente.stock = appareil._id;
      vente.cout = r.cout;
      await vente.save(so(session));
    });
  } else {
    const prixAchat = lirePrixAchat(body.prixAchat);
    if (prixAchat !== null) vente.cout = { prixAchat, fraisAppareil: 0, total: prixAchat, source: 'MANUEL' };
    await vente.save();
  }
  if (creditM > 0) {
    creditEmploye.noterSafe({ userId, source: 'occasion', ref: vente._id, numero: vente.numero, client: vente.client, montant: fromM(creditM), boutique });
  }
  return avecDetails(vente._id);
};

/** ✅ Prix d'achat d'une vente hors stock (ancienne vente, stock désactivé) : saisi ou effacé. */
const definirPrixAchat = async (id, body) => {
  const vente = await charger(id);
  if (vente.cout?.source === 'STOCK') throw new AppError("Appareil vendu depuis le stock : son coût est déjà exact", 409);
  const prixAchat = lirePrixAchat(body.prixAchat);
  vente.cout = prixAchat === null
    ? { prixAchat: null, fraisAppareil: 0, total: null, source: null }
    : { prixAchat, fraisAppareil: 0, total: prixAchat, source: 'MANUEL' };
  await vente.save();
  return avecDetails(vente._id);
};

/** ✅ Frais après la vente (pièce du stock ou frais payés) — déduits de la marge. */
const ajouterFrais = async (id, body, userId) => {
  await withTransaction(async (session) => {
    const vente = await VenteOccasion.findOne({ _id: oid(id), isDeleted: { $ne: true } }).session(session || null);
    if (!vente) throw new AppError('Vente occasion introuvable', 404);
    if (vente.statut === 'annule') throw new AppError('Vente annulée', 409);
    const params = await getParametres(vente.boutique, session);
    const ligne = await occStock.enregistrerFrais({
      body: { ...body, vente: vente._id }, params, session, userId, sourceId: vente._id, cible: vente.numero,
    });
    vente.frais.push(ligne);
    await vente.save(so(session));
  });
  return avecDetails(id);
};

const retirerFrais = async (id, fraisId, userId) => {
  await withTransaction(async (session) => {
    const vente = await VenteOccasion.findOne({ _id: oid(id), isDeleted: { $ne: true } }).session(session || null);
    if (!vente) throw new AppError('Vente occasion introuvable', 404);
    const f = (vente.frais || []).find((x) => String(x._id) === String(fraisId));
    if (!f) throw new AppError('Frais introuvable', 404);
    const params = await getParametres(vente.boutique, session);
    await occStock.annulerFrais({ f, params, session, userId, sourceId: vente._id });
    vente.frais.pull(f._id);
    await vente.save(so(session));
  });
  return avecDetails(id);
};

const update = async (id, body, userId = null) => {
  const vente = await charger(id);
  if (vente.statut === 'annule') throw new AppError('Vente annulée : modification impossible', 409);
  // ✅ Vente sans appareil du stock : on peut lui rattacher l'appareil depuis « Modifier »
  //    (il sort du stock au coût exact, qui remplace le prix d'achat saisi à la main)
  let appareil = null;
  if (body.stock) {
    if (vente.stock) throw new AppError('Un appareil du stock est déjà rattaché à cette vente', 409);
    appareil = await Stock.findOne({ _id: oid(body.stock, 'Appareil'), usage: 'occasion' }).lean();
    if (!appareil?.occasion) throw new AppError('Appareil occasion introuvable', 404);
    body = {
      ...body,
      categorie: appareil.categorie, objet: appareil.objet, marque: appareil.marque, modele: appareil.modele,
      numeroSerie: appareil.occasion.numeroSerie || body.numeroSerie || vente.numeroSerie,
      etat: body.etat || appareil.occasion.etat,
    };
  }
  delete body.stock;
  const data = champsAppareil({ ...vente.toObject(), ...body });
  if (!data.etat) throw new AppError("L'état de l'appareil est obligatoire");
  if (String(data.categorie) !== String(vente.categorie)) await verifierCategorie(data.categorie);
  Object.assign(vente, data);

  if (body.prix !== undefined) {
    const prix = round3(body.prix);
    if (!(prix > 0)) throw new AppError('Le prix de vente est obligatoire');
    vente.prix = prix;
  }
  const remiseMaintenant = body.statut === 'vendu' && vente.statut !== 'vendu';
  const repriseMaintenant = body.statut === 'reserve' && vente.statut === 'vendu';
  if (body.statut === 'vendu' || body.statut === 'reserve') {
    if (body.statut === 'vendu' && vente.statut !== 'vendu') vente.dateVente = new Date();
    if (body.statut === 'reserve') vente.dateVente = null;
    vente.statut = body.statut;
  }
  if (body.echeances !== undefined) {
    if (toM(vente.prix) > payeM(vente)) appliquerEcheances(vente, lireEcheances(body.echeances));
    else {
      // Tout est payé : on garde l'historique des tranches payées (montant = payé), les autres disparaissent
      vente.echeances = (vente.echeances || []).filter((e) => toM(e.montantPaye) > 0)
        .map((e) => { e.montant = e.montantPaye; e.payeeLe = e.payeeLe || e.encaisseLe || new Date(); return e; });
    }
  }
  verifierCouverture(vente);
  // ✅ Appareil remis maintenant avec un reste = crédit accordé (limite annuelle de l'employé)
  const creditRemiseM = remiseMaintenant ? Math.max(0, toM(vente.prix) - payeM(vente)) : 0;
  if (creditRemiseM > 0) await creditEmploye.verifier({ userId, montant: fromM(creditRemiseM), ref: vente._id });
  if (appareil) {
    // Sortie du stock et vente enregistrées ensemble
    await withTransaction(async (session) => {
      const r = await occStock.sortirPourVente({ stockId: appareil._id, venteId: vente._id, userId, session });
      vente.stock = appareil._id;
      vente.cout = r.cout;
      await vente.save(so(session));
    });
  } else {
    await vente.save();
  }
  if (creditRemiseM > 0) {
    creditEmploye.noterSafe({ userId, source: 'occasion', ref: vente._id, numero: vente.numero, client: vente.client, montant: fromM(creditRemiseM), boutique: vente.boutique });
  } else if (repriseMaintenant) creditEmploye.retirerSafe('occasion', vente._id); // l'appareil revient en réservation
  return avecDetails(vente._id);
};

/** Encaissement d'une tranche (ou d'un montant libre ≤ reste), réparti sur les échéances. */
const encaisser = async (id, body, userId) => {
  const vente = await charger(id);
  if (vente.statut === 'annule') throw new AppError('Vente annulée', 409);
  const montant = round3(body.montant);
  const resteM = toM(vente.prix) - payeM(vente);
  if (!(montant > 0)) throw new AppError('Montant invalide');
  if (toM(montant) > resteM) throw new AppError(`Le montant dépasse le reste à payer (${fromM(resteM)} DT)`);
  await assertPeriodeOuverte(vente.boutique);

  const maintenant = new Date();
  const repartition = [];
  vente.paiements.push({ date: maintenant, montant, mode: lireMode(body.mode), type: 'tranche', par: userId, note: String(body.note || '').trim() });
  let aRepartirM = toM(montant);
  // ✅ « Encaisser » à côté d'une tranche (modification) : cette tranche d'abord, le surplus aux plus anciennes
  const cible = body.echeance ? vente.echeances.find((e) => String(e._id) === String(body.echeance)) : null;
  if (body.echeance && !cible) throw new AppError('Tranche introuvable (enregistrez la vente puis réessayez)', 404);
  const ordre = [...vente.echeances].sort((a, b) => a.date - b.date);
  for (const e of cible ? [cible, ...ordre.filter((x) => x !== cible)] : ordre) {
    if (aRepartirM <= 0) break;
    const duM = toM(e.montant) - toM(e.montantPaye);
    if (duM <= 0) continue;
    const prisM = Math.min(duM, aRepartirM);
    e.montantPaye = fromM(toM(e.montantPaye) + prisM);
    e.encaisseLe = maintenant; // ✅ date exacte du paiement, même payé avant l'échéance
    if (prisM === duM) e.payeeLe = maintenant;
    repartition.push({ echeance: e._id, montant: fromM(prisM) });
    aRepartirM -= prisM;
  }
  vente.paiements[vente.paiements.length - 1].repartition = repartition;
  if (body.marquerVendu && vente.statut !== 'vendu') {
    vente.statut = 'vendu';
    vente.dateVente = new Date();
  }
  await vente.save();
  return avecDetails(vente._id);
};

/**
 * ✅ Annuler un encaissement fait par erreur (tranche ou acompte).
 *  - Le paiement reste dans l'historique (barré) ; une ligne « annulation » au montant
 *    négatif, même mode, le compense aujourd'hui → payé, reste et caisse corrigés.
 *  - Tranche : les échéances qu'il avait réglées redeviennent dues (exactement celles-là ;
 *    anciens paiements sans détail : les plus récentes d'abord).
 *  - Acompte : il n'était sur aucune tranche → une tranche du même montant, due aujourd'hui.
 *  - Droit : administrateur, ou la personne qui a encaissé, le jour même. Motif obligatoire.
 */
const annulerEncaissement = async (id, paiementId, body, user) => {
  const vente = await charger(id);
  if (vente.statut === 'annule') throw new AppError('Vente annulée', 409);
  const p = (vente.paiements || []).find((x) => String(x._id) === String(paiementId));
  if (!p) throw new AppError('Encaissement introuvable', 404);
  if (!['tranche', 'acompte'].includes(p.type) || !(toM(p.montant) > 0)) throw new AppError('Seul un acompte ou une tranche encaissée peut être annulé');
  if (p.annuleLe) throw new AppError('Cet encaissement est déjà annulé', 409);
  const motif = String(body.motif || '').trim();
  if (!motif) throw new AppError('Le motif est obligatoire (ex. : encaissé par erreur)');
  const admin = ['ADMIN', 'SUPER_ADMIN'].includes(user.role);
  const memeJour = new Date(p.date).toDateString() === new Date().toDateString();
  if (!admin && !(String(p.par?._id || p.par) === String(user._id) && memeJour)) {
    throw new AppError("Seul un administrateur peut annuler cet encaissement (ou la personne qui l'a fait, le jour même)", 403);
  }
  await assertPeriodeOuverte(vente.boutique);

  const maintenant = new Date();
  const montantM = toM(p.montant);
  const defaire = (e, m) => {
    e.montantPaye = fromM(Math.max(0, toM(e.montantPaye) - m));
    if (toM(e.montantPaye) < toM(e.montant)) e.payeeLe = null;
    if (toM(e.montantPaye) === 0) e.encaisseLe = null;
  };
  if (p.type === 'acompte') {
    vente.echeances.push({ date: maintenant, montant: fromM(montantM), montantPaye: 0, vuPar: [] });
  } else {
    let resteM = montantM;
    for (const r of p.repartition || []) {
      const e = vente.echeances.find((x) => String(x._id) === String(r.echeance));
      if (!e) continue;
      const m = Math.min(toM(r.montant), toM(e.montantPaye), resteM);
      defaire(e, m);
      resteM -= m;
    }
    for (const e of [...vente.echeances].sort((a, b) => b.date - a.date)) {
      if (resteM <= 0) break;
      const m = Math.min(toM(e.montantPaye), resteM);
      if (m > 0) { defaire(e, m); resteM -= m; }
    }
    if (resteM > 0) vente.echeances.push({ date: maintenant, montant: fromM(resteM), montantPaye: 0, vuPar: [] });
  }
  vente.echeances.sort((a, b) => a.date - b.date);
  p.annuleLe = maintenant;
  p.annulePar = user._id;
  p.motifAnnulation = motif;
  vente.paiements.push({
    date: maintenant, montant: -fromM(montantM), mode: p.mode, type: 'annulation', par: user._id,
    note: motif, annule: p._id, horsCaisse: !!p.horsCaisse,
  });
  await vente.save();
  return { vente: await avecDetails(vente._id), montant: fromM(montantM) };
};

/**
 * ✅ Primes sur bénéfice déjà données qui comptaient cette vente (cahier complémentaire §3.6) :
 * cible occasion (toute ou sa catégorie), total, ou sélection qui la contient ; vente remise
 * (base « net ») ou remise et soldée (base « clôturé ») dans la période de la prime.
 * Elles ne sont pas changées automatiquement (déjà validées, parfois payées) : on alerte.
 */
const primesConcernees = async (vente) => {
  if (vente.statut !== 'vendu' || !vente.dateVente) return [];
  const EcritureRemuneration = require('../models/EcritureRemuneration');
  const User = require('../models/User');
  const jour = (d) => new Date(d).toISOString().slice(0, 10);
  const remise = jour(vente.dateVente);
  const cloture = require('./statsOccasionService').dateCloture(vente);
  const catId = vente.categorie?._id || vente.categorie;
  const cat = catId ? new mongoose.Types.ObjectId(String(catId)) : null;
  const primes = await EcritureRemuneration.find({
    type: 'prime', statut: 'validee', annule: null,
    $or: [
      { 'sourceBenefice.cible': 'total' },
      { 'sourceBenefice.cible': 'occasion', 'sourceBenefice.categorie': { $in: [null, cat] } },
      { 'sourceBenefice.cible': 'selection', $or: [{ 'sourceBenefice.familles': 'VENTE_OCCASION' }, ...(cat ? [{ 'sourceBenefice.categories': cat }] : [])] },
    ],
  }).lean();
  const annulees = new Set((await EcritureRemuneration.find({ annule: { $in: primes.map((x) => x._id) } }).select('annule').lean()).map((x) => String(x.annule)));
  const dedans = (pr) => {
    const sb = pr.sourceBenefice; const du = jour(sb.du); const au = jour(sb.au);
    const d = sb.base === 'net' ? remise : cloture ? jour(cloture) : null;
    return d && d >= du && d <= au;
  };
  const liste = primes.filter((x) => !annulees.has(String(x._id)) && dedans(x));
  const users = await User.find({ _id: { $in: liste.map((x) => x.reparateur) } }).select('firstName lastName username').lean();
  const nom = new Map(users.map((u) => [String(u._id), `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username]));
  return liste.map((x) => ({
    id: String(x._id), collaborateur: nom.get(String(x.reparateur)) || '—', libelle: x.libelle, montant: x.montant,
    du: jour(x.sourceBenefice.du), au: jour(x.sourceBenefice.au), base: x.sourceBenefice.base === 'net' ? 'net' : 'cloture',
  }));
};

const annuler = async (id, body, userId) => {
  const vente = await charger(id);
  if (vente.statut === 'annule') throw new AppError('Vente déjà annulée', 409);
  const alertePrimes = await primesConcernees(vente);
  const motif = String(body.motif || '').trim();
  if (!motif) throw new AppError("Le motif d'annulation est obligatoire");
  const paye = fromM(payeM(vente));
  const rembourse = round3(body.rembourse || 0);
  if (rembourse < 0 || toM(rembourse) > toM(paye)) throw new AppError(`Le remboursement doit être entre 0 et ${paye} DT`);
  if (rembourse > 0) {
    await assertPeriodeOuverte(vente.boutique);
    vente.paiements.push({ montant: -rembourse, mode: lireMode(body.mode), type: 'remboursement', par: userId, note: motif });
  }
  vente.statut = 'annule';
  vente.annulation = { date: new Date(), par: userId, motif, rembourse };
  // ✅ Appareil sorti du stock : il y revient au même coût
  await withTransaction(async (session) => {
    await occStock.remettreEnStock({ vente, userId, session });
    await vente.save(so(session));
  });
  creditEmploye.retirerSafe('occasion', vente._id); // vente annulée : son crédit ne compte plus
  const res = await avecDetails(vente._id);
  // (propriété hors document : lue par le contrôleur, jamais enregistrée)
  Object.defineProperty(res, 'alertePrimes', { value: alertePrimes, enumerable: false });
  return res;
};

/** Suppression (admin) : seulement sans aucun paiement, sinon annuler. */
const supprimer = async (id) => {
  const vente = await charger(id);
  if ((vente.paiements || []).length) {
    throw new AppError('Cette vente a des paiements : annulez-la au lieu de la supprimer', 409);
  }
  vente.isDeleted = true;
  await withTransaction(async (session) => {
    if (vente.statut !== 'annule') await occStock.remettreEnStock({ vente, userId: vente.createdBy, session });
    await vente.save(so(session));
  });
  return vente;
};

const echeancesDues = (v, now = new Date()) =>
  (v.echeances || []).filter((e) => new Date(e.date) <= now && toM(e.montantPaye) < toM(e.montant));

const list = async (query = {}) => {
  const filtre = { isDeleted: { $ne: true } };
  if (['reserve', 'vendu', 'annule'].includes(query.statut)) filtre.statut = query.statut;
  // ✅ Période (date de création ; ventes transférées : date d'origine). du / au = AAAA-MM-JJ inclus
  const jour = (s, fin) => {
    const d = new Date(`${s}T${fin ? '23:59:59.999' : '00:00:00'}`);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const du = query.du ? jour(query.du, false) : null;
  const au = query.au ? jour(query.au, true) : null;
  if (du || au) filtre.createdAt = { ...(du ? { $gte: du } : {}), ...(au ? { $lte: au } : {}) };
  const q = String(query.q || '').trim();
  if (q) {
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const clients = await Client.find({ $or: [{ nom: re }, { phone: re }] }).select('_id').limit(200).lean();
    filtre.$or = [{ numero: re }, { numeroSerie: re }, { etat: re }, { client: { $in: clients.map((c) => c._id) } }];
  }
  if (query.enRetard === '1') {
    filtre.statut = { $ne: 'annule' };
    filtre['echeances.date'] = { $lte: new Date() }; // « non payée » : filtré ci-dessous
  }
  let data = await VenteOccasion.find(filtre).populate(POPULATE).sort({ createdAt: -1 }).limit(500);
  if (query.enRetard === '1') data = data.filter((v) => echeancesDues(v).length > 0);
  return data;
};

/** ✅ Export Excel : ventes demandées (lecture filtrée par le tenant : seulement les boutiques de l'utilisateur). */
const pourExport = async (ids) => {
  const liste = (Array.isArray(ids) ? ids : []).filter((id) => mongoose.isValidObjectId(id)).slice(0, 5000);
  if (!liste.length) throw new AppError('Aucune vente à exporter', 400, 'EXPORT_VIDE');
  return VenteOccasion.find({ _id: { $in: liste }, isDeleted: { $ne: true } }).populate(POPULATE).sort({ createdAt: -1 });
};

/** Échéances arrivées et non payées que cet utilisateur n'a pas encore vues. */
const alertes = async (userId) => {
  const now = new Date();
  const ventes = await VenteOccasion.find({
    isDeleted: { $ne: true },
    statut: { $ne: 'annule' },
    echeances: { $elemMatch: { date: { $lte: now }, vuPar: { $ne: userId } } },
  }).populate(POPULATE.slice(0, 5)).select('numero client categorie objet marque modele prix paiements statut echeances boutique').limit(100);
  const lignes = [];
  for (const v of ventes) {
    for (const e of echeancesDues(v, now)) {
      if ((e.vuPar || []).some((u) => String(u) === String(userId))) continue;
      lignes.push({
        vente: v._id,
        echeance: e._id,
        numero: v.numero,
        client: v.client?.nom || '—',
        telephone: v.client?.phone || '',
        appareil: [v.marque?.nom, v.modele?.nom].filter(Boolean).join(' ') || v.objet?.nom || '—',
        date: e.date,
        du: fromM(toM(e.montant) - toM(e.montantPaye)),
        reste: v.reste,
        statut: v.statut,
      });
    }
  }
  return lignes.sort((a, b) => new Date(a.date) - new Date(b.date));
};

/** Marque des échéances comme vues par l'utilisateur (la popup ne revient plus pour lui). */
const marquerVu = async (userId, items) => {
  const liste = (Array.isArray(items) ? items : []).slice(0, 200)
    .filter((x) => mongoose.isValidObjectId(x?.vente) && mongoose.isValidObjectId(x?.echeance));
  // Lecture filtrée par le tenant (boutiques de l'utilisateur), puis écriture directe :
  // « vu » est une préférence personnelle, autorisée aussi en vue « Toutes les boutiques ».
  const autorisees = new Set((await VenteOccasion.find({ _id: { $in: liste.map((x) => x.vente) } }).select('_id').lean())
    .map((v) => String(v._id)));
  for (const x of liste) {
    if (!autorisees.has(String(x.vente))) continue;
    await VenteOccasion.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(String(x.vente)), 'echeances._id': new mongoose.Types.ObjectId(String(x.echeance)) },
      { $addToSet: { 'echeances.$.vuPar': new mongoose.Types.ObjectId(String(userId)) } }
    );
  }
  return liste.length;
};

/**
 * Paiements de ventes occasion d'une boutique sur [from, to] (pour la caisse).
 *   total / details = espèces (remboursements en négatif) ; autresModes = info.
 */
const paiementsCaisse = async (boutique, from, to) => {
  const ventes = await VenteOccasion.find({
    boutique,
    paiements: { $elemMatch: { date: { $gte: from, $lte: to } } },
  }).select('numero paiements').lean();
  let totalM = 0;
  const details = [];
  const autresM = {};
  for (const v of ventes) {
    for (const p of v.paiements || []) {
      const d = new Date(p.date);
      if (d < from || d > to || p.horsCaisse) continue;
      const m = toM(p.montant);
      if ((p.mode || 'ESPECES') === 'ESPECES') {
        totalM += m;
        details.push({ venteOccasion: v._id, numero: v.numero, montant: fromM(m) });
      } else {
        autresM[p.mode] = (autresM[p.mode] || 0) + m;
      }
    }
  }
  return {
    total: fromM(totalM),
    details,
    autresModes: Object.fromEntries(Object.entries(autresM).map(([k, m]) => [k, fromM(m)])),
  };
};

module.exports = {
  OCCASION_RE, referentiel, ajouterEtat, create, update, encaisser, annulerEncaissement, annuler, supprimer, list, alertes, marquerVu,
  paiementsCaisse, pourExport, definirPrixAchat, ajouterFrais, retirerFrais,
  getOne: async (id) => { await charger(id); return avecDetails(id); },
};
