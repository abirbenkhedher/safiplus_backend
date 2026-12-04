const mongoose = require('mongoose');
const ExcelJS = require('exceljs');
const DocumentVente = require('../models/DocumentVente');
const LotFacturation = require('../models/LotFacturation');
const Reglement = require('../models/Reglement');
const Client = require('../models/Client');
const Boutique = require('../models/Boutique');
const Counter = require('../models/Counter');
const { getParametres, requireBoutiqueId } = require('./atelierService');
const { withTransaction, so } = require('./transaction');
const { toM, fromM } = require('../utils/money');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ §2.5 TRANSFORMATION DES TICKETS EN FACTURES
//   Modes : une facture par ticket | par client et période | par journée et boutique
//           (client passager) | sélection manuelle.
//   - Le client réel reste sur chaque ticket ; « Client passager » seulement si le réglage
//     le permet et JAMAIS à la place d'un client identifié (matricule fiscal).
//   - Facture de tickets = type FACTURE_TICKETS : numéro de la série des factures (unique,
//     chronologique), date de facture + période des ventes, liens permanents vers les tickets ;
//     AUCUN nouveau CA, stock, encaissement ni créance (les tickets les portent déjà).
//   - Pas de double transformation, même en validations simultanées (tickets marqués d'abord,
//     dans la transaction : une seconde validation entre en conflit puis est refusée).
//   - Statuts d'un ticket : non facturé | facturé individuellement | facturé par regroupement |
//     annulé / retourné. Correction = annulation tracée de la facture de tickets.
// ============================================================
const ETATS = ['non_facture', 'individuel', 'regroupe', 'retourne', 'hors_delai'];
const ws = (q, session) => (session ? q.session(session) : q);
const sameId = (a, b) => a && b && String(a) === String(b);
const jour = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

const reglagesDe = async (boutique, session) => {
  const p = await getParametres(boutique, session);
  const r = p.commerce?.facturationTickets || {};
  return { passagerAutorise: r.passagerAutorise !== false, delaiMaxJours: Number(r.delaiMaxJours) || 0, params: p };
};

/** État de facturation d'un ticket. */
const etatTicket = (t, { delaiMaxJours = 0 } = {}) => {
  if (t.facturation?.statut) return t.facturation.statut;
  if (t.statut !== 'valide' || toM(t.montantAvoirs) > 0) return 'retourne';
  if (delaiMaxJours > 0 && (Date.now() - new Date(t.date).getTime()) > delaiMaxJours * 86400000) return 'hors_delai';
  return 'non_facture';
};

const identifie = (c) => !!String(c?.matriculeFiscal || '').trim(); // identification obligatoire

/** Tickets de la période (filtres : client, caisse, statut). */
const listerTickets = async ({ from, to, client, caisse, statut } = {}, session = null) => {
  const q = { type: 'TICKET', statut: { $in: ['valide', 'annule'] }, isDeleted: false };
  if (from || to) q.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (client) q.client = new mongoose.Types.ObjectId(String(client));
  if (caisse) {
    const ids = await ws(Reglement.distinct('affectations.document', { sessionCaisse: new mongoose.Types.ObjectId(String(caisse)), statut: 'valide' }), session);
    q._id = { $in: ids };
  }
  const tickets = await ws(DocumentVente.find(q)
    .select('numero date client clientSnapshot statut totalHT totalTVA totalTTC netAPayer montantAvoirs facturation tvaParTaux prixSaisis')
    .populate('client', 'nom phone matriculeFiscal comptoir passager')
    .populate('facturation.facture', 'numero statut')
    .sort({ date: 1, numero: 1 }).lean(), session);
  const reg = await reglagesDe(requireBoutiqueId(), session);
  const liste = tickets.map((t) => ({ ...t, etat: etatTicket(t, reg) }));
  return { tickets: statut ? liste.filter((t) => t.etat === statut || (statut === 'facture' && ['individuel', 'regroupe'].includes(t.etat))) : liste, tous: liste, reglages: reg };
};

/** Résumé par état (nombre et montants). */
const resumer = (tickets) => {
  const out = Object.fromEntries(ETATS.map((e) => [e, { nombre: 0, ht: 0, tva: 0, ttc: 0 }]));
  for (const t of tickets) {
    const r = out[t.etat];
    r.nombre += 1;
    r.ht = fromM(toM(r.ht) + toM(t.totalHT)); r.tva = fromM(toM(r.tva) + toM(t.totalTVA)); r.ttc = fromM(toM(r.ttc) + toM(t.netAPayer));
  }
  return out;
};

