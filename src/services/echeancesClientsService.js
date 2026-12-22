const mongoose = require('mongoose');
const DocumentVente = require('../models/DocumentVente');
const Reglement = require('../models/Reglement');
const Reparation = require('../models/Reparation');
const VenteOccasion = require('../models/VenteOccasion');
const Client = require('../models/Client');
const User = require('../models/User');
const Boutique = require('../models/Boutique');
const { prixTotalReparation } = require('../utils/statutReparation');
const { toM, fromM } = require('../utils/money');
const { dansPortee, calculer, formater, PAYABLES, TITRES } = require('./compteClientService');
const { statutTitre, STATUTS } = require('./titresClientService');

// ============================================================
// ✅ Cahier V1.9 §10 — Tableau des créances et échéances clients
//   Une ligne par montant attendu : traite / chèque en attente (date d'échéance du titre),
//   facture ou ticket encore dû (crédit libre, date d'échéance du document ou « sans échéance »),
//   réparation non facturée (sans échéance), tranche de vente occasion.
//   Prévisions : aujourd'hui, 7 et 30 prochains jours, par mois — seulement les montants datés
//   et non échus ; les crédits sans date restent à part.
//   Filtres : client, boutique (''|id|toutes), vendeur, caissier, banque, type (TRAITE, CHEQUE,
//   CREDIT, REPARATION, OCCASION), statut (echu, aujourdhui, a_venir, sans_echeance ou état du
//   titre), échéance du / au.
// ============================================================
const MAX_LIGNES = 5000;
const TYPES = { TRAITE: 'Traite', CHEQUE: 'Chèque', CREDIT: 'Crédit libre', REPARATION: 'Réparation non facturée', OCCASION: 'Tranche occasion', ANCIEN: 'Ancien solde' };
const STATUTS_ECH = { echu: 'Échu', aujourdhui: "Aujourd'hui", a_venir: 'À venir', sans_echeance: 'Sans échéance' };
const jour = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const plusJours = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const nomUser = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '' : '');

const statutDate = (date, auj) => {
  if (!date) return 'sans_echeance';
  const d = jour(date);
  if (d < auj) return 'echu';
  return d.getTime() === auj.getTime() ? 'aujourdhui' : 'a_venir';
};

