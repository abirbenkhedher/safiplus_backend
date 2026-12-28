const mongoose = require('mongoose');
const DocumentVente = require('../models/DocumentVente');
const Reglement = require('../models/Reglement');
const Reparation = require('../models/Reparation');
const svc = require('../services/venteService');
const { getParametres, requireBoutiqueId } = require('../services/atelierService');
const { logAction } = require('../services/historyService');
const { prixTotalReparation } = require('../utils/statutReparation');
const { AppError, rangeFromQuery } = require('../utils/appError');

// ============================================================
// ✅ GESTION COMMERCIALE — documents de vente
// ============================================================
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const oid = (id, label = 'Identifiant') => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(`${label} invalide`);
  return new mongoose.Types.ObjectId(String(id));
};
const log = (req, doc, action, comment) => logAction({
  entityType: 'DocumentVente', entityId: doc._id, action, userId: req.user._id, req,
  comment: comment || `${doc.type} ${doc.numero || '(brouillon)'}`,
});

/** Réponse d'un brouillon : client renseigné (libellé dans le formulaire). */
const avecClient = (doc) => doc.populate('client', 'code nom phone matriculeFiscal');

const populateDoc = (q) => q
  .populate('client', 'code nom phone email adresse matriculeFiscal comptoir')
  .populate('createdBy', 'username firstName lastName')
  .populate('commercial', 'username firstName lastName')
  .populate('validePar', 'username firstName lastName')
  .populate('origines', 'type numero statut')
  .populate('factureOrigine', 'numero netAPayer montantAvoirs')
  // ✅ §2.5 liens permanents : facture de tickets ↔ tickets
  .populate('tickets', 'numero date netAPayer clientSnapshot client')
  .populate('facturation.facture', 'numero statut');

// GET /api/ventes
exports.list = async (req, res) => {
  const q = { isDeleted: false };
  const { type, statut, client, search, paiement } = req.query;
  if (type && DocumentVente.TYPES.includes(type)) q.type = type;
  if (statut) q.statut = statut;
  if (client) q.client = oid(client, 'Client');
  if (req.query.commercial) q.commercial = oid(req.query.commercial, 'Commercial');
  if (req.query.from || req.query.to) {
    const [from, to] = rangeFromQuery(req.query);
    q.date = { $gte: from, $lte: to };
  }
  if (search) {
    const s = esc(search);
    // ✅ Référence / code de l'article aussi (ex. retrouver le ticket d'un article rapporté)
    const Stock = require('../models/Stock');
    const parRef = await Stock.find({ $or: [{ reference: { $regex: s, $options: 'i' } }, { code: { $regex: s, $options: 'i' } }] })
      .select('_id').limit(200).lean();
    q.$or = [
      { numero: { $regex: s, $options: 'i' } },
      { 'clientSnapshot.nom': { $regex: s, $options: 'i' } },
      { 'lignes.designation': { $regex: s, $options: 'i' } },
      { 'lignes.code': { $regex: s, $options: 'i' } },
      ...(parRef.length ? [{ 'lignes.stock': { $in: parRef.map((x) => x._id) } }] : []),
    ];
  }
  const all = String(req.query.limit) === 'all';
  const limit = all ? 0 : Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
  let docs = await DocumentVente.find(q)
    .select('-lignes -vendeurSnapshot')
    .populate('client', 'code nom phone')
    .populate('commercial', 'username firstName lastName')
    .populate('createdBy', 'username firstName lastName')
    .sort({ date: -1, createdAt: -1 })
    .limit(limit)
    .lean();
  const infos = await svc.infosPaiementMany(docs);
  docs = docs.map((d) => ({ ...d, paiement: infos.get(String(d._id)) || null }));
  // ✅ Articles de chaque document avec leur référence + désignation (colonne de la liste)
  if (docs.length) {
    const Stock = require('../models/Stock');
    const avecLignes = await DocumentVente.find({ _id: { $in: docs.map((d) => d._id) } })
      .select('lignes.type lignes.stock lignes.code lignes.designation lignes.quantite').lean();
    const stocks = await Stock.find({ _id: { $in: avecLignes.flatMap((d) => d.lignes.map((l) => l.stock).filter(Boolean)) } })
      .select('reference code').lean();
    const refDe = new Map(stocks.map((x) => [String(x._id), x.reference || x.code || '']));
    const parDoc = new Map(avecLignes.map((d) => [String(d._id), d.lignes.map((l) => ({
      reference: (l.stock && refDe.get(String(l.stock))) || l.code || '', designation: l.designation, quantite: l.quantite,
    }))]));
    docs = docs.map((d) => ({ ...d, articles: parDoc.get(String(d._id)) || [] }));
  }
  if (paiement) docs = docs.filter((d) => d.paiement?.etat === paiement || (paiement === 'impaye' && d.paiement && d.paiement.reste > 0));
  res.json({ success: true, data: docs });
};

