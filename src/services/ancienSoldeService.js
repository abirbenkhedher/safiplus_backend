const mongoose = require('mongoose');
const AncienSolde = require('../models/AncienSolde');
const Counter = require('../models/Counter');
const { withTransaction, so } = require('./transaction');
const { toM, fromM } = require('../utils/money');
const { AppError } = require('../utils/appError');
const { getTenant } = require('../config/tenantContext');

// ============================================================
// ✅ Cahier V1.9 §14 — Anciennes créances / dettes sans document
//   Voir models/AncienSolde.js. Le montant entre dans le « Reste à payer » du client ou du
//   fournisseur (crédit libre), dans son relevé et ses échéances ; rien d'autre ne bouge.
//   Règlement : POST /reglements (client) ou /achats/reglements (fournisseur) avec ancienSolde.
// ============================================================
const LIBELLES = { OUVERTURE: "Solde d'ouverture", CREDIT_LIBRE: 'Crédit sans facture', REGULARISATION: 'Régularisation' };
const ws = (q, session) => (session ? q.session(session) : q);
const OID = (x) => new mongoose.Types.ObjectId(String(x));
const estAdmin = (user) => ['ADMIN', 'SUPER_ADMIN'].includes(user?.role);

/** Reste dû par l'ancien solde (millimes) : négatif pour une régularisation qui diminue. */
const resteM = (a) => {
  if (a.statut !== 'valide') return 0;
  return a.sens === 'DIMINUE' ? -toM(a.montant) : toM(a.montant) - toM(a.montantRegle);
};
const libelle = (a) => `${LIBELLES[a.type] || 'Ancien solde'} ${a.numero}${a.referenceExterne ? ` (réf. ${a.referenceExterne})` : ''}`;

/** Anciens soldes valides des tiers (scope boutique courant) : Map tiersId → liste. */
const parTiers = async (tiers, ids = null, session = null) => {
  const champ = tiers === 'client' ? 'client' : 'fournisseurRef';
  const f = { tiers, statut: 'valide', [champ]: ids ? { $in: ids } : { $ne: null } };
  const list = await ws(AncienSolde.find(f).lean(), session);
  const m = new Map();
  list.forEach((a) => { const k = String(a[champ]); if (!m.has(k)) m.set(k, []); m.get(k).push(a); });
  return m;
};

/** Tous (annulés compris) pour l'historique d'un tiers. */
const historique = (tiers, id) => AncienSolde.find({ tiers, [tiers === 'client' ? 'client' : 'fournisseurRef']: OID(id) })
  .populate('createdBy annulePar', 'username firstName lastName').sort({ dateOrigine: 1, createdAt: 1 }).lean();

const numero = async (boutique, session) => {
  const year = new Date().getFullYear();
  const c = await Counter.findOneAndUpdate({ _id: `ancienSolde:${boutique}:${year}` }, { $inc: { seq: 1 } }, so(session, { new: true, upsert: true }));
  return `AS-${year}-${String(c.seq).padStart(4, '0')}`;
};

const boutiqueCible = (demandee) => {
  const ctx = getTenant() || {};
  const allowed = (ctx.allowed || ctx.boutiques || []).map(String);
  const b = demandee ? String(demandee) : (ctx.boutique ? String(ctx.boutique) : (allowed.length === 1 ? allowed[0] : ''));
  if (!b) throw new AppError('Choisissez la boutique concernée', 400, 'BOUTIQUE_REQUIRED');
  if (!mongoose.isValidObjectId(b) || !allowed.includes(b)) throw new AppError("Vous n'avez pas accès à cette boutique", 403);
  return OID(b);
};

const dateJour = (v, nom) => {
  if (!v) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? new Date(`${v}T12:00:00`) : new Date(v);
  if (Number.isNaN(d.getTime())) throw new AppError(`${nom} invalide`);
  return d;
};

/** Crédit libre actuel du tiers dans une boutique (millimes). */
const creditLibreM = async (tiers, id, boutique) => {
  const { dansPortee } = require('./compteClientService');
  return dansPortee(String(boutique), async () => {
    if (tiers === 'client') {
      const c = require('./compteClientService');
      const x = (await c.calculer([OID(id)])).get(String(id));
      return x ? toM(c.formater(x).creditLibre) : 0;
    }
    const c = require('./compteFournisseurService');
    const x = (await c.calculer([OID(id)])).get(String(id));
    return x ? toM(c.formater(x).creditLibre) : 0;
  });
};

