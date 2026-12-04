const mongoose = require('mongoose');
const CommandeFournisseur = require('../models/CommandeFournisseur');
const ReceptionFournisseur = require('../models/ReceptionFournisseur');
const ReglementFournisseur = require('../models/ReglementFournisseur');
const AvoirFournisseur = require('../models/AvoirFournisseur');
const Depense = require('../models/Depense');
const Stock = require('../models/Stock');
const Fournisseur = require('../models/Fournisseur');
const Counter = require('../models/Counter');
const valorisation = require('./valorisationService');
const { getParametres, requireBoutiqueId } = require('./atelierService');
const { withTransaction, so } = require('./transaction');
const { toM, fromM, round3 } = require('../utils/money');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ ACHATS — lot B (cahier « Améliorations Commerce » §2.1, côté achat)
//   Bon de commande → bon(s) de réception (entrée en stock, partielle possible)
//   → facture d'achat (sans nouvelle entrée ; correction du coût si le prix change)
//   → règlements fournisseur (dette) ; retours / avoirs fournisseur.
// ============================================================
const Q = (x) => Math.round(Number(x || 0) * 1000); // quantités en millièmes
const ws = (q, session) => (session ? q.session(session) : q);
const oid = (id, label = 'Identifiant') => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(`${label} invalide`);
  return id;
};

const numero = async (prefix, cle, boutique, session) => {
  const year = new Date().getFullYear();
  const c = await Counter.findOneAndUpdate(
    { _id: `${cle}:${boutique}:${year}` }, { $inc: { seq: 1 } }, so(session, { new: true, upsert: true })
  );
  return `${prefix}-${year}-${String(c.seq).padStart(4, '0')}`;
};

// ------------------------------------------------------------
// Bons de réception
// ------------------------------------------------------------
/** Reste à recevoir de chaque ligne du bon de commande (millièmes). */
const restesCommande = async (cmd, session = null) => {
  const recs = await ws(ReceptionFournisseur.find({ commande: cmd._id, statut: { $in: ['valide', 'facture'] } })
    .select('lignes.ligneCommande lignes.quantite').lean(), session);
  const recu = new Map();
  recs.forEach((r) => r.lignes.forEach((l) => {
    if (l.ligneCommande) recu.set(String(l.ligneCommande), (recu.get(String(l.ligneCommande)) || 0) + Q(l.quantite));
  }));
  return {
    recu,
    restes: new Map(cmd.lignes.map((l) => [String(l._id), Math.max(0, Q(l.quantite) - (recu.get(String(l._id)) || 0))])),
    nbReceptions: recs.length,
  };
};

/** Statut du bon de commande après une réception / annulation. */
const majCommande = async (cmdId, session) => {
  const cmd = await ws(CommandeFournisseur.findById(cmdId), session);
  if (!cmd || !['valide', 'recue'].includes(cmd.statut) || cmd.depense) return;
  const { recu, restes } = await restesCommande(cmd, session);
  const complet = [...restes.values()].every((r) => r === 0);
  const partiel = !complet && recu.size > 0 && [...recu.values()].some((v) => v > 0);
  await CommandeFournisseur.updateOne(
    { _id: cmd._id }, { $set: { statut: complet ? 'recue' : 'valide', receptionPartielle: partiel } }, so(session)
  );
};

/**
 * Réception (totale ou partielle) d'un bon de commande validé : entrée en stock
 * au prix HT du bon de commande. lignes = [{ ligne: _id ligne BC, quantite }] (absent = tout le reste).
 */