// GET /api/ventes/:id
exports.getOne = async (req, res) => {
  const doc = await populateDoc(DocumentVente.findOne({ _id: oid(req.params.id), isDeleted: false })).lean();
  if (!doc) throw new AppError('Document introuvable', 404);
  const payable = ['FACTURE', 'TICKET'].includes(doc.type);
  const [paiement, reglements, avoirs, derives, avancement] = await Promise.all([
    payable && doc.statut === 'valide' ? svc.infosPaiement(doc) : null,
    payable
      ? Reglement.find({ 'affectations.document': doc._id }).select('numero date mode montant reference statut affectations sens').sort({ date: 1 }).lean()
      : [],
    payable
      ? DocumentVente.find({ factureOrigine: doc._id, isDeleted: false }).select('numero statut netAPayer date nature').lean()
      : [],
    DocumentVente.find({ origines: doc._id, isDeleted: false }).select('type numero statut').lean(),
    svc.avancementDocument(doc),
  ]);
  const regl = reglements.map((r) => ({
    ...r,
    montantFacture: (r.affectations || []).filter((a) => String(a.document) === String(doc._id)).reduce((s, a) => s + a.montant, 0),
    affectations: undefined,
  }));
  // ✅ Référence de l'article sur chaque ligne (détail du document)
  const Stock = require('../models/Stock');
  const refs = await Stock.find({ _id: { $in: (doc.lignes || []).map((l) => l.stock).filter(Boolean) } }).select('reference code').lean();
  const refDe = new Map(refs.map((x) => [String(x._id), x.reference || x.code || '']));
  doc.lignes = (doc.lignes || []).map((l) => ({ ...l, reference: (l.stock && refDe.get(String(l.stock))) || l.code || '' }));
  res.json({ success: true, data: { ...doc, paiement, reglements: regl, avoirs, derives, avancement } });
};

// POST /api/ventes
exports.create = async (req, res) => {
  const doc = await svc.creerBrouillon(req.body, req.user._id);
  await log(req, doc, 'CREATE');
  res.status(201).json({ success: true, message: 'Brouillon créé', data: await avecClient(doc) });
};

// PUT /api/ventes/:id
exports.update = async (req, res) => {
  const doc = await svc.modifierBrouillon(oid(req.params.id), { ...req.body });
  await log(req, doc, 'UPDATE');
  res.json({ success: true, message: 'Brouillon enregistré', data: await avecClient(doc) });
};

// PUT /api/ventes/:id/commercial — commercial qui a réalisé la vente (même validée)
exports.changerCommercial = async (req, res) => {
  const { doc, ancien } = await svc.changerCommercial(oid(req.params.id), req.body.commercial || null);
  await logAction({
    entityType: 'DocumentVente', entityId: doc._id, action: 'UPDATE', userId: req.user._id, req,
    oldValue: ancien ? String(ancien) : null, newValue: doc.commercial ? String(doc.commercial) : null,
    comment: `${doc.type} ${doc.numero || '(brouillon)'} : commercial modifié`,
  });
  const out = await populateDoc(DocumentVente.findById(doc._id)).lean();
  res.json({ success: true, message: 'Commercial enregistré', data: out });
};

// DELETE /api/ventes/:id
exports.remove = async (req, res) => {
  const doc = await svc.supprimerBrouillon(oid(req.params.id));
  await log(req, doc, 'DELETE');
  res.json({ success: true, message: 'Brouillon supprimé' });
};

// POST /api/ventes/:id/valider
exports.valider = async (req, res) => {
  const doc = await svc.valider(oid(req.params.id), req.user._id, { remboursement: req.body?.remboursement });
  await log(req, doc, 'VALIDATE', `${doc.type} ${doc.numero} validé(e) — ${doc.netAPayer} DT`);
  const rembourse = doc.$locals?.rembourse;
  res.json({
    success: true,
    message: `${doc.numero} validé${rembourse > 0 ? ` — ${rembourse} DT remboursé(s)` : rembourse === 0 ? ' — rien à rembourser (facture non payée : sa dette diminue)' : ''}`,
    data: doc, rembourse: rembourse ?? null,
  });
};

