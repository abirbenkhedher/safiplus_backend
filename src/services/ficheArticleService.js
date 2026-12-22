const mongoose = require('mongoose');
const Stock = require('../models/Stock');
const Boutique = require('../models/Boutique');
const MouvementStock = require('../models/MouvementStock');
const { getTenant, runWithTenant } = require('../config/tenantContext');
const { AppError, rangeFromQuery } = require('../utils/appError');
const { parStock } = require('./stockVendusService');
const money = require('../utils/money');
// Modèles des populate / lectures (chargés même hors de l'application complète)
['User', 'Reparation', 'Client', 'History', 'DocumentVente', 'Depense', 'ReceptionFournisseur', 'ArticleDefectueux', 'NoeudCatalogue', 'Categorie', 'TypeArticle', 'Objet', 'Marque', 'Modele', 'Qualite', 'Fournisseur'].forEach((m) => require(`../models/${m}`));

// ============================================================
// ✅ Cahier V1.9 §2–3 — Fiche article (double-clic dans la liste des articles)
//   - fiche()      : en-tête (identité, classement, cumuls, prix selon les droits) +
//                    stock réel / disponible / vendu par boutique ou dépôt autorisé (même référence)
//   - historique() : onglets ventes, achats, transferts, modifications, journal de stock,
//                    pour l'article de la boutique, une autre boutique, ou toutes (?boutique)
//   Lecture seule, élargie aux boutiques AUTORISÉES de l'utilisateur (jamais d'une autre).
//   Totaux calculés sur toutes les lignes filtrées, puis découpage en pages.
// ============================================================
const MAX_LIGNES = 5000;
const OID = (x) => new mongoose.Types.ObjectId(String(x));
const nomUser = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '' : '');
const sameId = (a, b) => String(a || '') === String(b || '');

const TYPES_VENTES = ['SORTIE_VENTE', 'RETOUR_VENTE', 'VENTE_OCCASION', 'RETOUR_OCCASION', 'RETOUR_DEFECTUEUX'];
const TYPES_ACHATS = ['ENTREE_ACHAT', 'ANNULATION_ACHAT', 'RETOUR_FOURNISSEUR', 'ACHAT_OCCASION', 'ANNULATION_ACHAT_OCCASION'];
const TYPES_TRANSFERTS = ['TRANSFERT_SORTIE', 'TRANSFERT_ENTREE'];

/** Exécute fn avec la lecture élargie aux boutiques autorisées de l'utilisateur. */
const enLecture = async (fn) => {
  const ctx = getTenant() || {};
  const allowed = (ctx.allowed || ctx.boutiques || []).map(OID);
  return runWithTenant({ ...ctx, boutiques: allowed, globalView: false }, async () => fn(allowed));
};

/** Boutiques autorisées (nom), dans l'ordre alphabétique. */
const nomsBoutiques = async (allowed) => {
  const list = await Boutique.find({ _id: { $in: allowed } }).select('nom code').sort({ nom: 1 }).lean();
  return list;
};

/** Article de départ (contexte normal : la boutique connectée ou la vue globale). */
const chargerArticle = async (stockId) => {
  if (!mongoose.isValidObjectId(stockId)) throw new AppError('Article invalide');
  const art = await Stock.findById(stockId)
    .populate('typeArticle marque modele qualite categorie objet', 'nom')
    .populate('catalogue', 'nom chemin niveau')
    .lean();
  if (!art) throw new AppError('Article introuvable', 404);
  return art;
};

/**
 * Fiches visées par ?boutique : '' = l'article seul ; <id> = la fiche de même référence de
 * cette boutique ; 'toutes' = toutes les fiches de même référence des boutiques autorisées.
 * (à appeler dans enLecture)
 */
const fichesVisees = async (art, boutique, allowed) => {
  const b = String(boutique || '').trim();
  if (!b) return [art];
  const cibles = b === 'toutes' ? allowed.map(String) : [b];
  if (b !== 'toutes' && !allowed.some((x) => sameId(x, b))) throw new AppError("Vous n'avez pas accès à cette boutique", 403);
  if (!art.reference) return cibles.includes(String(art.boutique)) ? [art] : [];
  return Stock.find({ reference: art.reference, boutique: { $in: cibles.map(OID) } }).select('_id boutique reference quantite').lean();
};