const receptionner = async (commandeId, body, userId) => {
  const pre = await CommandeFournisseur.findOne({ _id: oid(commandeId), isDeleted: false }).lean();
  if (!pre) throw new AppError('Bon de commande introuvable', 404);
  if (pre.depense) throw new AppError('Bon de commande déjà facturé en entier (ancienne méthode) : rien à réceptionner', 409);
  if (pre.statut !== 'valide') throw new AppError(pre.statut === 'recue' ? 'Tout est déjà reçu' : `Bon de commande ${pre.statut}`, 409);
  return withTransaction(async (session) => {
    // Verrou : deux réceptions simultanées entrent en conflit (transaction rejouée)
    const cmd = await CommandeFournisseur.findOneAndUpdate(
      { _id: pre._id, statut: 'valide', depense: null }, { $currentDate: { updatedAt: true } }, so(session, { new: true })
    );
    if (!cmd) throw new AppError('Bon de commande déjà traité', 409);
    const { restes } = await restesCommande(cmd, session);
    const demandes = Array.isArray(body.lignes) && body.lignes.length
      ? body.lignes.map((x) => ({ ligne: String(x.ligne), quantite: Number(x.quantite) }))
      : cmd.lignes.map((l) => ({ ligne: String(l._id), quantite: restes.get(String(l._id)) / 1000 }));
    const lignes = [];
    for (const d of demandes) {
      if (!(d.quantite > 0)) continue;
      const lc = cmd.lignes.id(d.ligne);
      if (!lc) throw new AppError('Ligne du bon de commande introuvable');
      const reste = restes.get(String(lc._id));
      if (Q(d.quantite) > reste) {
        throw new AppError(`« ${lc.designation} » : ${d.quantite} reçu(s) mais reste à recevoir ${reste / 1000} sur ${lc.quantite}`, 409, 'RESTE_DEPASSE');
      }
      lignes.push({ ligneCommande: lc._id, stock: lc.stock, designation: lc.designation, quantite: d.quantite, prixUnitaire: lc.prixUnitaire, tauxTVA: lc.tauxTVA });
    }
    if (!lignes.length) throw new AppError('Aucune quantité reçue');
    const params = await getParametres(cmd.boutique, session);
    const rec = new ReceptionFournisseur({
      numero: await numero('BRF', 'receptionFournisseur', cmd.boutique, session),
      boutique: cmd.boutique, commande: cmd._id, fournisseurRef: cmd.fournisseurRef, fournisseur: cmd.fournisseur,
      lignes, observation: String(body.observation || ''), createdBy: userId, modeStockApplique: params.modeStock,
    });
    for (const l of rec.lignes) {
      if (!l.stock) continue;
      const st = await ws(Stock.findById(l.stock).select('boutique').lean(), session);
      if (!st || String(st.boutique) !== String(cmd.boutique)) throw new AppError(`« ${l.designation} » : article introuvable ou d'une autre boutique`);
      const e = await valorisation.entree({
        stockId: l.stock, quantite: l.quantite, coutUnitaire: l.prixUnitaire, params, session, userId,
        type: 'ENTREE_ACHAT', motif: `Réception ${rec.numero} (${cmd.numero})`, sourceType: 'ReceptionFournisseur', sourceId: rec._id,
        lotSource: `RECEP:${rec._id}:${l._id}`, majDernierCout: true,
      });
      l.mouvementStock = e.mouvementId;
    }
    await rec.save(so(session));
    await majCommande(cmd._id, session);
    return rec;
  });
};