const lireLignes = async (q) => {
  const { infosPaiementMany } = require('./venteService');
  const idClient = q.client && mongoose.isValidObjectId(q.client) ? new mongoose.Types.ObjectId(String(q.client)) : null;
  const parClient = idClient ? { client: idClient } : { client: { $ne: null } };
  const [docs, regs, reps, occs] = await Promise.all([
    DocumentVente.find({ type: { $in: PAYABLES }, statut: 'valide', isDeleted: false, ...parClient })
      .select('type numero date dateEcheance client netAPayer montantAvoirs montantRegleDirect reparations commercial createdBy boutique').lean(),
    Reglement.find({ mode: { $in: TITRES }, sens: { $ne: 'REMBOURSEMENT' }, statut: 'valide', etatCheque: { $in: ['en_portefeuille', 'remis_banque'] }, ...parClient })
      .select('numero reference date client mode montant banque dateEcheance etatCheque statut boutique createdBy affectations')
      .populate('affectations.document', 'numero commercial').lean(),
    Reparation.find({ isDeleted: { $ne: true }, ...parClient }).select('client numero prix acompte diagnosticImprevus dateReception createdAt boutique').lean(),
    VenteOccasion.find({ isDeleted: { $ne: true }, statut: { $ne: 'annule' }, ...parClient }).select('client numero prix paiements echeances createdAt dateVente boutique createdBy').lean(),
  ]);
  const infos = await infosPaiementMany(docs);
  const facturees = new Set(docs.flatMap((d) => (d.reparations || []).map(String)));
  const auj = jour(new Date());
  const lignes = [];
  const ajouter = (l) => lignes.push({ ...l, statut: l.statut || statutDate(l.date, auj) });

  for (const r of regs) {
    const vendeurs = [...new Set((r.affectations || []).map((a) => a.document?.commercial).filter(Boolean).map(String))];
    const st = statutTitre(r);
    ajouter({
      _id: r._id, type: r.mode, date: r.dateEcheance || null, montantM: toM(r.montant), client: String(r.client), numero: r.reference || r.numero,
      documents: (r.affectations || []).map((a) => a.document?.numero).filter(Boolean), boutique: String(r.boutique || ''), banque: r.banque || '',
      vendeurs, caissier: r.createdBy ? String(r.createdBy) : '', etatTitre: st, libelleEtat: STATUTS[st],
    });
  }
  for (const d of docs) {
    const i = infos.get(String(d._id));
    const resteM = toM(i?.reste);
    if (resteM <= 0) continue;
    ajouter({
      _id: d._id, type: 'CREDIT', date: d.dateEcheance || null, montantM: resteM, client: String(d.client), numero: d.numero,
      documents: [d.numero], boutique: String(d.boutique || ''), banque: '', vendeurs: d.commercial ? [String(d.commercial)] : [],
      caissier: d.createdBy ? String(d.createdBy) : '', dateDocument: d.date,
    });
  }
  for (const r of reps) {
    if (facturees.has(String(r._id))) continue;
    const resteM = Math.max(0, toM(prixTotalReparation(r)) - toM(r.acompte));
    if (resteM <= 0) continue;
    ajouter({
      _id: r._id, type: 'REPARATION', date: null, montantM: resteM, client: String(r.client), numero: r.numero || '', documents: [r.numero || ''],
      boutique: String(r.boutique || ''), banque: '', vendeurs: [], caissier: '', dateDocument: r.dateReception || r.createdAt,
    });
  }
  for (const o of occs) {
    const payeM = (o.paiements || []).reduce((s, p) => s + toM(p.montant), 0);
    let resteM = Math.max(0, toM(o.prix) - payeM);
    if (resteM <= 0) continue;
    const base = { type: 'OCCASION', client: String(o.client), numero: o.numero || '', documents: [o.numero || ''], boutique: String(o.boutique || ''), banque: '', vendeurs: [], caissier: o.createdBy ? String(o.createdBy) : '', dateDocument: o.dateVente || o.createdAt };
    (o.echeances || []).forEach((e, k) => {
      const m = Math.min(resteM, Math.max(0, toM(e.montant) - toM(e.montantPaye)));
      if (m <= 0) return;
      resteM -= m;
      ajouter({ ...base, _id: `${o._id}-${k}`, date: e.date || null, montantM: m });
    });
    if (resteM > 0) ajouter({ ...base, _id: `${o._id}-reste`, date: null, montantM: resteM });
  }
  // ✅ V1.9 §14 : anciennes créances sans document (reste à payer à leur échéance)
  const AS = require('./ancienSoldeService');
  const anciens = [...(await AS.parTiers('client', idClient ? [idClient] : null)).values()].flat();
  for (const a of anciens) {
    const resteM = AS.resteM(a);
    if (resteM <= 0) continue;
    ajouter({
      _id: a._id, type: 'ANCIEN', date: a.dateEcheance || null, montantM: resteM, client: String(a.client), numero: a.numero,
      documents: [a.referenceExterne || a.numero], boutique: String(a.boutique || ''), banque: '', vendeurs: [],
      caissier: a.createdBy ? String(a.createdBy) : '', dateDocument: a.dateOrigine,
    });
  }
  return { lignes, clientsIds: [...new Set([...docs, ...regs, ...reps, ...occs, ...anciens].map((x) => String(x.client)))] };
};