/** Période facultative (?du&au) : sans dates = depuis la création. */
const periode = (query) => {
  if (!query.du && !query.au) return null;
  const [from, to] = rangeFromQuery({ from: query.du || '2000-01-01', to: query.au });
  return { $gte: from, $lte: to };
};

// ------------------------------------------------------------
// En-tête + stock par boutique
// ------------------------------------------------------------
const fiche = async (stockId, query = {}, { voitCouts = false } = {}) => {
  const art = await chargerArticle(stockId);
  return enLecture(async (allowed) => {
    const bouts = await nomsBoutiques(allowed);
    const nomB = new Map(bouts.map((b) => [String(b._id), b.nom]));

    // Cumuls depuis la création (fiche de la boutique de l'article)
    const cumuls = await MouvementStock.aggregate([
      { $match: { stock: art._id } },
      { $group: { _id: '$type', q: { $sum: '$quantite' }, dernier: { $max: '$createdAt' } } },
    ]);
    const parType = new Map(cumuls.map((c) => [c._id, c]));
    const somme = (types) => types.reduce((s, t) => s + (parType.get(t)?.q || 0), 0);
    const dernier = (types) => types.map((t) => parType.get(t)?.dernier).filter(Boolean).sort((a, b) => b - a)[0] || null;
    const depuisToujours = await parStock([art._id], new Date(0), new Date(8.64e15));

    // Stock et ventes par boutique (même référence), période de la liste (?du&au)
    const [from, to] = rangeFromQuery({ from: query.du, to: query.au });
    const fiches = art.reference
      ? await Stock.find({ reference: art.reference }).select('_id boutique quantite').lean()
      : [{ _id: art._id, boutique: art.boutique, quantite: art.quantite }];
    const vendus = await parStock(fiches.map((f) => f._id), from, to);
    const lignes = fiches.map((f) => ({
      boutique: { _id: f.boutique, nom: nomB.get(String(f.boutique)) || '?' },
      stockId: f._id, courante: sameId(f._id, art._id),
      reel: f.quantite, disponible: f.quantite, // pas de réservation dans SAFITECK : disponible = réel
      vendu: vendus.get(String(f._id)) || 0,
    })).sort((a, b) => (b.courante - a.courante) || a.boutique.nom.localeCompare(b.boutique.nom, 'fr'));
    const total = lignes.reduce((t, l) => ({ reel: t.reel + l.reel, disponible: t.disponible + l.disponible, vendu: t.vendu + l.vendu }), { reel: 0, disponible: 0, vendu: 0 });

    // Classement : Collection › Famille › Catégorie › Sous-catégorie (catalogue à 4 niveaux)
    const niveaux = art.catalogue ? [...String(art.catalogue.chemin || '').split(' › ').filter(Boolean), art.catalogue.nom] : [];

    const article = {
      _id: art._id, reference: art.reference || '', code: art.code || '', designation: Stock.nomDe(art),
      boutique: { _id: art.boutique, nom: nomB.get(String(art.boutique)) || '' },
      collection: niveaux[0] || '', famille: niveaux[1] || '', categorie: niveaux[2] || '', sousCategorie: niveaux[3] || '',
      typeArticle: art.typeArticle?.nom || '', marque: art.marque?.nom || '', modele: art.modele?.nom || '', qualite: art.qualite?.nom || '',
      creeLe: art.createdAt, reel: art.quantite, disponible: art.quantite, unite: art.unite || '',
      cumulAchete: somme(['ENTREE_ACHAT', 'ANNULATION_ACHAT', 'RETOUR_FOURNISSEUR', 'ACHAT_OCCASION', 'ANNULATION_ACHAT_OCCASION']),
      cumulVendu: depuisToujours.get(String(art._id)) || 0,
      dernierAchat: dernier(['ENTREE_ACHAT', 'ACHAT_OCCASION']),
      derniereVente: dernier(['SORTIE_VENTE', 'VENTE_OCCASION']),
      prixVente: Stock.prixVenteDe(art), prixGros: art.prixGros ?? null, tauxTVA: art.tauxTVA ?? null,
      ...(voitCouts ? { dernierCoutAchat: art.dernierCoutAchat ?? null, cmp: art.cmp ?? null } : {}),
    };
    // ✅ Prix promotionnel en cours
    article.promo = (await require('./promotionService').enrichir([art]))[0].promo;
    return { article, periode: { du: query.du || null, au: query.au || null }, boutiques: lignes, total, sansReference: !art.reference };
  });
};