// POST /api/ventes/:id/statut  { statut: accepte | refuse | valide }
exports.statutDevis = async (req, res) => {
  const doc = await svc.changerStatutDevis(oid(req.params.id), req.body.statut);
  await log(req, doc, 'STATUS_CHANGE', `Devis ${doc.numero} : ${doc.statut}`);
  res.json({ success: true, data: doc });
};

// POST /api/ventes/:id/annuler  { motif }
exports.annuler = async (req, res) => {
  const doc = await svc.annuler(oid(req.params.id), String(req.body.motif || '').trim(), req.user._id);
  await log(req, doc, 'CANCEL', `${doc.type} ${doc.numero} annulé : ${doc.motifAnnulation}`);
  res.json({ success: true, message: 'Document annulé', data: doc });
};

// POST /api/ventes/:id/solder  { motif }  → reste d'une commande partiellement livrée abandonné
exports.solder = async (req, res) => {
  const doc = await svc.solder(oid(req.params.id), String(req.body.motif || '').trim(), req.user._id);
  await log(req, doc, 'STATUS_CHANGE', `${doc.type} ${doc.numero} soldé (reste abandonné) : ${doc.motifSolde}`);
  res.json({ success: true, message: 'Reste soldé', data: doc });
};

// POST /api/ventes/:id/transformer  { type: BL | FACTURE }
exports.transformer = async (req, res) => {
  const doc = await svc.transformer(oid(req.params.id), req.body.type, req.user._id);
  await log(req, doc, 'CREATE', `${doc.type} (brouillon) créé par transformation`);
  res.status(201).json({ success: true, message: 'Brouillon créé', data: await avecClient(doc) });
};

// POST /api/ventes/:id/avoir
exports.avoir = async (req, res) => {
  const nature = req.body?.nature === 'retour' ? 'retour' : 'avoir';
  const doc = await svc.creerAvoir(oid(req.params.id), req.user._id, nature);
  const lib = nature === 'retour' ? 'Bon de retour' : 'Avoir';
  await log(req, doc, 'CREATE', `${lib} (brouillon) créé`);
  res.status(201).json({ success: true, message: `${lib} créé en brouillon`, data: await avecClient(doc) });
};

// POST /api/ventes/depuis  { type, client, reparations: [], bls: [] }
exports.depuis = async (req, res) => {
  const { type, client, reparations, bls } = req.body;
  const doc = await svc.depuis({
    type, client: client ? oid(client, 'Client') : null,
    reparations: (reparations || []).map((x) => oid(x, 'Réparation')),
    bls: (bls || []).map((x) => oid(x, 'BL')),
  }, req.user._id);
  await log(req, doc, 'CREATE', `${doc.type} (brouillon) créé depuis ${(reparations || []).length} réparation(s) / ${(bls || []).length} BL`);
  res.status(201).json({ success: true, message: 'Brouillon créé', data: await avecClient(doc) });
};

// GET /api/ventes/a-facturer?client=  → réparations et BL non facturés du client
exports.aFacturer = async (req, res) => {
  const client = oid(req.query.client, 'Client');
  const boutique = requireBoutiqueId();
  const reps = await Reparation.find({ client, boutique, isDeleted: { $ne: true } })
    .select('numero prix acompte diagnosticImprevus dateReception dateCloture panneType marque modele status')
    .populate('marque modele', 'nom').populate('status', 'label')
    .sort({ dateReception: -1 }).limit(200).lean();
  const facturees = new Set((await DocumentVente.distinct('reparations', {
    type: 'FACTURE', statut: { $in: ['brouillon', 'valide'] }, isDeleted: false, reparations: { $in: reps.map((r) => r._id) },
  })).map(String));
  const bls = await DocumentVente.find({ client, type: 'BL', statut: 'valide', isDeleted: false })
    .select('numero date netAPayer').sort({ date: -1 }).lean();
  res.json({
    success: true,
    data: {
      reparations: reps.filter((r) => !facturees.has(String(r._id))).map((r) => ({
        _id: r._id, numero: r.numero, date: r.dateReception, cloturee: !!r.dateCloture, statut: r.status?.label || '',
        appareil: [r.marque?.nom, r.modele?.nom].filter(Boolean).join(' '), pannes: (r.panneType || []).join(', '),
        prixTotal: prixTotalReparation(r), acompte: r.acompte || 0,
      })),
      bls,
    },
  });
};