const creer = async (tiers, tiersId, body = {}, user) => {
  if (!['client', 'fournisseur'].includes(tiers)) throw new AppError('Tiers invalide');
  if (!mongoose.isValidObjectId(tiersId)) throw new AppError(tiers === 'client' ? 'Client invalide' : 'Fournisseur invalide');
  const Modele = tiers === 'client' ? require('../models/Client') : require('../models/Fournisseur');
  const t = await Modele.findById(tiersId).select('_id nom').lean();
  if (!t) throw new AppError(tiers === 'client' ? 'Client introuvable' : 'Fournisseur introuvable', 404);

  const type = AncienSolde.TYPES.includes(body.type) ? body.type : 'OUVERTURE';
  const sens = type === 'REGULARISATION' && body.sens === 'DIMINUE' ? 'DIMINUE' : 'AUGMENTE';
  if (type === 'REGULARISATION' && !estAdmin(user)) throw new AppError("Seul un administrateur peut saisir une régularisation", 403);
  const montantM = toM(body.montant);
  if (!(montantM > 0)) throw new AppError('Montant invalide');
  const motif = String(body.motif || '').trim();
  if (!motif) throw new AppError('Le motif est obligatoire');
  const dateOrigine = dateJour(body.dateOrigine, "Date d'origine") || new Date();
  if (dateOrigine > new Date(Date.now() + 864e5)) throw new AppError("La date d'origine ne peut pas être dans le futur");
  const boutique = boutiqueCible(body.boutique);
  if (sens === 'DIMINUE') {
    const libre = await creditLibreM(tiers, tiersId, boutique);
    if (montantM > libre) throw new AppError(`La régularisation (${fromM(montantM)}) dépasse le reste à payer dans cette boutique (${fromM(libre)})`, 409);
  }

  return withTransaction(async (session) => {
    const a = new AncienSolde({
      numero: await numero(boutique, session), boutique, tiers,
      client: tiers === 'client' ? t._id : null, fournisseurRef: tiers === 'fournisseur' ? t._id : null,
      type, sens, dateOrigine, montant: fromM(montantM), motif,
      observation: String(body.observation || '').trim(),
      dateEcheance: dateJour(body.dateEcheance, "Date d'échéance"),
      referenceExterne: String(body.referenceExterne || '').trim(),
      createdBy: user._id,
    });
    await a.save(so(session));
    return a;
  });
};

const annuler = async (id, motif, user) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Ancien solde invalide');
  if (!String(motif || '').trim()) throw new AppError("Le motif d'annulation est obligatoire");
  const a = await AncienSolde.findOne({ _id: id });
  if (!a) throw new AppError('Ancien solde introuvable', 404);
  if (a.statut !== 'valide') throw new AppError('Déjà annulé', 409);
  if (toM(a.montantRegle) > 0) throw new AppError(`${a.numero} a déjà reçu ${fromM(toM(a.montantRegle))} de règlements : annulez-les d'abord`, 409);
  a.statut = 'annule';
  a.motifAnnulation = String(motif).trim();
  a.annuleLe = new Date();
  a.annulePar = user._id;
  await a.save();
  return a;
};

/** Un règlement paie (une partie de) l'ancien solde : contrôles + montantRegle augmenté. */
const imputer = async (session, id, montantM, { tiers, tiersId, boutique }) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Ancien solde invalide');
  const a = await ws(AncienSolde.findOne({ _id: id }), session);
  if (!a || a.statut !== 'valide') throw new AppError('Ancien solde introuvable ou annulé', 404);
  if (a.tiers !== tiers || String(tiers === 'client' ? a.client : a.fournisseurRef) !== String(tiersId)) throw new AppError("Cet ancien solde n'appartient pas à ce " + tiers);
  if (a.sens === 'DIMINUE') throw new AppError('Une régularisation en diminution ne se règle pas');
  if (String(a.boutique) !== String(boutique)) throw new AppError(`Réglez ${a.numero} depuis la boutique où il a été saisi`, 409);
  const reste = resteM(a);
  if (montantM > reste) throw new AppError(`Montant (${fromM(montantM)}) supérieur au reste de ${a.numero} (${fromM(reste)})`, 409);
  await AncienSolde.updateOne({ _id: a._id }, { $inc: { montantRegle: fromM(montantM) } }, so(session));
  return a;
};

/** Annulation / rejet d'un règlement qui payait un ancien solde. */
const desimputer = async (session, id, montant) => {
  if (!id) return;
  await AncienSolde.updateOne({ _id: id }, { $inc: { montantRegle: -Math.abs(Number(montant) || 0) } }, so(session));
};

/** Ligne lisible (compte du tiers). */
const formater = (a, nomUser = () => '') => ({
  _id: a._id, numero: a.numero, type: a.type, libelleType: LIBELLES[a.type], sens: a.sens, dateOrigine: a.dateOrigine,
  montant: a.montant, montantRegle: a.montantRegle || 0, reste: fromM(Math.max(0, resteM(a))), motif: a.motif, observation: a.observation || '',
  dateEcheance: a.dateEcheance || null, referenceExterne: a.referenceExterne || '', statut: a.statut, motifAnnulation: a.motifAnnulation || '',
  par: nomUser(a.createdBy), libelle: libelle(a),
});

module.exports = { creer, annuler, imputer, desimputer, parTiers, historique, resteM, libelle, formater, LIBELLES };