// ------------------------------------------------------------
// Onglets
// ------------------------------------------------------------
const docsParId = async (Model, ids, select, populate) => {
  const uniq = [...new Set(ids.filter(Boolean).map(String))];
  if (!uniq.length) return new Map();
  let q = Model.find({ _id: { $in: uniq.map(OID) } }).select(select);
  if (populate) q = q.populate(populate[0], populate[1]);
  return new Map((await q.lean()).map((d) => [String(d._id), d]));
};

const ligneDe = (doc, m) => (doc?.lignes || []).find((l) => sameId(l.mouvementStock, m._id))
  || (doc?.lignes || []).find((l) => sameId(l.stock, m.stock)) || null;

const remiseTexte = (l) => {
  if (!l) return '';
  if (l.remiseType === 'montant') return l.remiseMontant || l.remise ? String(l.remiseMontant ?? l.remise) : '';
  if (l.remisePct) return `${l.remisePct} %`;
  return l.remise ? String(l.remise) : '';
};

const ongletVentes = async (mvs) => {
  const DocumentVente = require('../models/DocumentVente');
  const { infosPaiementMany } = require('./venteService');
  const docs = await docsParId(DocumentVente, mvs.filter((m) => m.sourceType === 'DocumentVente').map((m) => m.sourceId),
    'type numero date statut client clientSnapshot commercial createdBy boutique lignes netAPayer montantAvoirs montantRegleDirect reparations prixSaisis origines',
    ['commercial createdBy', 'username firstName lastName']);
  const clients = await docsParId(require('../models/Client'), [...docs.values()].map((d) => d.client), 'reference code nom comptoir');
  const paiements = await infosPaiementMany([...docs.values()]);
  // BL facturé : la facture qui le reprend
  const blIds = [...docs.values()].filter((d) => d.type === 'BL').map((d) => d._id);
  const factures = blIds.length
    ? await DocumentVente.find({ origines: { $in: blIds }, type: 'FACTURE', statut: 'valide' }).select('numero origines').lean() : [];
  const factureDuBL = new Map();
  factures.forEach((f) => (f.origines || []).forEach((o) => factureDuBL.set(String(o), f.numero)));
  const defs = await require('../models/ArticleDefectueux').find({
    document: { $in: mvs.filter((m) => m.type === 'RETOUR_DEFECTUEUX').map((m) => m.sourceId).filter(Boolean) },
  }).select('document stock quantite').lean();

  return mvs.map((m) => {
    const d = docs.get(String(m.sourceId));
    const l = ligneDe(d, m);
    const c = d ? clients.get(String(d.client)) : null;
    let quantite = -m.quantite;
    if (m.type === 'RETOUR_DEFECTUEUX') {
      quantite = -(defs.find((x) => sameId(x.document, m.sourceId) && sameId(x.stock, m.stock))?.quantite || l?.quantite || 0);
    }
    const retour = quantite < 0;
    const pu = l?.prixUnitaire ?? null;
    const totalLigne = l ? (d?.prixSaisis === 'HT' ? l.montantHT : l.montantTTC) : null;
    const pay = d ? paiements.get(String(d._id)) : null;
    let reglement = '';
    if (d?.statut === 'annule') reglement = 'Annulé';
    else if (d?.type === 'BL') reglement = factureDuBL.has(String(d._id)) ? `Facturé ${factureDuBL.get(String(d._id))}` : 'À facturer';
    else if (d?.type === 'AVOIR') reglement = 'Avoir';
    else if (pay) reglement = { paye: 'Payé', partiel: 'Partiel', non_paye: 'Non payé' }[pay.etat] || '';
    return {
      _id: m._id, date: m.createdAt, mouvement: m.type,
      typeDocument: d?.type || (m.sourceType === 'VenteOccasion' ? 'OCCASION' : ''), numero: d?.numero || '',
      documentId: d?._id || null, sourceType: m.sourceType || null,
      clientReference: c?.reference || c?.code || d?.clientSnapshot?.code || '',
      client: c?.comptoir ? 'Client comptoir' : (d?.clientSnapshot?.nom || c?.nom || ''),
      quantite, prixUnitaire: pu, remise: remiseTexte(l),
      total: totalLigne === null || totalLigne === undefined ? null : (retour ? -Math.abs(totalLigne) : totalLigne),
      prix: d?.prixSaisis || 'TTC',
      vendeur: nomUser(d?.commercial), caissier: nomUser(d?.createdBy) || nomUser(m.createdBy),
      boutiqueId: m.boutique, reglement, motif: m.motif || '',
    };
  });
};