// GET /api/ventes/reparation/:id  → documents liés à une réparation
exports.parReparation = async (req, res) => {
  const id = oid(req.params.id, 'Réparation');
  const docs = await DocumentVente.find({ reparations: id, isDeleted: false })
    .select('type numero statut date netAPayer montantAvoirs montantRegleDirect reparations').sort({ createdAt: -1 }).lean();
  const infos = await svc.infosPaiementMany(docs);
  res.json({ success: true, data: docs.map((d) => ({ ...d, paiement: infos.get(String(d._id)) || null })) });
};

// GET /api/ventes/parametres → en-tête + valeurs par défaut (pour les formulaires / impression)
exports.parametres = async (req, res) => {
  const boutique = requireBoutiqueId();
  const p = await getParametres(boutique);
  const commerce = { ...(p.commerce || {}) };
  // ✅ Mode simple / complet : jamais réglé → complet seulement si la boutique a déjà des BC ou BL
  if (typeof commerce.modeComplet !== 'boolean') {
    commerce.modeComplet = !!(await DocumentVente.exists({ boutique, isDeleted: false, type: { $in: ['BC', 'BL'] } }));
  }
  const { raccourcisEffectifs } = require('../utils/raccourcis');
  res.json({ success: true, data: { prixTTC: p.prixTTC, tauxTVA: p.tauxTVA, tauxTVAAutorises: p.tauxTVAAutorises, commerce, modeStock: p.modeStock, raccourcis: raccourcisEffectifs(p.raccourcis) } });
};

// ============================================================
// VENTE COMPTOIR
// ============================================================
// GET /api/ventes/comptoir/articles?search=  → articles vendables de la boutique
exports.articlesComptoir = async (req, res) => {
  const Stock = require('../models/Stock');
  const boutique = requireBoutiqueId();
  const q = { boutique, isActive: { $ne: false }, ...Stock.filtreUsage('vente') };
  const list = await Stock.find(q)
    .select('code reference designation quantite prixIndicatif prixVente prixGros unite typeArticle marque modele qualite categorie tauxTVA cmp')
    .populate('typeArticle marque modele qualite categorie', 'nom')
    .lean();
  const { filtrerArticles } = require('../utils/rechercheArticle');
  const label = (a) => Stock.nomDe(a);
  // ✅ CMUP (coût moyen HT) affiché au vendeur, jamais imprimé : seulement si autorisé à voir les coûts
  const voitCout = require('../services/analysesVentesService').voitMarges(req.user);
  const tous = list
    .map((a) => ({ _id: a._id, code: a.code || '', reference: a.reference || '', designation: label(a) || a.code || 'Article', categorie: a.categorie?.nom || '', quantite: a.quantite, prix: Stock.prixVenteDe(a), prixGros: a.prixGros ?? null, unite: a.unite || '', tauxTVA: a.tauxTVA ?? null, ...(voitCout ? { cmp: a.cmp ?? null } : {}) }))
    .sort((a, b) => a.designation.localeCompare(b.designation, 'fr'));
  // ✅ §2.2 : référence / code exact en tête, puis tous les mots (ordre, accents, espaces ignorés)
  const recherche = {}; // ✅ 2026-12-23 : correction de la recherche qui tolère les fautes
  const data = filtrerArticles(tous, req.query.search, (a) => ({ code: a.code, reference: a.reference, texte: `${a.designation} ${a.categorie}` }), (a) => a.designation, recherche)
    .slice(0, 50);
  // ✅ Prix promotionnel en cours (prix normal inchangé)
  const avecPromo = await require('../services/promotionService').enrichir(data, { stockDe: (a) => ({ prixVente: a.prix }) });
  res.json({ success: true, data: avecPromo, ...(recherche.correction ? { correction: recherche.correction, ignores: recherche.ignores } : {}) });
};