/**
 * Regroupe les tickets éligibles selon le mode. Chaque groupe = une facture.
 * Clé de client : un client identifié (matricule) n'est JAMAIS fondu dans « passager ».
 */
const construireGroupes = (tickets, mode, { passagerAutorise, clientFacturation = null }) => {
  const groupes = new Map();
  const avertissements = [];
  const anonyme = (c) => !c || c.comptoir || c.passager;
  const tousMemeClient = tickets.length && tickets.every((t) => sameId(t.client?._id, tickets[0].client?._id)) && !anonyme(tickets[0].client);
  for (const t of tickets) {
    const c = t.client;
    let cle; let cible; // cible : 'passager' | client
    if (mode === 'individuel') {
      cle = String(t._id); cible = anonyme(c) ? 'passager' : c;
    } else if (mode === 'client') {
      cible = anonyme(c) ? 'passager' : c; cle = cible === 'passager' ? 'passager' : String(c._id);
    } else if (mode === 'journee') {
      cible = identifie(c) ? c : 'passager'; cle = `${jour(t.date)}|${cible === 'passager' ? 'passager' : String(c._id)}`;
    } else { // selection
      if (clientFacturation) {
        if (identifie(c) && !sameId(c._id, clientFacturation._id)) {
          avertissements.push(`${t.numero} : client identifié (${c.nom}, matricule ${c.matriculeFiscal}) : facturé à son nom, pas à ${clientFacturation.nom}`);
          cible = c; cle = String(c._id);
        } else { cible = clientFacturation; cle = String(clientFacturation._id); }
      } else if (tousMemeClient) {
        cible = c; cle = String(c._id);
      } else {
        cible = identifie(c) ? c : 'passager'; cle = cible === 'passager' ? 'passager' : String(c._id);
      }
    }
    if (!groupes.has(cle)) groupes.set(cle, { cible, tickets: [] });
    groupes.get(cle).tickets.push(t);
  }
  const liste = [...groupes.values()];
  const refuses = [];
  const ok = liste.filter((g) => {
    if (g.cible !== 'passager' || passagerAutorise) return true;
    refuses.push(...g.tickets.map((t) => t.numero));
    return false;
  });
  if (refuses.length) avertissements.push(`Regroupement « Client passager » non autorisé (réglage) : ${refuses.length} ticket(s) sans client identifié non repris (${refuses.slice(0, 5).join(', ')}${refuses.length > 5 ? '…' : ''})`);
  return { groupes: ok, avertissements };
};

const totaux = (tickets) => {
  const s = (k) => fromM(tickets.reduce((a, t) => a + toM(t[k]), 0));
  const dates = tickets.map((t) => new Date(t.date).getTime());
  return { ht: s('totalHT'), tva: s('totalTVA'), ttc: s('netAPayer'), du: new Date(Math.min(...dates)), au: new Date(Math.max(...dates)) };
};

/** Tickets visés : liste explicite (sélection) ou filtres de période. Seuls les « non facturés » sont repris. */
const ticketsVises = async (body, session) => {
  const { tous, reglages } = await listerTickets({
    from: body.from ? new Date(body.from) : null, to: body.to ? new Date(body.to) : null, client: body.client || null, caisse: body.caisse || null,
  }, session);
  let vises = tous;
  if (Array.isArray(body.tickets) && body.tickets.length) {
    const ids = new Set(body.tickets.map(String));
    vises = tous.filter((t) => ids.has(String(t._id)));
    const exclus = vises.filter((t) => t.etat !== 'non_facture');
    if (exclus.length) {
      throw new AppError(`Ticket(s) non transformable(s) : ${exclus.map((t) => `${t.numero} (${{ individuel: 'déjà facturé', regroupe: 'déjà facturé', retourne: 'annulé / retourné', hors_delai: 'hors délai' }[t.etat]})`).join(', ')}`, 409, 'TICKET_DEJA_FACTURE');
    }
    if (vises.length !== ids.size) throw new AppError('Ticket introuvable dans la période / la boutique', 404);
  }
  return { eligibles: vises.filter((t) => t.etat === 'non_facture'), reglages };
};

const MODES = ['individuel', 'client', 'journee', 'selection'];