const ongletAchats = async (mvs, voitCouts) => {
  const Depense = require('../models/Depense');
  const Reception = require('../models/ReceptionFournisseur');
  const ids = (t) => mvs.filter((m) => m.sourceType === t).map((m) => m.sourceId);
  const [deps, recs] = await Promise.all([
    docsParId(Depense, ids('Depense'), 'numero fournisseur fournisseurRef referenceFacture lignes dateDepense', ['fournisseurRef', 'nom reference']),
    docsParId(Reception, ids('ReceptionFournisseur'), 'numero fournisseur fournisseurRef referenceFournisseur lignes date', ['fournisseurRef', 'nom reference']),
  ]);
  return mvs.map((m) => {
    const dep = m.sourceType === 'Depense' ? deps.get(String(m.sourceId)) : null;
    const rec = m.sourceType === 'ReceptionFournisseur' ? recs.get(String(m.sourceId)) : null;
    const doc = dep || rec;
    const l = ligneDe(doc, m);
    const typeDocument = dep ? 'Facture d\'achat' : rec ? 'Bon de livraison' : ({
      EntreeStock: 'Entrée en stock', ACHAT_OCCASION: 'Achat occasion',
    }[m.sourceType] || (m.type === 'RETOUR_FOURNISSEUR' ? 'Retour fournisseur' : m.type === 'ANNULATION_ACHAT' ? "Annulation d'achat" : ''));
    const ligne = {
      _id: m._id, date: m.createdAt, mouvement: m.type, typeDocument,
      numero: doc?.numero || '', numeroFournisseur: rec?.referenceFournisseur || dep?.referenceFacture || '',
      documentId: doc?._id || null, sourceType: m.sourceType || null,
      fournisseur: doc?.fournisseurRef?.nom || doc?.fournisseur || '',
      quantite: m.quantite, boutiqueId: m.boutique, par: nomUser(m.createdBy), motif: m.motif || '',
    };
    if (voitCouts) {
      Object.assign(ligne, {
        prixAchat: l?.prixUnitaire ?? null, remise: remiseTexte(l),
        valeur: l ? (l.montantHT ?? money.mul(l.prixUnitaire || 0, l.quantite || 0)) : money.mul(m.coutUnitaire || 0, Math.abs(m.quantite)),
        frais: l?.fraisImputables || 0, coutUnitaire: m.coutUnitaire ?? null, cmpApres: m.cmpApres ?? null,
      });
      if (m.quantite < 0 && ligne.valeur) ligne.valeur = -Math.abs(ligne.valeur);
    }
    return ligne;
  });
};

const ongletTransferts = (mvs, ids, nomB) => {
  const nos = new Set(ids.map(String));
  return mvs
    // Vue de plusieurs boutiques : un transfert entre deux boutiques visées n'apparaît qu'une fois (la sortie)
    .filter((m) => m.type === 'TRANSFERT_SORTIE' || !nos.has(String(m.sourceId)))
    .map((m) => {
      const envoye = m.type === 'TRANSFERT_SORTIE';
      const texte = String(m.motif || '').replace(/^Transfert (vers|depuis)\s+/i, '');
      const morceaux = texte.split(' · ');
      const bonTrouve = morceaux.length > 1 && /^TR-\d{4}-\d+$/.test(morceaux[1]);
      const autre = bonTrouve ? morceaux[0] : texte;
      const ici = nomB.get(String(m.boutique)) || '';
      const q = Math.abs(m.quantite);
      // Transfert immédiat dans SAFITECK : reçu aussitôt (rien en transit), confirmé par la même personne
      return {
        _id: m._id, date: m.createdAt, numero: bonTrouve ? morceaux[1] : '',
        depart: envoye ? ici : autre, destination: envoye ? autre : ici,
        envoye: q, recu: q, transit: 0, statut: 'Reçu',
        expediteur: nomUser(m.createdBy), recuPar: nomUser(m.createdBy), boutiqueId: m.boutique, sens: envoye ? 'envoye' : 'recu',
      };
    });
};