// GET /api/ventes/comptoir/favoris → grille de la caisse : les 12 articles les plus vendus (60 jours),
//   complétée par les autres articles vendables en stock (boutique neuve : grille déjà utile)
exports.favorisComptoir = async (req, res) => {
  const mongoose = require('mongoose');
  const Stock = require('../models/Stock');
  const boutique = requireBoutiqueId();
  const MAX = 12;
  const depuis = new Date(Date.now() - 60 * 24 * 3600 * 1000);
  const top = await DocumentVente.aggregate([
    { $match: { boutique: new mongoose.Types.ObjectId(String(boutique)), type: 'TICKET', statut: 'valide', isDeleted: false, date: { $gte: depuis } } },
    { $unwind: '$lignes' },
    { $match: { 'lignes.stock': { $ne: null } } },
    { $group: { _id: '$lignes.stock', qte: { $sum: '$lignes.quantite' } } },
    { $sort: { qte: -1 } },
    { $limit: 40 },
  ]);
  const base = { boutique, isActive: { $ne: false }, ...Stock.filtreUsage('vente') };
  const champs = 'code reference designation quantite prixIndicatif prixVente prixGros unite typeArticle marque modele qualite categorie tauxTVA cmp';
  const voitCout = require('../services/analysesVentesService').voitMarges(req.user);
  const ref = 'typeArticle marque modele qualite categorie';
  const rang = new Map(top.map((t, i) => [String(t._id), i]));

  // ✅ Grille choisie par la boutique : ses articles, dans son ordre (même sans stock : on voit « Stock 0 »)
  const { grilleComptoir = [], grilleComptoirPerso } = await getParametres(boutique);
  const perso = !!grilleComptoirPerso || grilleComptoir.length > 0;
  let liste;
  if (perso) {
    const choisis = await Stock.find({ ...base, _id: { $in: grilleComptoir } }).select(champs).populate(ref, 'nom').lean();
    const ordre = new Map(grilleComptoir.map((id, i) => [String(id), i]));
    liste = choisis.sort((a, b) => ordre.get(String(a._id)) - ordre.get(String(b._id)));
  } else {
    const vendus = top.length ? await Stock.find({ ...base, _id: { $in: top.map((t) => t._id) } }).select(champs).populate(ref, 'nom').lean() : [];
    vendus.sort((a, b) => rang.get(String(a._id)) - rang.get(String(b._id)));
    liste = vendus.slice(0, MAX);
  }
  if (!perso && liste.length < MAX) {
    const autres = await Stock.find({ ...base, _id: { $nin: liste.map((a) => a._id) }, quantite: { $gt: 0 } })
      .select(champs).populate(ref, 'nom').sort({ updatedAt: -1 }).limit(MAX - liste.length).lean();
    liste = liste.concat(autres);
  }
  const data = liste.map((a) => ({
    _id: a._id, code: a.code || '', reference: a.reference || '', designation: Stock.nomDe(a) || a.code || 'Article', categorie: a.categorie?.nom || '',
    quantite: a.quantite, prix: Stock.prixVenteDe(a), prixGros: a.prixGros ?? null, unite: a.unite || '', tauxTVA: a.tauxTVA ?? null,
    vendu: rang.has(String(a._id)), ...(voitCout ? { cmp: a.cmp ?? null } : {}),
  }));
  const avecPromo = await require('../services/promotionService').enrichir(data, { stockDe: (a) => ({ prixVente: a.prix }) });
  res.json({ success: true, data: avecPromo, perso });
};

// PUT /api/ventes/comptoir/grille  { articles: [stockId…], automatique? }
//   → grille personnalisée (ordre conservé, vide permis) ; automatique: true = plus vendus
exports.grilleComptoir = async (req, res) => {
  const Stock = require('../models/Stock');
  const ParametresAtelier = require('../models/ParametresAtelier');
  const boutique = requireBoutiqueId();
  const MAX_GRILLE = 60;
  const brut = Array.isArray(req.body?.articles) ? req.body.articles : [];
  const ids = [...new Set(brut.map(String))];
  if (ids.length > MAX_GRILLE) throw new AppError(`${MAX_GRILLE} produits au maximum sur la grille`, 400);
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new AppError('Article invalide', 400);
  // Seuls les articles vendables de la boutique sont gardés (ordre demandé conservé)
  const valides = new Set((await Stock.find({ boutique, isActive: { $ne: false }, ...Stock.filtreUsage('vente'), _id: { $in: ids } })
    .select('_id').lean()).map((a) => String(a._id)));
  const automatique = req.body?.automatique === true;
  const grille = automatique ? [] : ids.filter((id) => valides.has(id));

  let doc = await ParametresAtelier.findOne({ boutique });
  if (!doc) doc = new ParametresAtelier({ boutique });
  doc.grilleComptoir = grille;
  doc.grilleComptoirPerso = !automatique;
  doc.updatedBy = req.user._id;
  await doc.save();
  await logAction({
    entityType: 'ParametresAtelier', entityId: doc._id, action: 'UPDATE', userId: req.user._id, req,
    changes: { grilleComptoir: automatique ? 'automatique' : `${grille.length} produit(s) choisis` },
  });
  res.json({
    success: true,
    message: automatique ? 'Grille automatique rétablie' : grille.length ? 'Grille de la caisse enregistrée' : 'Grille vidée : aucun produit affiché',
    data: { articles: grille, perso: !automatique },
  });
};

