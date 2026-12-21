const mongoose = require('mongoose');
const CreditEmploye = require('../models/CreditEmploye');
const AlerteCredit = require('../models/AlerteCredit');
const User = require('../models/User');
const { AppError } = require('../utils/appError');
const logger = require('../config/logger');

// ============================================================
// ✅ LIMITE DE CRÉDIT CLIENT PAR EMPLOYÉ (annuelle)
//  - User.plafondCredit (DT par année civile ; null = pas de limite). Les administrateurs
//    ne sont jamais limités (leurs crédits sont quand même notés).
//  - Compte : réparation sortie avec un reste, vente comptoir payée en partie,
//    vente occasion remise (vendue) avec un reste, accordés dans l'année.
//  - ✅ Ce qui compte = ce que le client DOIT ENCORE sur ces documents : quand le client paie,
//    la limite de l'employé se libère d'autant (crédit noté 200, client paie 200 → 0 utilisé).
//  - Dépasser la limite est BLOQUÉ (409 PLAFOND_CREDIT).
//  - Limite atteinte → alerte pour les administrateurs, une seule fois par administrateur.
// ============================================================
const toM = (v) => Math.round((Number(v) || 0) * 1000);
const fromM = (m) => Math.round(m) / 1000;
const anneeDe = (d = new Date()) => new Date(d).getFullYear();
const ROLES_ADMIN = ['ADMIN', 'SUPER_ADMIN'];
const oid = (v) => new mongoose.Types.ObjectId(String(v?._id || v));

const chargerUser = async (userId) => User.findById(userId).select('firstName lastName username role plafondCredit').lean();
const nomDe = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ') || u?.username || '';
const limite = (u) => (u && !ROLES_ADMIN.includes(u.role) && u.plafondCredit !== null && u.plafondCredit !== undefined
  ? Number(u.plafondCredit) : null);

/**
 * Reste dû AUJOURD'HUI sur chaque document noté : Map(ref → millimes).
 * Lu sans filtre de boutique (les ids viennent du journal de la société) : un paiement fait
 * dans une autre boutique libère aussi la limite.
 */
const restesActuels = async (lignes) => {
  const { runAsSystem } = require('../config/tenantContext');
  const ids = (src) => lignes.filter((l) => l.source === src).map((l) => l.ref);
  const map = new Map();
  await runAsSystem(async () => {
    const [reps, occs, docs] = await Promise.all([
      ids('reparation').length ? require('../models/Reparation').find({ _id: { $in: ids('reparation') } }) : [],
      ids('occasion').length ? require('../models/VenteOccasion').find({ _id: { $in: ids('occasion') } }) : [],
      ids('vente').length ? require('../models/DocumentVente').find({ _id: { $in: ids('vente') } }).lean() : [],
    ]);
    reps.forEach((r) => map.set(String(r._id), r.isDeleted ? 0 : Math.max(0, toM(r.prixTotal) - toM(r.acompte))));
    occs.forEach((v) => map.set(String(v._id), v.isDeleted ? 0 : toM(v.reste)));
    if (docs.length) {
      const infos = await require('./venteService').infosPaiementMany(docs);
      docs.forEach((d) => map.set(String(d._id), d.statut !== 'valide' || d.isDeleted ? 0 : toM(infos.get(String(d._id))?.reste)));
      // ✅ V1.9 §18 : réglage de la boutique « titres en cours dans les plafonds »
      const { getParametres } = require('./atelierService');
      const avecTitres = new Set();
      for (const b of [...new Set(docs.map((d) => String(d.boutique)))]) {
        if ((await getParametres(b))?.commerce?.titresDansPlafond) avecTitres.add(b);
      }
      const cibles = docs.filter((d) => avecTitres.has(String(d.boutique)) && d.statut === 'valide');
      if (cibles.length) {
        const regs = await require('../models/Reglement').find({
          'affectations.document': { $in: cibles.map((d) => d._id) }, statut: 'valide',
          mode: { $in: ['CHEQUE', 'TRAITE'] }, etatCheque: { $in: ['en_portefeuille', 'remis_banque'] },
        }).select('affectations').lean();
        const ids = new Set(cibles.map((d) => String(d._id)));
        regs.forEach((r) => r.affectations.forEach((a) => {
          if (ids.has(String(a.document))) map.set(String(a.document), (map.get(String(a.document)) || 0) + toM(a.montant));
        }));
      }
    }
  });
  return map;
};