const garder = (l, q) => {
  if (q.vendeur && !l.vendeurs.includes(String(q.vendeur))) return false;
  if (q.caissier && l.caissier !== String(q.caissier)) return false;
  if (q.banque && !l.banque.toLowerCase().includes(String(q.banque).toLowerCase())) return false;
  if (q.type) { const t = String(q.type).split(','); if (!t.includes(l.type)) return false; }
  if (q.statut) { const s = String(q.statut).split(','); if (!s.includes(l.statut) && !s.includes(l.etatTitre)) return false; }
  if (q.du || q.au) {
    if (!l.date) return false;
    const d = jour(l.date);
    if (q.du && d < jour(q.du)) return false;
    if (q.au && d > jour(q.au)) return false;
  }
  return true;
};

const lister = async (q = {}) => dansPortee(q.boutique, async () => {
  const { lignes: toutes } = await lireLignes(q);
  const lignes = toutes.filter((l) => garder(l, q))
    .sort((a, b) => (a.date ? new Date(a.date) : 8.64e15) - (b.date ? new Date(b.date) : 8.64e15) || b.montantM - a.montantM);

  // Avances disponibles des clients concernés (paiements reçus non affectés)
  const ids = q.client && mongoose.isValidObjectId(q.client) ? [new mongoose.Types.ObjectId(String(q.client))] : null;
  let avanceM = 0;
  for (const x of (await calculer(ids)).values()) avanceM += toM(formater(x).avance);

  const somme = (f) => lignes.filter(f).reduce((s, l) => s + l.montantM, 0);
  const auj = jour(new Date());
  const avenir = (n) => somme((l) => l.date && l.statut !== 'echu' && jour(l.date) < plusJours(auj, n + 1));
  const parMois = new Map();
  lignes.filter((l) => l.date && l.statut !== 'echu').forEach((l) => {
    const d = new Date(l.date);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const m = parMois.get(k) || { mois: k, montantM: 0, nb: 0, titresM: 0, creditM: 0 };
    m.montantM += l.montantM; m.nb += 1;
    if (TITRES.includes(l.type)) m.titresM += l.montantM; else m.creditM += l.montantM;
    parMois.set(k, m);
  });
  const titreM = (t) => somme((l) => l.type === t);
  const libreM = somme((l) => !TITRES.includes(l.type));

  // Noms : clients, boutiques, personnes
  const visibles = lignes.slice(0, MAX_LIGNES);
  const idsClients = [...new Set(visibles.map((l) => l.client))];
  const idsUsers = [...new Set(lignes.flatMap((l) => [...l.vendeurs, l.caissier]).filter(Boolean))];
  const [clients, users, bouts] = await Promise.all([
    Client.find({ _id: { $in: idsClients } }).select('code nom phone').lean(),
    User.find({ _id: { $in: idsUsers } }).select('username firstName lastName').lean(),
    Boutique.find({ _id: { $in: [...new Set(lignes.map((l) => l.boutique).filter(Boolean))] } }).select('nom').lean(),
  ]);
  const cl = new Map(clients.map((c) => [String(c._id), c]));
  const us = new Map(users.map((u) => [String(u._id), nomUser(u)]));
  const bo = new Map(bouts.map((b) => [String(b._id), b.nom]));
  const vendeursSet = new Set(lignes.flatMap((l) => l.vendeurs));
  const caissiersSet = new Set(lignes.map((l) => l.caissier).filter(Boolean));

  return {
    kpis: {
      creditLibre: fromM(libreM), traites: fromM(titreM('TRAITE')), cheques: fromM(titreM('CHEQUE')),
      creanceTotale: fromM(somme(() => true)), avance: fromM(avanceM),
      echu: fromM(somme((l) => l.statut === 'echu')), sansEcheance: fromM(somme((l) => !l.date)),
      nbClients: new Set(lignes.map((l) => l.client)).size, nbLignes: lignes.length,
    },
    previsions: {
      aujourdhui: fromM(somme((l) => l.statut === 'aujourdhui')), j7: fromM(avenir(7)), j30: fromM(avenir(30)),
      parMois: [...parMois.values()].sort((a, b) => a.mois.localeCompare(b.mois)).map((m) => ({ mois: m.mois, nb: m.nb, montant: fromM(m.montantM), titres: fromM(m.titresM), credit: fromM(m.creditM) })),
    },
    lignes: visibles.map((l) => ({
      _id: l._id, type: l.type, libelleType: TYPES[l.type], date: l.date, montant: fromM(l.montantM), numero: l.numero, documents: l.documents,
      client: l.client, clientNom: cl.get(l.client)?.nom || '', clientCode: cl.get(l.client)?.code || '', clientTel: cl.get(l.client)?.phone || '',
      boutique: l.boutique, boutiqueNom: bo.get(l.boutique) || '', banque: l.banque,
      vendeur: l.vendeurs.map((v) => us.get(v)).filter(Boolean).join(', '), caissier: us.get(l.caissier) || '',
      statut: l.statut, libelleStatut: STATUTS_ECH[l.statut], etatTitre: l.etatTitre || '', libelleEtat: l.libelleEtat || '',
      dateDocument: l.dateDocument || null,
    })),
    tronque: lignes.length > MAX_LIGNES,
    vendeurs: [...vendeursSet].map((id) => ({ _id: id, nom: us.get(id) || '' })).sort((a, b) => a.nom.localeCompare(b.nom)),
    caissiers: [...caissiersSet].map((id) => ({ _id: id, nom: us.get(id) || '' })).sort((a, b) => a.nom.localeCompare(b.nom)),
  };
});