// POST /api/ventes/comptoir  { client?, lignes, paiements: [{ mode, montant, reference }] }
exports.venteComptoir = async (req, res) => {
  const body = { ...req.body };
  if (body.client) body.client = oid(body.client, 'Client');
  const r = await svc.venteComptoir(body, req.user._id);
  await log(req, r.ticket, 'CREATE', `Vente comptoir ${r.ticket.numero} — ${r.ticket.netAPayer} DT`);
  for (const reg of r.reglements) {
    await logR(req, reg, 'PAYMENT', `Règlement ${reg.numero} : ${reg.montant} DT (${reg.mode}) — ${r.ticket.numero}`);
  }
  const ticket = await populateDoc(DocumentVente.findById(r.ticket._id)).lean();
  res.status(201).json({
    success: true,
    message: `Vente ${ticket.numero} enregistrée${r.avertissementTva ? ` — ⚠️ ${r.avertissementTva}` : ''}`,
    data: {
      ...r,
      ticket: {
        ...ticket,
        paiement: await svc.infosPaiement(ticket),
        reglements: r.reglements.map((x) => ({ ...x.toObject(), montantFacture: x.montant })),
      },
    },
  });
};

// POST /api/ventes/echange  → échange au comptoir (retour + nouveau ticket, une transaction)
exports.echange = async (req, res) => {
  const body = { ...req.body };
  if (body.client) body.client = oid(body.client, 'Client');
  const r = await svc.echange(body, req.user._id);
  if (r.apercu) return res.json({ success: true, data: r });
  for (const d of r.avoirs) await log(req, d, 'VALIDATE', `Bon de retour ${d.numero} (échange ${r.ticket.numero}) — ${d.netAPayer} DT`);
  await log(req, r.ticket, 'CREATE', `Échange ${r.ticket.numero} — ${r.ticket.netAPayer} DT (valeur rendue ${r.utilise} DT)`);
  for (const reg of r.reglements) {
    await logR(req, reg, 'PAYMENT', `Règlement ${reg.numero} : ${reg.montant} DT (${reg.mode}) — échange ${r.ticket.numero}`);
  }
  const ticket = await populateDoc(DocumentVente.findById(r.ticket._id)).lean();
  const avoirs = await populateDoc(DocumentVente.find({ _id: { $in: r.avoirs.map((d) => d._id) } })).lean();
  res.status(201).json({
    success: true,
    message: `Échange ${ticket.numero} enregistré`,
    data: {
      ...r,
      avoirs,
      ticket: { ...ticket, paiement: await svc.infosPaiement(ticket), reglements: r.reglements.filter((x) => x.sens === 'ENCAISSEMENT').map((x) => ({ ...x.toObject(), montantFacture: x.montant })) },
      reglements: r.reglements.map((x) => x.toObject()),
    },
  });
};

// GET /api/ventes/comptoir/jour?from&to  (défaut : aujourd'hui)
exports.comptoirJour = async (req, res) => {
  const { jourKey } = require('../utils/appError');
  const q = { from: req.query.from || jourKey(), to: req.query.to || req.query.from || jourKey() };
  const [from, to] = rangeFromQuery(q);
  res.json({ success: true, data: await svc.comptoirJour({ from, to }) });
};

// ============================================================
// RÈGLEMENTS
// ============================================================
const logR = (req, r, action, comment) => logAction({
  entityType: 'Reglement', entityId: r._id, action, userId: req.user._id, req, comment,
});

// GET /api/reglements
exports.listReglements = async (req, res) => {
  const q = {};
  if (req.query.client) q.client = oid(req.query.client, 'Client');
  // mode=CHEQUE,TRAITE → portefeuille des effets
  if (req.query.mode) q.mode = String(req.query.mode).includes(',') ? { $in: String(req.query.mode).split(',') } : req.query.mode;
  if (req.query.statut) q.statut = req.query.statut;
  if (req.query.etatCheque) q.etatCheque = req.query.etatCheque;
  if (req.query.from || req.query.to) {
    const [from, to] = rangeFromQuery(req.query);
    q.date = { $gte: from, $lte: to };
  }
  const data = await Reglement.find(q)
    .populate('client', 'code nom phone').populate('affectations.document', 'numero')
    .populate('createdBy', 'username firstName lastName')
    .sort({ date: -1, createdAt: -1 }).limit(1000).lean();
  res.json({ success: true, data });
};