/** Crédits de l'année avec ce que le client doit encore (du ≤ montant accordé). */
const lignesAnnee = async (userId, annee, saufRef = null) => {
  // ✅ Toutes les années : un crédit de l'an dernier encore impayé bloque aussi (annee ignorée)
  const filtre = { user: oid(userId), annule: { $ne: true } };
  if (saufRef) filtre.ref = { $ne: oid(saufRef) };
  const lignes = await CreditEmploye.find(filtre).populate('client', 'nom phone').sort({ date: -1 }).lean();
  const restes = await restesActuels(lignes);
  return lignes.map((l) => {
    const r = restes.get(String(l.ref));
    const duM = Math.min(toM(l.montant), r === undefined ? toM(l.montant) : r); // document introuvable : on garde l'accordé
    return { ...l, du: fromM(duM), rembourse: fromM(toM(l.montant) - duM) };
  });
};

/** Crédit encore dû par les clients de l'employé (toutes années, sans le document `saufRef`). */
const utiliseM = async (userId, annee, saufRef = null) => (await lignesAnnee(userId, annee, saufRef))
  .reduce((t, l) => t + toM(l.du), 0);

/** Situation de l'employé : { plafond, utilise, reste, atteint, annee }. */
const resume = async (userId, annee = anneeDe()) => {
  const u = await chargerUser(userId);
  const plafond = limite(u);
  const utilM = await utiliseM(userId, annee);
  return {
    annee,
    plafond,
    utilise: fromM(utilM),
    reste: plafond === null ? null : fromM(Math.max(0, toM(plafond) - utilM)),
    atteint: plafond !== null && utilM >= toM(plafond),
  };
};

/**
 * À appeler AVANT d'enregistrer : refuse si ce crédit fait dépasser la limite.
 * (Le même document déjà noté n'est pas compté deux fois.)
 */
const verifier = async ({ userId, montant, ref = null }) => {
  const mM = toM(montant);
  if (mM <= 0 || !userId) return;
  const u = await chargerUser(userId);
  const plafond = limite(u);
  if (plafond === null) return;
  const dejaM = await utiliseM(userId, anneeDe(), ref);
  if (dejaM + mM > toM(plafond)) {
    const resteM = Math.max(0, toM(plafond) - dejaM);
    throw new AppError(
      `Limite de crédit atteinte : les clients de ${nomDe(u)} doivent encore ${fromM(dejaM).toFixed(3)} DT de crédit `
      + `(limite ${Number(plafond).toFixed(3)} DT, il reste ${fromM(resteM).toFixed(3)} DT). `
      + `Ce crédit de ${fromM(mM).toFixed(3)} DT est refusé : faites payer le client (ou encaissez d'anciens crédits) ou demandez à un administrateur.`,
      409, 'PLAFOND_CREDIT',
    );
  }
};

/**
 * Alerte admin quand la limite est atteinte. Elle revient (vue par personne → remise à zéro) :
 *  - à chaque NOUVELLE atteinte : la limite s'était libérée (clients qui paient) puis est de nouveau atteinte ;
 *  - quand l'administrateur change la limite et qu'elle est atteinte.
 */
const alerterSiAtteint = async (userId, { nouvelleAtteinte = false } = {}) => {
  const u = await chargerUser(userId);
  const plafond = limite(u);
  if (plafond === null) return;
  const annee = anneeDe();
  const utilM = await utiliseM(userId, annee);
  if (utilM < toM(plafond)) return;
  const ex = await AlerteCredit.findOne({ user: u._id, annee });
  if (!ex) {
    await AlerteCredit.create({ user: u._id, annee, plafond, utilise: fromM(utilM) });
  } else if (nouvelleAtteinte || toM(ex.plafond) !== toM(plafond)) {
    ex.plafond = plafond; ex.utilise = fromM(utilM); ex.vuPar = [];
    ex.markModified('updatedAt');
    await ex.save();
  } else {
    ex.utilise = fromM(utilM);
    await ex.save();
  }
};