const CHAMPS_MODIF = {
  designation: 'Désignation', reference: 'Référence', code: 'Code-barres', catalogue: 'Classement',
  categorie: 'Catégorie', typeArticle: "Type d'article", objet: 'Objet', marque: 'Marque', modele: 'Modèle', qualite: 'Qualité',
  tauxTVA: 'Taux de TVA', prixVente: 'Prix de vente', prixIndicatif: 'Prix de vente (tarif)', cmp: 'CMUP',
};
const ongletModifications = async (ids, dates, voitCouts) => {
  const History = require('../models/History');
  const hist = await History.find({
    entityType: 'Stock', entityId: { $in: ids }, action: { $in: ['CREATE', 'UPDATE'] }, ...(dates ? { createdAt: dates } : {}),
  }).sort({ createdAt: -1 }).limit(MAX_LIGNES).populate('user', 'username firstName lastName').lean();
  // Noms des valeurs de classement (identifiants)
  const refs = { catalogue: 'NoeudCatalogue', categorie: 'Categorie', typeArticle: 'TypeArticle', objet: 'Objet', marque: 'Marque', modele: 'Modele', qualite: 'Qualite' };
  const aResoudre = {};
  hist.forEach((h) => Object.entries(h.changes || {}).forEach(([k, v]) => {
    if (!refs[k]) return;
    [v?.old, v?.new].filter((x) => x && mongoose.isValidObjectId(x)).forEach((x) => { (aResoudre[k] = aResoudre[k] || new Set()).add(String(x)); });
  }));
  const noms = new Map();
  for (const [k, set] of Object.entries(aResoudre)) {
    const list = await mongoose.model(refs[k]).find({ _id: { $in: [...set].map(OID) } }).select('nom chemin').lean();
    list.forEach((x) => noms.set(String(x._id), x.chemin ? `${x.chemin} › ${x.nom}` : x.nom));
  }
  const val = (k, v) => (v === null || v === undefined || v === '' ? '—' : refs[k] ? (noms.get(String(v)) || '—') : String(v));
  const lignes = [];
  for (const h of hist) {
    const base = { date: h.createdAt, par: nomUser(h.user), boutiqueId: h.boutique || null, commentaire: h.comment || '' };
    if (h.action === 'CREATE') { lignes.push({ _id: `${h._id}`, ...base, champ: 'Création de la fiche', ancien: '', nouveau: '' }); continue; }
    const entries = Object.entries(h.changes || {}).filter(([k]) => CHAMPS_MODIF[k] && (voitCouts || k !== 'cmp'));
    entries.forEach(([k, v], i) => lignes.push({ _id: `${h._id}-${i}`, ...base, champ: CHAMPS_MODIF[k], ancien: val(k, v?.old), nouveau: val(k, v?.new) }));
  }
  return lignes;
};

const ongletJournal = async (mvs) => {
  // N° du document d'origine (vente, achat, réception, réparation)
  const DocumentVente = require('../models/DocumentVente');
  const ids = (t) => mvs.filter((m) => m.sourceType === t).map((m) => m.sourceId);
  const [ventes, deps, recs] = await Promise.all([
    docsParId(DocumentVente, ids('DocumentVente'), 'numero type'),
    docsParId(require('../models/Depense'), ids('Depense'), 'numero'),
    docsParId(require('../models/ReceptionFournisseur'), ids('ReceptionFournisseur'), 'numero'),
  ]);
  return mvs.map((m) => {
    const src = ventes.get(String(m.sourceId)) || deps.get(String(m.sourceId)) || recs.get(String(m.sourceId));
    const tr = String(m.motif || '').match(/TR-\d{4}-\d+/);
    return {
      _id: m._id, date: m.createdAt, mouvement: m.type,
      avant: m.quantiteAvant, entree: m.quantite > 0 ? m.quantite : 0, sortie: m.quantite < 0 ? -m.quantite : 0, apres: m.quantiteApres,
      document: src?.numero || m.reparationId?.numero || (tr ? tr[0] : ''),
      documentId: src?._id || m.reparationId?._id || null,
      sourceType: m.reparationId ? 'Reparation' : (src ? m.sourceType : null),
      motif: m.motif || '', boutiqueId: m.boutique, par: nomUser(m.createdBy),
    };
  });
};