// POST /api/reglements
exports.createReglement = async (req, res) => {
  const body = { ...req.body };
  if (Array.isArray(body.affectations)) {
    body.affectations = body.affectations.map((a) => ({ document: oid(a.document, 'Facture'), montant: a.montant }));
  }
  const r = await svc.creerReglement(body, req.user._id);
  await logR(req, r, 'PAYMENT', `${r.sens === 'REMBOURSEMENT' ? 'Remboursement' : 'Règlement'} ${r.numero} : ${r.montant} DT (${r.mode})`);
  res.status(201).json({ success: true, message: `Règlement ${r.numero} enregistré`, data: r });
};

// POST /api/reglements/:id/affecter
exports.affecterReglement = async (req, res) => {
  const body = { ...req.body };
  if (Array.isArray(body.affectations)) {
    body.affectations = body.affectations.map((a) => ({ document: oid(a.document, 'Facture'), montant: a.montant }));
  }
  const r = await svc.affecterReste(oid(req.params.id), body, req.user._id);
  await logR(req, r, 'UPDATE', `Règlement ${r.numero} affecté`);
  res.json({ success: true, message: 'Affectation enregistrée', data: r });
};

// POST /api/reglements/:id/annuler  { motif }
exports.annulerReglement = async (req, res) => {
  const r = await svc.annulerReglement(oid(req.params.id), String(req.body.motif || '').trim(), req.user._id);
  await logR(req, r, 'CANCEL', `Règlement ${r.numero} annulé : ${r.motifAnnulation}`);
  res.json({ success: true, message: 'Règlement annulé', data: r });
};

// POST /api/reglements/:id/cheque  { etat }
exports.etatCheque = async (req, res) => {
  const r = await svc.changerEtatCheque(oid(req.params.id), req.body.etat, req.user._id, { motif: req.body.motif, date: req.body.date, compteBancaire: req.body.compteBancaire });
  await logR(req, r, req.body.etat === 'impaye' ? 'CANCEL' : 'UPDATE', `Chèque ${r.numero} : ${req.body.etat}`);
  res.json({ success: true, data: r });
};

// GET /api/reglements/impayees?client=
exports.impayees = async (req, res) => {
  const data = await svc.facturesImpayees(oid(req.query.client, 'Client'));
  res.json({ success: true, data });
};

// GET /api/reglements/releve/:clientId
exports.releve = async (req, res) => {
  res.json({ success: true, data: await svc.releve(oid(req.params.clientId, 'Client')) });
};

// GET /api/reglements/solde/:clientId
exports.solde = async (req, res) => {
  const id = oid(req.params.clientId, 'Client');
  const [s, credit] = await Promise.all([svc.soldeClient(id), svc.creditDisponible(id)]);
  res.json({ success: true, data: { ...s, creditDisponible: credit } });
};

// ============================================================
// ✅ AVOIRS / RETOURS RAPIDES (créés et validés en une fois)
// ============================================================
const repAvoirs = async (req, res, avoirs) => {
  const total = avoirs.reduce((s, d) => s + Math.round(Number(d.netAPayer) * 1000), 0) / 1000;
  const rembourse = avoirs.reduce((s, d) => s + Math.round(Number(d.$locals?.rembourse || 0) * 1000), 0) / 1000;
  for (const d of avoirs) await log(req, d, 'VALIDATE', `${d.nature === 'retour' ? 'Bon de retour' : 'Avoir'} ${d.numero} validé — ${d.netAPayer} DT`);
  const docs = await populateDoc(DocumentVente.find({ _id: { $in: avoirs.map((d) => d._id) } })).lean();
  const garde = Math.round((total - rembourse) * 1000) / 1000;
  res.status(201).json({
    success: true,
    message: `${avoirs.map((d) => d.numero).join(', ')} validé(s) — ${total} DT`
      + (rembourse > 0 ? ` · ${rembourse} DT remboursé(s)` : '')
      + (garde > 0 ? ` · ${garde} DT ${req.body?.remboursement?.mode ? 'déduit(s) du reste à payer' : 'en crédit client ou déduit(s) du reste à payer'}` : ''),
    data: docs, total, rembourse,
  });
};