/**
 * À appeler APRÈS l'enregistrement du document : note (ou met à jour) le crédit accordé.
 * montant ≤ 0 → le document ne compte plus (payé / plus de crédit).
 */
const noter = async ({ userId, source, ref, numero = '', client = null, montant, boutique = null }) => {
  if (!userId || !ref) return;
  const mM = toM(montant);
  const ex = await CreditEmploye.findOne({ source, ref: oid(ref) });
  // Encore dû AVANT ce crédit : sert à savoir si la limite est atteinte maintenant (nouvelle atteinte)
  const u = mM > 0 ? await chargerUser(userId) : null;
  const plafond = limite(u);
  const avantM = plafond !== null ? await utiliseM(userId, anneeDe(), ref) : 0;
  if (mM <= 0) {
    if (ex && !ex.annule) { ex.annule = true; await ex.save(); }
    return;
  }
  if (ex) {
    Object.assign(ex, { user: oid(userId), montant: fromM(mM), numero, annule: false, ...(client ? { client } : {}) });
    if (ex.annee !== anneeDe()) { ex.annee = anneeDe(); ex.date = new Date(); }
    await ex.save();
  } else {
    await CreditEmploye.create({
      user: oid(userId), annee: anneeDe(), source, ref: oid(ref), numero, client: client || null, montant: fromM(mM), boutique,
    });
  }
  if (plafond !== null) await alerterSiAtteint(userId, { nouvelleAtteinte: avantM < toM(plafond) && avantM + mM >= toM(plafond) });
};

/** Version « ne bloque jamais » de noter (le document est déjà enregistré). */
const noterSafe = (args) => noter(args).catch((e) => logger.error(`creditEmploye.noter: ${e.message}`));

/** Le document est annulé / n'est plus sorti : son crédit ne compte plus. */
const retirer = async (source, ref) => {
  if (!ref) return;
  await CreditEmploye.updateOne({ source, ref: oid(ref), annule: false }, { $set: { annule: true } });
};
const retirerSafe = (source, ref) => retirer(source, ref).catch((e) => logger.error(`creditEmploye.retirer: ${e.message}`));

/** Admin : tous les employés limités avec leur situation (année en cours). */
const liste = async (annee = anneeDe()) => {
  const users = await User.find({ plafondCredit: { $ne: null }, role: { $nin: ROLES_ADMIN } })
    .select('firstName lastName username role plafondCredit isActive').lean();
  return Promise.all(users.map(async (u) => ({ user: u._id, nom: nomDe(u), role: u.role, ...(await resume(u._id, annee)) })));
};

/** Détail des crédits accordés par un employé (encore dus d'abord, puis les plus récents). */
const detail = async (userId, annee = anneeDe()) => (await lignesAnnee(userId, annee))
  .sort((a, b) => (b.du > 0) - (a.du > 0) || new Date(b.date) - new Date(a.date)).slice(0, 200);

/** Alertes non vues par cet administrateur. */
const alertes = async (adminId) => {
  const l = await AlerteCredit.find({ annee: anneeDe(), vuPar: { $ne: oid(adminId) } })
    .populate('user', 'firstName lastName username role plafondCredit').lean();
  return Promise.all(l.filter((a) => a.user).map(async (a) => ({
    _id: a._id, user: a.user._id, nom: nomDe(a.user), date: a.updatedAt, ...(await resume(a.user._id, a.annee)),
  })));
};

const marquerVues = async (ids, adminId) => {
  const ok = (Array.isArray(ids) ? ids : []).filter((x) => mongoose.isValidObjectId(x)).map(oid);
  if (!ok.length) return 0;
  const r = await AlerteCredit.updateMany({ _id: { $in: ok } }, { $addToSet: { vuPar: oid(adminId) } });
  return r.modifiedCount || 0;
};

module.exports = {
  resume, verifier, noter, noterSafe, retirer, retirerSafe, liste, detail, alertes, marquerVues, alerterSiAtteint,
};