/** Aperçu : factures qui seraient créées (rien n'est écrit). */
const apercu = async (body) => {
  if (!MODES.includes(body.mode)) throw new AppError('Mode invalide');
  const { eligibles, reglages } = await ticketsVises(body, null);
  const clientFacturation = body.clientFacturation ? await Client.findById(body.clientFacturation).select('nom matriculeFiscal').lean() : null;
  const { groupes, avertissements } = construireGroupes(eligibles, body.mode, { passagerAutorise: reglages.passagerAutorise, clientFacturation });
  return {
    mode: body.mode, avertissements,
    factures: groupes.map((g) => ({
      client: g.cible === 'passager' ? { nom: 'Client passager', passager: true } : { _id: g.cible._id, nom: g.cible.nom, matriculeFiscal: g.cible.matriculeFiscal || '' },
      tickets: g.tickets.map((t) => ({ _id: t._id, numero: t.numero, date: t.date, client: t.client?.nom || '', ttc: t.netAPayer })),
      ...totaux(g.tickets),
    })),
    total: eligibles.length ? totaux(groupes.flatMap((g) => g.tickets)) : null,
  };
};

const prochainLot = async (boutique, session) => {
  const year = new Date().getFullYear();
  const c = await Counter.findOneAndUpdate({ _id: `lotFacturation:${boutique}:${year}` }, { $inc: { seq: 1 } }, so(session, { new: true, upsert: true }));
  return `LF-${year}-${String(c.seq).padStart(4, '0')}`;
};

/** Génération des factures de tickets (un lot = une clôture de facturation). */
const generer = async (body, userId) => {
  if (!MODES.includes(body.mode)) throw new AppError('Mode invalide');
  const venteService = require('./venteService');
  const boutiqueId = requireBoutiqueId();
  return withTransaction(async (session) => {
    const { eligibles, reglages } = await ticketsVises(body, session);
    if (!eligibles.length) throw new AppError('Aucun ticket à facturer (tous facturés, retournés ou hors période)', 409, 'AUCUN_TICKET');
    const clientFacturation = body.clientFacturation ? await ws(Client.findById(body.clientFacturation).select('nom code phone email adresse matriculeFiscal').lean(), session) : null;
    const { groupes, avertissements } = construireGroupes(eligibles, body.mode, { passagerAutorise: reglages.passagerAutorise, clientFacturation });
    if (!groupes.length) throw new AppError(avertissements.join(' ; ') || 'Aucune facture à créer', 409);
    const passager = groupes.some((g) => g.cible === 'passager') ? await venteService.clientPassager() : null;
    const boutique = await ws(Boutique.findById(boutiqueId).select('nom adresse telephone email').lean(), session);
    const lot = new LotFacturation({ numero: await prochainLot(boutiqueId, session), boutique: boutiqueId, mode: body.mode, createdBy: userId });
    const factures = [];
    for (const g of groupes) {
      const client = g.cible === 'passager' ? passager : g.cible;
      const ids = g.tickets.map((t) => t._id);
      const factureId = new mongoose.Types.ObjectId();
      // 1) Marquer les tickets D'ABORD : un ticket déjà pris (autre validation) fait tout échouer
      const r = await DocumentVente.updateMany(
        { _id: { $in: ids }, type: 'TICKET', statut: 'valide', 'facturation.statut': null, montantAvoirs: { $not: { $gt: 0 } } },
        { $set: { facturation: { statut: g.tickets.length === 1 && body.mode === 'individuel' ? 'individuel' : 'regroupe', facture: factureId, le: new Date() } } },
        so(session)
      );
      if (r.modifiedCount !== ids.length) throw new AppError('Un ou plusieurs tickets viennent d\'être facturés par ailleurs : rechargez la liste', 409, 'TICKET_DEJA_FACTURE');
      // 2) La facture : lignes et montants des tickets à l'identique (aucun recalcul, aucun timbre)
      const complets = await ws(DocumentVente.find({ _id: { $in: ids } }).sort({ date: 1, numero: 1 }).lean(), session);
      const parTaux = new Map();
      complets.forEach((t) => (t.tvaParTaux || []).forEach((x) => {
        const p = parTaux.get(x.taux) || { base: 0, montant: 0 };
        p.base += toM(x.base); p.montant += toM(x.montant);
        parTaux.set(x.taux, p);
      }));
      const somme = (k) => fromM(complets.reduce((a, t) => a + toM(t[k]), 0));
      const tot = totaux(complets);
      const f = new DocumentVente({
        _id: factureId, type: 'FACTURE_TICKETS', statut: 'valide', boutique: boutiqueId, client: client._id,
        date: new Date(), prixSaisis: complets[0].prixSaisis || 'TTC', createdBy: userId, valideLe: new Date(), validePar: userId,
        lignes: complets.flatMap((t) => t.lignes.map((l) => {
          const { _id, mouvementStock, ...reste } = l; // eslint-disable-line no-unused-vars
          return { ...reste, stockSorti: true, origineDocument: t._id, designation: l.designation };
        })),
        totalHT: somme('totalHT'), totalTVA: somme('totalTVA'), totalTTC: somme('totalTTC'),
        totalAvantRemise: somme('totalAvantRemise'), remiseGlobaleMontant: somme('remiseGlobaleMontant'),
        tvaParTaux: [...parTaux.entries()].sort((a, b) => a[0] - b[0]).map(([taux, p]) => ({ taux, base: fromM(p.base), montant: fromM(p.montant) })),
        appliquerTimbre: false, timbreFiscal: 0, netAPayer: somme('netAPayer'),
        tickets: ids, lotFacturation: lot._id, modeFacturation: body.mode, periodeVente: { du: tot.du, au: tot.au },
        observation: `Facture des tickets ${complets.map((t) => t.numero).join(', ')} — réglés lors de la vente`,
        clientSnapshot: venteService.snapshotClient(client), vendeurSnapshot: venteService.snapshotVendeur(reglages.params, boutique),
        modeStockApplique: reglages.params.modeStock,
      });
      f.numero = await venteService.numeroDocument(f, session);
      await f.save(so(session));
      factures.push(f);
    }
    const tout = totaux(groupes.flatMap((g) => g.tickets));
    Object.assign(lot, {
      factures: factures.map((f) => f._id), nombreTickets: groupes.reduce((s, g) => s + g.tickets.length, 0),
      totalHT: tout.ht, totalTVA: tout.tva, totalTTC: tout.ttc, du: tout.du, au: tout.au,
    });
    await lot.save(so(session));
    return { lot, factures, avertissements };
  });
};