/** Annulation d'un bon de réception non facturé : la marchandise ressort, le reste à recevoir revient. */
const annulerReception = async (id, motif, userId) => {
  if (!String(motif || '').trim()) throw new AppError("Le motif d'annulation est obligatoire");
  const pre = await ReceptionFournisseur.findById(oid(id)).lean();
  if (!pre) throw new AppError('Bon de réception introuvable', 404);
  if (pre.statut === 'facture') throw new AppError("Bon de réception déjà repris par une facture d'achat : supprimez ou annulez d'abord la facture", 409);
  if (pre.statut !== 'valide') throw new AppError('Bon de réception déjà annulé', 409);
  return withTransaction(async (session) => {
    const rec = await ReceptionFournisseur.findOneAndUpdate(
      { _id: pre._id, statut: 'valide' },
      { $set: { statut: 'annule', motifAnnulation: String(motif).trim(), annuleLe: new Date(), annulePar: userId } },
      so(session, { new: true })
    );
    if (!rec) throw new AppError('Bon de réception déjà traité', 409);
    const params = await getParametres(rec.boutique, session);
    const physique = (rec.modeStockApplique || params.modeStock) !== 'desactive';
    for (const l of rec.lignes) {
      if (!l.stock) continue;
      await valorisation.annulerEntree({
        stockId: l.stock, quantite: l.quantite, coutUnitaire: l.prixUnitaire, params, physique, session, userId,
        motif: `Annulation réception ${rec.numero} : ${motif}`, sourceType: 'ReceptionFournisseur', sourceId: rec._id,
        lotSource: `RECEP:${rec._id}:${l._id}`,
      });
    }
    await majCommande(rec.commande, session);
    return rec;
  });
};

/** Facture d'achat BROUILLON reprenant les bons de réception non facturés d'un bon de commande. */
const facturerReceptions = async (cmd, userId) => withTransaction(async (session) => {
  const recs = await ws(ReceptionFournisseur.find({ commande: cmd._id, statut: 'valide', facture: null }).sort({ date: 1 }), session);
  if (!recs.length) throw new AppError("Toutes les réceptions de ce bon de commande sont déjà facturées", 409);
  const dep = new Depense({
    type: 'ACHAT', montant: 0, boutique: cmd.boutique, prixSaisis: 'HT',
    fournisseurRef: cmd.fournisseurRef, fournisseur: cmd.fournisseur, dateDepense: new Date(),
    observation: `Réception(s) ${recs.map((r) => r.numero).join(', ')} — ${cmd.numero}`,
    receptions: recs.map((r) => r._id),
    lignes: recs.flatMap((r) => r.lignes.map((l) => ({
      stock: l.stock, designation: l.designation, quantite: l.quantite, prixUnitaire: l.prixUnitaire, tauxTVA: l.tauxTVA,
      remise: 0, fraisImputables: 0, prixSaisis: null,
      receptionLigne: l._id, stockEntre: !!l.stock, coutEntre: l.stock ? l.prixUnitaire : null,
    }))),
    createdBy: userId,
  });
  await dep.save(so(session));
  const r = await ReceptionFournisseur.updateMany(
    { _id: { $in: recs.map((x) => x._id) }, statut: 'valide', facture: null },
    { $set: { statut: 'facture', facture: dep._id } }, so(session)
  );
  if (r.modifiedCount !== recs.length) throw new AppError('Réception facturée en parallèle : réessayez', 409);
  return { depense: dep, receptions: recs };
});

/** Les bons de réception d'une facture d'achat redeviennent « à facturer » (brouillon supprimé, facture annulée). */
const libererReceptions = (depenseId, session = null) => ReceptionFournisseur.updateMany(
  { facture: depenseId, statut: 'facture' }, { $set: { statut: 'valide', facture: null } }, so(session)
);

/**
 * Modification d'une facture d'achat brouillon : les lignes venues d'un bon de réception
 * gardent leur lien et leur quantité (la marchandise est déjà en stock) ; seul le prix change.
 */
const preserverLignesReception = (avant, parsed, raw) => {
  const parRec = new Map((avant || []).filter((l) => l.receptionLigne).map((l) => [String(l.receptionLigne), l]));
  if (!parRec.size) return parsed;
  const vus = new Set();
  const out = parsed.map((l, i) => {
    const rl = raw[i]?.receptionLigne ? parRec.get(String(raw[i].receptionLigne)) : null;
    if (!rl) return l;
    vus.add(String(rl.receptionLigne));
    if (Q(l.quantite) !== Q(rl.quantite)) {
      throw new AppError(`« ${rl.designation} » : quantité fixée par le bon de réception (${rl.quantite}). Pour un écart, annulez la réception ou faites un retour fournisseur.`, 409);
    }
    return { ...l, stock: rl.stock, receptionLigne: rl.receptionLigne, stockEntre: rl.stockEntre, coutEntre: rl.coutEntre };
  });
  if (vus.size !== parRec.size) throw new AppError('Les lignes reçues (bons de réception) ne peuvent pas être retirées de la facture', 409);
  return out;
};