const excel = (r) => {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Échéances clients');
  const fmt = '#,##0.000';
  const h = ws.addRow(['Échéance', 'Type', 'N°', 'Documents', 'Client', 'Code', 'Téléphone', 'Boutique', 'Banque', 'Vendeur', 'Caissier', 'Montant', 'Statut']);
  h.font = { bold: true };
  r.lignes.forEach((l) => {
    const x = ws.addRow([l.date ? new Date(l.date) : 'Sans échéance', l.libelleType, l.numero, (l.documents || []).join(', '), l.clientNom, l.clientCode, l.clientTel, l.boutiqueNom, l.banque, l.vendeur, l.caissier, l.montant, l.libelleEtat ? `${l.libelleStatut} · ${l.libelleEtat}` : l.libelleStatut]);
    if (l.date) x.getCell(1).numFmt = 'dd/mm/yyyy';
    x.getCell(12).numFmt = fmt;
  });
  const t = ws.addRow(['Total', '', '', '', '', '', '', '', '', '', '', r.kpis.creanceTotale, '']);
  t.font = { bold: true }; t.getCell(12).numFmt = fmt;
  ws.columns = [14, 22, 16, 24, 26, 10, 14, 16, 16, 18, 18, 14, 24].map((width) => ({ width }));
  const wp = wb.addWorksheet('Prévisions');
  [['Échu', r.kpis.echu], ["Aujourd'hui", r.previsions.aujourdhui], ['7 prochains jours', r.previsions.j7], ['30 prochains jours', r.previsions.j30], ['Sans échéance', r.kpis.sansEcheance], ['Avances disponibles', r.kpis.avance]]
    .forEach(([l, v]) => { const x = wp.addRow([l, v]); x.getCell(2).numFmt = fmt; });
  wp.addRow([]);
  wp.addRow(['Mois', 'Montant', 'Dont titres', 'Dont crédit', 'Lignes']).font = { bold: true };
  r.previsions.parMois.forEach((m) => { const x = wp.addRow([m.mois, m.montant, m.titres, m.credit, m.nb]); [2, 3, 4].forEach((i) => { x.getCell(i).numFmt = fmt; }); });
  wp.columns = [{ width: 22 }, { width: 15 }, { width: 15 }, { width: 15 }, { width: 8 }];
  return wb;
};

module.exports = { lister, excel, TYPES, STATUTS_ECH };