/** Correction tracée : la facture de tickets est annulée, ses tickets redeviennent « non facturés ». */
const annulerFactureTickets = async (id, motif, userId) => {
  if (!String(motif || '').trim()) throw new AppError("Le motif d'annulation est obligatoire");
  return withTransaction(async (session) => {
    const f = await DocumentVente.findOneAndUpdate(
      { _id: id, type: 'FACTURE_TICKETS', statut: 'valide' },
      { $set: { statut: 'annule', annuleLe: new Date(), annulePar: userId, motifAnnulation: String(motif).trim() } },
      so(session, { new: true })
    );
    if (!f) throw new AppError('Facture de tickets introuvable ou déjà annulée', 409);
    await DocumentVente.updateMany({ _id: { $in: f.tickets }, 'facturation.facture': f._id }, { $set: { facturation: { statut: null, facture: null, le: null } } }, so(session));
    if (f.lotFacturation) {
      const restantes = await ws(DocumentVente.countDocuments({ lotFacturation: f.lotFacturation, statut: 'valide' }), session);
      if (!restantes) await LotFacturation.updateOne({ _id: f.lotFacturation }, { $set: { statut: 'annule' } }, so(session));
    }
    return f;
  });
};

const lots = () => LotFacturation.find({}).populate('factures', 'numero statut netAPayer client clientSnapshot').populate('createdBy', 'username firstName lastName')
  .sort({ createdAt: -1 }).limit(100).lean();

/**
 * Rapprochement de la période : ventes réelles = factures + tickets − avoirs (une seule fois) ;
 * tickets facturés / non facturés / retournés ; factures de tickets (pour information : elles
 * ne s'ajoutent PAS aux ventes) ; contrôle facturé = tickets repris.
 */