// ------------------------------------------------------------
// Dette fournisseur
// ------------------------------------------------------------
/** Dû / réglé / reste d'une facture d'achat validée (reste < 0 = crédit chez le fournisseur). */
const infosFacture = (d) => {
  const duM = toM(d.montant) - toM(d.montantAvoirs);
  const regleM = d.paiementDiffere ? toM(d.montantRegle) : toM(d.montant);
  return { du: fromM(duM), regle: fromM(regleM), reste: fromM(duM - regleM), aCredit: !!d.paiementDiffere };
};

const facturesFournisseur = (fournisseurRef, session = null) => ws(Depense.find({
  type: 'ACHAT', statut: 'validee', isDeleted: false, fournisseurRef,
}).select('numero factureNumero dateDepense valideeLe montant montantAvoirs montantRegle paiementDiffere modePaiement fournisseurRef').sort({ dateDepense: 1, numero: 1 }).lean(), session);

const remboursementsRecusM = async (fournisseurRef, session = null) => {
  const regs = await ws(ReglementFournisseur.find({ fournisseurRef, sens: 'REMBOURSEMENT', statut: 'valide' }).select('montant').lean(), session);
  return regs.reduce((s, r) => s + toM(r.montant), 0);
};

/** Solde d'un fournisseur : > 0 = ce que je lui dois ; < 0 = il me doit (crédit). */
const soldeFournisseur = async (fournisseurRef, session = null) => {
  const fs = await facturesFournisseur(fournisseurRef, session);
  const resteM = fs.reduce((s, f) => s + toM(infosFacture(f).reste), 0);
  const aPayerM = fs.reduce((s, f) => s + Math.max(0, toM(infosFacture(f).reste)), 0);
  const soldeM = resteM + await remboursementsRecusM(fournisseurRef, session);
  return { solde: fromM(soldeM), aPayer: fromM(aPayerM), credit: fromM(Math.max(0, -soldeM)), factures: fs };
};

/** « Ce que je dois aux fournisseurs » : un résumé par fournisseur (solde ≠ 0). */
const dettes = async () => {
  const ids = await Depense.distinct('fournisseurRef', { type: 'ACHAT', statut: 'validee', isDeleted: false, fournisseurRef: { $ne: null } });
  const fours = await Fournisseur.find({ _id: { $in: ids } }).select('nom telephone').lean();
  const out = [];
  for (const f of fours) {
    const s = await soldeFournisseur(f._id);
    const impayees = s.factures.filter((x) => toM(infosFacture(x).reste) > 0);
    if (toM(s.solde) === 0 && !impayees.length) continue;
    const plusAncienne = impayees[0]?.dateDepense || null;
    out.push({ fournisseur: f, solde: s.solde, aPayer: s.aPayer, credit: s.credit, nbImpayees: impayees.length, plusAncienne });
  }
  out.sort((a, b) => toM(b.solde) - toM(a.solde));
  return { fournisseurs: out, total: fromM(out.reduce((s, x) => s + Math.max(0, toM(x.solde)), 0)) };
};

const detailFournisseur = async (fournisseurRef) => {
  const f = await Fournisseur.findById(oid(fournisseurRef, 'Fournisseur')).select('nom telephone email adresse').lean();
  if (!f) throw new AppError('Fournisseur introuvable', 404);
  const s = await soldeFournisseur(f._id);
  const [reglements, avoirs] = await Promise.all([
    ReglementFournisseur.find({ fournisseurRef: f._id }).populate('affectations.depense', 'numero').sort({ date: -1 }).limit(200).lean(),
    AvoirFournisseur.find({ fournisseurRef: f._id }).populate('facture', 'numero').sort({ date: -1 }).limit(200).lean(),
  ]);
  return {
    fournisseur: f, solde: s.solde, aPayer: s.aPayer, credit: s.credit,
    factures: s.factures.map((x) => ({ ...x, paiement: infosFacture(x) })).reverse(),
    reglements, avoirs,
  };
};