const ONGLETS = ['ventes', 'achats', 'transferts', 'modifications', 'journal'];

/** Somme des colonnes numériques utiles de l'onglet (sur toutes les lignes filtrées). */
const totaux = (onglet, lignes) => {
  const s = (k) => money.sum(lignes.map((l) => Number(l[k]) || 0));
  if (onglet === 'ventes') return { quantite: s('quantite'), total: s('total') };
  if (onglet === 'achats') return { quantite: s('quantite'), ...(lignes.some((l) => 'valeur' in l) ? { valeur: s('valeur'), frais: s('frais') } : {}) };
  if (onglet === 'transferts') return { envoye: money.sum(lignes.filter((l) => l.sens === 'envoye').map((l) => l.envoye)), recu: money.sum(lignes.filter((l) => l.sens === 'recu').map((l) => l.recu)) };
  if (onglet === 'journal') return { entree: s('entree'), sortie: s('sortie') };
  return {};
};

const historique = async (stockId, onglet, query = {}, { voitCouts = false } = {}) => {
  if (!ONGLETS.includes(onglet)) throw new AppError('Onglet inconnu');
  const art = await chargerArticle(stockId);
  return enLecture(async (allowed) => {
    const bouts = await nomsBoutiques(allowed);
    const nomB = new Map(bouts.map((b) => [String(b._id), b.nom]));
    const fiches = await fichesVisees(art, query.boutique, allowed);
    const ids = fiches.map((f) => f._id);
    const dates = periode(query);
    let lignes = [];
    if (ids.length) {
      if (onglet === 'modifications') lignes = await ongletModifications(ids, dates, voitCouts);
      else {
        const types = { ventes: TYPES_VENTES, achats: TYPES_ACHATS, transferts: TYPES_TRANSFERTS }[onglet];
        const filtreTypes = String(query.mouvement || '').split(',').filter(Boolean);
        const q = { stock: { $in: ids }, ...(dates ? { createdAt: dates } : {}) };
        if (types) q.type = { $in: types };
        if (onglet === 'journal' && filtreTypes.length) q.type = { $in: filtreTypes };
        const mvs = await MouvementStock.find(q).sort({ createdAt: -1, _id: -1 }).limit(MAX_LIGNES)
          .populate('createdBy', 'username firstName lastName').populate('reparationId', 'numero').lean();
        if (onglet === 'ventes') lignes = await ongletVentes(mvs);
        if (onglet === 'achats') lignes = await ongletAchats(mvs, voitCouts);
        if (onglet === 'transferts') lignes = ongletTransferts(mvs, ids, nomB);
        if (onglet === 'journal') lignes = await ongletJournal(mvs);
      }
    }
    lignes.forEach((l) => { l.boutique = nomB.get(String(l.boutiqueId)) || ''; });
    // Recherche : client, fournisseur, n° de document, personne, motif
    const s = String(query.q || '').trim().toLowerCase();
    if (s) lignes = lignes.filter((l) => [l.client, l.clientReference, l.fournisseur, l.numero, l.numeroFournisseur, l.document, l.par, l.vendeur, l.caissier, l.expediteur, l.motif, l.champ, l.depart, l.destination]
      .filter(Boolean).join(' ').toLowerCase().includes(s));
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
    const pages = Math.max(1, Math.ceil(lignes.length / limit));
    const page = Math.min(Math.max(Number(query.page) || 1, 1), pages);
    return {
      onglet, total: lignes.length, page, pages, limit, tronque: lignes.length >= MAX_LIGNES,
      totaux: totaux(onglet, lignes), lignes: lignes.slice((page - 1) * limit, page * limit),
      boutiques: fiches.map((f) => ({ _id: f.boutique, nom: nomB.get(String(f.boutique)) || '' })),
    };
  });
};

module.exports = { fiche, historique, ONGLETS };