const rapprochement = async ({ from, to }) => {
  const [{ tous }, docs] = await Promise.all([
    listerTickets({ from, to }),
    DocumentVente.find({ type: { $in: ['FACTURE', 'AVOIR', 'FACTURE_TICKETS'] }, statut: 'valide', isDeleted: false, date: { $gte: from, $lte: to } })
      .select('type numero date clientSnapshot totalHT totalTVA netAPayer tickets').lean(),
  ]);
  const valides = tous.filter((t) => t.statut === 'valide');
  const bloc = (list, k = 'netAPayer') => ({
    nombre: list.length, ht: fromM(list.reduce((s, x) => s + toM(x.totalHT), 0)), tva: fromM(list.reduce((s, x) => s + toM(x.totalTVA), 0)),
    ttc: fromM(list.reduce((s, x) => s + toM(x[k]), 0)),
  });
  const r = resumer(valides);
  const factures = docs.filter((d) => d.type === 'FACTURE');
  const avoirs = docs.filter((d) => d.type === 'AVOIR');
  const facturesTickets = docs.filter((d) => d.type === 'FACTURE_TICKETS');
  const tk = bloc(valides);
  const fa = bloc(factures);
  const av = bloc(avoirs);
  const ticketsFactures = { nombre: r.individuel.nombre + r.regroupe.nombre, ht: fromM(toM(r.individuel.ht) + toM(r.regroupe.ht)), tva: fromM(toM(r.individuel.tva) + toM(r.regroupe.tva)), ttc: fromM(toM(r.individuel.ttc) + toM(r.regroupe.ttc)) };
  const ft = bloc(facturesTickets);
  // Contrôle « chaque vente comptée une seule fois » : tout ticket facturé pointe vers UNE facture de tickets valide
  const factIds = [...new Set(valides.filter((t) => t.facturation?.facture).map((t) => String(t.facturation.facture._id || t.facturation.facture)))];
  const factValides = factIds.length ? await DocumentVente.countDocuments({ _id: { $in: factIds }, type: 'FACTURE_TICKETS', statut: 'valide' }) : 0;
  return {
    periode: { from, to },
    ventes: { ht: fromM(toM(fa.ht) + toM(tk.ht) - toM(av.ht)), tva: fromM(toM(fa.tva) + toM(tk.tva) - toM(av.tva)), ttc: fromM(toM(fa.ttc) + toM(tk.ttc) - toM(av.ttc)) },
    factures: fa, avoirs: av, tickets: tk,
    ticketsFactures, ticketsNonFactures: r.non_facture, ticketsRetournes: r.retourne, ticketsHorsDelai: r.hors_delai,
    facturesTickets: ft,
    // Contrôle « chaque vente comptée une seule fois » : les factures de tickets reprennent exactement les tickets facturés
    controle: { ok: factValides === factIds.length, facturesManquantes: factIds.length - factValides },
    detail: { factures, avoirs, facturesTickets, ticketsNonFactures: valides.filter((t) => t.etat === 'non_facture') },
  };
};

const excelRapprochement = (r) => {
  const wb = new ExcelJS.Workbook();
  const s = wb.addWorksheet('Rapprochement');
  s.columns = [{ header: 'Rubrique', width: 46 }, { header: 'Nombre', width: 10 }, { header: 'HT', width: 14 }, { header: 'TVA', width: 14 }, { header: 'TTC', width: 14 }];
  s.getRow(1).font = { bold: true };
  const l = (n, b, g = false) => { const row = s.addRow([n, b.nombre ?? '', b.ht, b.tva, b.ttc]); if (g) row.font = { bold: true }; };
  l('Factures', r.factures); l('Tickets', r.tickets); l('Avoirs (à déduire)', r.avoirs);
  l('VENTES DE LA PÉRIODE (chaque vente une seule fois)', r.ventes, true);
  s.addRow([]);
  l('Tickets facturés', r.ticketsFactures); l('Tickets non facturés (à comptabiliser)', r.ticketsNonFactures); l('Tickets annulés / retournés', r.ticketsRetournes);
  l('Factures de tickets (information, non ajoutées aux ventes)', r.facturesTickets);
  s.addRow(['Contrôle : chaque ticket facturé a une facture valide', '', '', '', r.controle.ok ? 'OK' : `${r.controle.facturesManquantes} facture(s) manquante(s)`]);
  const liste = (nom, docs) => {
    const w = wb.addWorksheet(nom);
    w.columns = [{ header: 'N°', width: 18 }, { header: 'Date', width: 12 }, { header: 'Client', width: 30 }, { header: 'HT', width: 12 }, { header: 'TVA', width: 12 }, { header: 'TTC', width: 12 }];
    w.getRow(1).font = { bold: true };
    docs.forEach((d) => w.addRow([d.numero, new Date(d.date).toLocaleDateString('fr-FR'), d.clientSnapshot?.nom || d.client?.nom || '', d.totalHT, d.totalTVA, d.netAPayer]));
  };
  liste('Factures', r.detail.factures);
  liste('Factures de tickets', r.detail.facturesTickets);
  liste('Tickets non facturés', r.detail.ticketsNonFactures);
  liste('Avoirs', r.detail.avoirs);
  return wb;
};

module.exports = { listerTickets, resumer, apercu, generer, annulerFactureTickets, lots, rapprochement, excelRapprochement, etatTicket, ETATS };