/**
 * Règlement fournisseur.
 *  PAIEMENT : réparti sur les factures à crédit indiquées (affectations) ou les plus anciennes ;
 *             jamais plus que ce qui reste à payer.
 *  REMBOURSEMENT : argent rendu par le fournisseur ; jamais plus que son crédit.
 */
const creerReglement = async (body, userId) => {
  const sens = body.sens === 'REMBOURSEMENT' ? 'REMBOURSEMENT' : 'PAIEMENT';
  const fournisseurRef = oid(body.fournisseurRef, 'Fournisseur');
  if (!ReglementFournisseur.MODES.includes(body.mode)) throw new AppError('Mode de paiement invalide');
  const montantM = toM(body.montant);
  if (!(montantM > 0)) throw new AppError('Montant invalide');
  const boutique = requireBoutiqueId();
  return withTransaction(async (session) => {
    const reg = new ReglementFournisseur({
      numero: await numero('RF', 'reglementFournisseur', boutique, session),
      boutique, sens, fournisseurRef, mode: body.mode, montant: fromM(montantM),
      date: body.date ? new Date(body.date) : new Date(),
      reference: String(body.reference || '').trim(), dateEcheance: body.dateEcheance ? new Date(body.dateEcheance) : null,
      observation: String(body.observation || '').trim(), createdBy: userId,
    });
    if (sens === 'REMBOURSEMENT') {
      const s = await soldeFournisseur(fournisseurRef, session);
      if (montantM > toM(s.credit)) throw new AppError(`Remboursement (${fromM(montantM)}) supérieur au crédit chez ce fournisseur (${s.credit})`);
    } else {
      const fs = (await facturesFournisseur(fournisseurRef, session)).filter((f) => f.paiementDiffere && toM(infosFacture(f).reste) > 0);
      let cibles;
      if (Array.isArray(body.affectations) && body.affectations.length) {
        cibles = body.affectations.map((a) => {
          const f = fs.find((x) => String(x._id) === String(a.depense));
          if (!f) throw new AppError("Facture d'achat introuvable, payée comptant ou déjà réglée");
          return { f, m: toM(a.montant) };
        });
        if (cibles.some((c) => !(c.m > 0))) throw new AppError('Montant affecté invalide');
        if (cibles.reduce((s, c) => s + c.m, 0) !== montantM) throw new AppError('Le total affecté doit être égal au montant du règlement');
      } else {
        let reste = montantM;
        cibles = [];
        for (const f of fs) {
          if (reste <= 0) break;
          const m = Math.min(reste, toM(infosFacture(f).reste));
          cibles.push({ f, m });
          reste -= m;
        }
        if (reste > 0) throw new AppError(`Montant supérieur à ce qui reste à payer à ce fournisseur (${fromM(montantM - reste)})`);
      }
      for (const { f, m } of cibles) {
        if (m > toM(infosFacture(f).reste)) throw new AppError(`Facture ${f.numero} : ${fromM(m)} > reste à payer ${infosFacture(f).reste}`);
        await Depense.updateOne({ _id: f._id }, { $inc: { montantRegle: fromM(m) } }, so(session));
        reg.affectations.push({ depense: f._id, montant: fromM(m) });
      }
    }
    await reg.save(so(session));
    return reg;
  });
};