// POST /api/ventes/:id/avoir-rapide  { nature, lignes?: [{ index, quantite }], remboursement?: { mode } }
exports.avoirRapide = async (req, res) => {
  const avoirs = await svc.avoirRapide(oid(req.params.id), req.body || {}, req.user._id);
  await repAvoirs(req, res, avoirs);
};

// POST /api/ventes/retour  { client?, numero?, nature, lignes: [{ stock, quantite }], remboursement?: { mode } }
exports.retourRapide = async (req, res) => {
  const body = { ...req.body };
  if (body.client) body.client = oid(body.client, 'Client');
  const avoirs = await svc.retourRapide(body, req.user._id);
  await repAvoirs(req, res, avoirs);
};

// GET /api/ventes/a-valider/nombre → brouillons en attente (badge du menu)
exports.nombreAValider = async (req, res) => {
  // data = total (badge du menu) ; parType = brouillons par onglet (FACTURE, DEVIS…)
  const { total, parType } = await svc.nombreBrouillons();
  res.json({ success: true, data: total, parType });
};

// GET /api/reglements/creances
exports.creances = async (req, res) => {
  res.json({ success: true, data: await svc.creances() });
};

// GET /api/reglements/journal?from&to
exports.journal = async (req, res) => {
  const [from, to] = rangeFromQuery(req.query);
  res.json({ success: true, data: await svc.journal({ from, to }) });
};

// GET /api/reglements/synthese?from&to
exports.synthese = async (req, res) => {
  const [from, to] = rangeFromQuery(req.query);
  res.json({ success: true, data: await svc.synthese({ from, to }) });
};

// ============================================================
// ✅ §2.5 Transformation des tickets en factures
// ============================================================
const ft = () => require('../services/facturationTicketsService');
const periodeDe = (q) => {
  const { rangeFromQuery } = require('../utils/appError');
  const [from, to] = rangeFromQuery(q);
  return { from, to };
};

// GET /api/ventes/facturation-tickets?from&to&client&caisse&statut → tickets + résumé par état
exports.ticketsAFacturer = async (req, res) => {
  const { from, to } = periodeDe(req.query);
  const r = await ft().listerTickets({ from, to, client: req.query.client || null, caisse: req.query.caisse || null, statut: req.query.statut || null });
  res.json({ success: true, data: { tickets: r.tickets, resume: ft().resumer(r.tous), reglages: { passagerAutorise: r.reglages.passagerAutorise, delaiMaxJours: r.reglages.delaiMaxJours } } });
};

// POST /api/ventes/facturation-tickets/apercu { mode, from, to, client?, caisse?, tickets?, clientFacturation? }
exports.apercuFacturationTickets = async (req, res) => {
  res.json({ success: true, data: await ft().apercu(req.body || {}) });
};

// POST /api/ventes/facturation-tickets { … } → lot de facturation + factures de tickets
exports.genererFacturationTickets = async (req, res) => {
  const r = await ft().generer(req.body || {}, req.user._id);
  for (const f of r.factures) await log(req, f, 'CREATE', `Facture ${f.numero} depuis ${f.tickets.length} ticket(s) — lot ${r.lot.numero}`);
  res.status(201).json({
    success: true,
    message: `${r.factures.length} facture(s) créée(s) (lot ${r.lot.numero}, ${r.lot.nombreTickets} ticket(s), ${r.lot.totalTTC} DT TTC). Aucun nouveau chiffre d'affaires ni encaissement.`,
    data: { lot: r.lot, factures: r.factures.map((f) => ({ _id: f._id, numero: f.numero, netAPayer: f.netAPayer, client: f.clientSnapshot?.nom })), avertissements: r.avertissements },
  });
};

// GET /api/ventes/facturation-tickets/lots → historique des clôtures de facturation
exports.lotsFacturation = async (req, res) => res.json({ success: true, data: await ft().lots() });

// GET /api/ventes/facturation-tickets/rapprochement?from&to[&format=xlsx]
exports.rapprochementTickets = async (req, res) => {
  const r = await ft().rapprochement(periodeDe(req.query));
  if (req.query.format === 'xlsx') {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="rapprochement-ventes.xlsx"');
    await ft().excelRapprochement(r).xlsx.write(res);
    return res.end();
  }
  const { detail, ...synthese } = r; // eslint-disable-line no-unused-vars
  res.json({ success: true, data: synthese });
};