const annulerReglement = async (id, motif) => {
  if (!String(motif || '').trim()) throw new AppError("Le motif d'annulation est obligatoire");
  return withTransaction(async (session) => {
    const reg = await ReglementFournisseur.findOneAndUpdate(
      { _id: oid(id), statut: 'valide' },
      { $set: { statut: 'annule', motifAnnulation: String(motif).trim(), annuleLe: new Date() } },
      so(session, { new: true })
    );
    if (!reg) throw new AppError('Règlement introuvable ou déjà annulé', 409);
    for (const a of reg.affectations) {
      await Depense.updateOne({ _id: a.depense }, { $inc: { montantRegle: -a.montant } }, so(session));
    }
    return reg;
  });
};

// ------------------------------------------------------------
// Avoirs / retours fournisseur
// ------------------------------------------------------------
const quantitesRetournees = async (factureId, session = null) => {
  const avs = await ws(AvoirFournisseur.find({ facture: factureId }).select('lignes.ligneFacture lignes.quantite').lean(), session);
  const m = new Map();
  avs.forEach((a) => a.lignes.forEach((l) => m.set(String(l.ligneFacture), (m.get(String(l.ligneFacture)) || 0) + Q(l.quantite))));
  return m;
};

/**
 * Sur une facture d'achat validée :
 *  nature « retour » : lignes = [{ ligne, quantite }] → sortie de stock au coût d'achat,
 *                      montant = part du montant payé des lignes ;
 *  nature « avoir »  : montant libre (remise après coup), argent seulement.
 * La dette baisse (ou un crédit fournisseur apparaît si la facture était déjà payée).
 */
const retourOuAvoir = async (factureId, body, userId) => {
  const nature = body.nature === 'avoir' ? 'avoir' : 'retour';
  const motif = String(body.motif || '').trim();
  if (!motif) throw new AppError('Le motif est obligatoire');
  return withTransaction(async (session) => {
    const dep = await ws(Depense.findOne({ _id: oid(factureId), type: 'ACHAT', statut: 'validee', isDeleted: false }), session);
    if (!dep) throw new AppError("Facture d'achat introuvable ou non validée", 404);
    const av = new AvoirFournisseur({
      numero: await numero('AVF', 'avoirFournisseur', dep.boutique, session),
      boutique: dep.boutique, nature, facture: dep._id, fournisseurRef: dep.fournisseurRef, fournisseur: dep.fournisseur,
      motif, montant: 0.001, createdBy: userId,
    });
    let totalM = 0;
    if (nature === 'retour') {
      if (!Array.isArray(body.lignes) || !body.lignes.length) throw new AppError('Choisissez les articles retournés');
      const deja = await quantitesRetournees(dep._id, session);
      const params = await getParametres(dep.boutique, session);
      const physique = (dep.modeStockApplique || params.modeStock) !== 'desactive';
      for (const x of body.lignes) {
        const q = Number(x.quantite);
        if (!(q > 0)) continue;
        const fl = dep.lignes.id(x.ligne);
        if (!fl) throw new AppError('Ligne de facture introuvable');
        if (!fl.stock) throw new AppError(`« ${fl.designation} » : ligne sans article du stock (faites un avoir)`);
        const max = Q(fl.quantite) - (deja.get(String(fl._id)) || 0);
        if (Q(q) > max) throw new AppError(`« ${fl.designation} » : retour ${q} > quantité achetée restante ${max / 1000}`, 409, 'RETOUR_DEPASSE');
        const montantM = Math.round((toM(fl.montant) * q) / Number(fl.quantite));
        const r = await valorisation.retourFournisseur({
          stockId: fl.stock, quantite: q, coutUnitaire: fl.coutUnitaireRevient, params, physique, session, userId,
          motif: `Retour fournisseur ${av.numero} (${dep.numero}) : ${motif}`, sourceType: 'AvoirFournisseur', sourceId: av._id,
          lotSource: fl.stockEntre ? '' : `ACHAT:${dep._id}:${fl._id}`,
        });
        av.lignes.push({
          ligneFacture: fl._id, stock: fl.stock, designation: fl.designation, quantite: q,
          coutUnitaire: fl.coutUnitaireRevient, montant: fromM(montantM), mouvementStock: r.mouvementId,
        });
        totalM += montantM;
      }
      if (!av.lignes.length) throw new AppError('Aucune quantité retournée');
    } else {
      totalM = toM(body.montant);
      if (!(totalM > 0)) throw new AppError('Montant invalide');
    }
    const dispoM = toM(dep.montant) - toM(dep.montantAvoirs);
    if (totalM > dispoM) throw new AppError(`Montant (${fromM(totalM)}) supérieur au montant restant de la facture (${fromM(dispoM)})`);
    av.montant = fromM(totalM);
    await av.save(so(session));
    await Depense.updateOne({ _id: dep._id }, { $inc: { montantAvoirs: av.montant } }, so(session));
    return av;
  });
};

/** Suivi d'une facture d'achat : paiement, règlements, avoirs, quantités encore retournables. */
const suiviFacture = async (id) => {
  const dep = await Depense.findOne({ _id: oid(id), type: 'ACHAT', isDeleted: false }).lean();
  if (!dep) throw new AppError("Facture d'achat introuvable", 404);
  const [regs, avoirs, deja, receptions] = await Promise.all([
    ReglementFournisseur.find({ 'affectations.depense': dep._id }).sort({ date: 1 }).lean(),
    AvoirFournisseur.find({ facture: dep._id }).sort({ date: 1 }).lean(),
    quantitesRetournees(dep._id),
    ReceptionFournisseur.find({ _id: { $in: dep.receptions || [] } }).select('numero date').lean(),
  ]);
  return {
    paiement: dep.statut === 'validee' ? infosFacture(dep) : null,
    reglements: regs.map((r) => ({
      _id: r._id, numero: r.numero, date: r.date, mode: r.mode, reference: r.reference, statut: r.statut,
      montant: (r.affectations || []).filter((a) => String(a.depense) === String(dep._id)).reduce((s, a) => s + a.montant, 0),
    })),
    avoirs,
    receptions,
    retournable: Object.fromEntries((dep.lignes || []).map((l) => [String(l._id), l.stock ? Math.max(0, (Q(l.quantite) - (deja.get(String(l._id)) || 0)) / 1000) : 0])),
  };
};

/** Annulation d'une facture d'achat : refusée s'il y a des règlements ou avoirs. */
const assertFactureAnnulable = async (dep) => {
  if (toM(dep.montantRegle) > 0) throw new AppError("Des règlements fournisseur sont affectés à cette facture : annulez-les d'abord", 409);
  if (toM(dep.montantAvoirs) > 0 || await AvoirFournisseur.exists({ facture: dep._id })) {
    throw new AppError('Un avoir / retour fournisseur existe sur cette facture : annulation impossible', 409);
  }
};

/** Paiements fournisseur en espèces dans une période (caisse) : sorties (+) / remboursements reçus (−). */
const especesFournisseurs = async (boutique, from, to) => {
  const regs = await ReglementFournisseur.find({
    boutique, mode: 'ESPECES', statut: 'valide', createdAt: { $gte: from, $lte: to },
  }).populate('fournisseurRef', 'nom').select('numero sens montant fournisseurRef').lean();
  return regs.map((r) => ({
    reglementFournisseur: r._id, numero: r.numero,
    montant: r.sens === 'REMBOURSEMENT' ? -round3(r.montant) : round3(r.montant),
    libelle: `${r.sens === 'REMBOURSEMENT' ? 'Remboursement reçu de' : 'Paiement'} ${r.fournisseurRef?.nom || 'fournisseur'}`,
  }));
};

module.exports = {
  restesCommande, receptionner, annulerReception, facturerReceptions, libererReceptions, preserverLignesReception,
  infosFacture, soldeFournisseur, dettes, detailFournisseur, creerReglement, annulerReglement,
  retourOuAvoir, suiviFacture, assertFactureAnnulable, especesFournisseurs,
};
