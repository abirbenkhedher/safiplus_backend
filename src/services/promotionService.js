const mongoose = require('mongoose');
const Promotion = require('../models/Promotion');
const Stock = require('../models/Stock');
const Boutique = require('../models/Boutique');
const { getTenant, runWithTenant } = require('../config/tenantContext');
const { AppError, jourKey } = require('../utils/appError');
const { round3 } = require('../utils/money');

// ============================================================
// ✅ PRIX PROMOTIONNEL PROGRAMMÉ (voir models/Promotion.js)
// Le prix normal n'est jamais touché : on cherche, à la date de la vente, s'il existe
// une promotion en cours sur l'article. Après la date de fin, plus rien n'est trouvé :
// le prix normal revient automatiquement, sans tâche planifiée.
// ============================================================
const JOUR = /^\d{4}-\d{2}-\d{2}$/;
const sameId = (a, b) => a && b && String(a) === String(b);

/** Prix promo (même base que le prix de vente de l'article). */
const prixPromo = (promo, st) => {
  const normal = Stock.prixVenteDe(st);
  if (promo.typePromo === 'remise') return round3(normal * (1 - (Number(promo.valeurPromo) || 0) / 100));
  return round3(Number(promo.valeurPromo) || 0);
};

/** État d'une promotion à un jour donné (« AAAA-MM-JJ », aujourd'hui par défaut). */
const etatDe = (p, jour = jourKey()) => {
  if (p.arreteeLe) return 'arretee';
  if (p.dateFin < jour) return 'terminee';
  if (p.dateDebut > jour) return 'a_venir';
  return 'en_cours';
};

/** Filtre Mongo : promotions en cours le jour donné. */
const filtreEnCours = (jour) => ({ arreteeLe: null, dateDebut: { $lte: jour }, dateFin: { $gte: jour } });

/** Promotions en cours (à la date) des articles donnés → Map stockId → promotion. */
const enCours = async (stockIds, date = new Date()) => {
  const ids = [...new Set((stockIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const list = await Promotion.find({ stock: { $in: ids }, ...filtreEnCours(jourKey(date)) }).lean();
  return new Map(list.map((p) => [String(p.stock), p]));
};

/** Ce que voit l'écran de vente : prix promo et prix normal (même base que le prix de vente). */
const infoPromo = (p, st) => ({
  _id: p._id, prix: prixPromo(p, st), prixNormal: Stock.prixVenteDe(st), libelle: p.libelle || '',
  typePromo: p.typePromo, valeurPromo: p.valeurPromo, dateDebut: p.dateDebut, dateFin: p.dateFin,
});

/**
 * Ajoute `promo` (ou null) aux articles listés pour la vente.
 * stockDe(item) → la fiche de stock (avec prixVente / prixIndicatif) ; par défaut l'item lui-même.
 */
const enrichir = async (items, { idDe = (x) => x._id, stockDe = (x) => x } = {}) => {
  if (!Array.isArray(items) || !items.length) return items;
  const map = await enCours(items.map(idDe));
  return items.map((x) => {
    const p = map.get(String(idDe(x)));
    return { ...x, promo: p ? infoPromo(p, stockDe(x)) : null };
  });
};

/**
 * Promotion d'une ligne de vente.
 *  - la ligne porte déjà une promotion (document modifié plus tard, transformation) : elle est
 *    gardée si elle concerne bien cet article → le prix de la date de la vente reste ;
 *  - sinon : promotion en cours à la date du document.
 */
const promoDeLigne = async (st, ligne, date) => {
  if (ligne?.promotion && mongoose.isValidObjectId(ligne.promotion)) {
    const p = await Promotion.findById(ligne.promotion).lean();
    if (p && sameId(p.stock, st._id)) return p;
  }
  return (await enCours([st._id], date)).get(String(st._id)) || null;
};

// ------------------------------------------------------------
// Création / liste / arrêt
// ------------------------------------------------------------
const autorisees = () => (getTenant()?.allowed || []).map(String);
const contexteLarge = () => ({ ...getTenant(), boutiques: autorisees().map((b) => new mongoose.Types.ObjectId(b)) });

/** Coût HT de référence de l'article (CMUP, sinon dernier achat). */
const coutHT = (st) => {
  const c = st.cmp ?? st.dernierCoutAchat ?? st.coutManuel;
  return c === null || c === undefined ? null : Number(c);
};

/**
 * body = { libelle, dateDebut, dateFin, articles: [{ stock, typePromo, valeurPromo }],
 *          boutiques: [ids] (vide = boutique courante), confirmerSousCout }
 * Dans chaque boutique cochée, l'article de même référence reçoit la promotion.
 */
const creer = async (body, user) => {
  const { getParametres } = require('./atelierService');
  const dateDebut = String(body?.dateDebut || '');
  const dateFin = String(body?.dateFin || '');
  if (!JOUR.test(dateDebut) || !JOUR.test(dateFin)) throw new AppError('Dates de début et de fin obligatoires');
  if (dateFin < dateDebut) throw new AppError('La date de fin doit être après la date de début');
  if (dateFin < jourKey()) throw new AppError('La date de fin est déjà passée');
  const lignes = Array.isArray(body?.articles) ? body.articles : [];
  if (!lignes.length) throw new AppError('Choisissez au moins un article');

  const courante = String(getTenant()?.boutique || '');
  const ok = autorisees();
  let boutiques = [...new Set((Array.isArray(body?.boutiques) ? body.boutiques : []).map(String))].filter((b) => ok.includes(b));
  if (!boutiques.length) boutiques = [courante];
  const noms = new Map((await Boutique.find({ _id: { $in: boutiques } }).select('nom').lean()).map((b) => [String(b._id), b.nom]));

  // 1. Tout vérifier avant d'écrire (rien n'est créé s'il y a une erreur)
  const aCreer = [];
  const absents = [];
  const sousCout = [];
  await runWithTenant(contexteLarge(), async () => {
    for (const l of lignes) {
      if (!mongoose.isValidObjectId(l.stock)) throw new AppError('Article invalide');
      const typePromo = l.typePromo === 'remise' ? 'remise' : 'prix';
      const valeurPromo = Number(l.valeurPromo);
      if (!(valeurPromo >= 0)) throw new AppError('Prix promotionnel invalide');
      if (typePromo === 'remise' && !(valeurPromo > 0 && valeurPromo < 100)) throw new AppError('Remise invalide (entre 1 et 99 %)');
      const origine = await Stock.findById(l.stock).populate('typeArticle marque modele qualite', 'nom').lean();
      if (!origine) throw new AppError('Article introuvable', 404);
      if (origine.usage === 'occasion') throw new AppError("Un appareil d'occasion ne se met pas en promotion");
      const nom = Stock.nomDe(origine);
      const fiches = origine.reference
        ? await Stock.find({ reference: origine.reference, boutique: { $in: boutiques }, isActive: { $ne: false } }).lean()
        : [origine].filter((f) => boutiques.includes(String(f.boutique)));
      for (const b of boutiques) {
        const st = fiches.find((f) => String(f.boutique) === b);
        if (!st) { absents.push(`${nom} (${noms.get(b) || '?'})`); continue; }
        const normal = Stock.prixVenteDe(st);
        const prix = prixPromo({ typePromo, valeurPromo }, st);
        if (typePromo === 'prix' && !(prix < normal)) {
          throw new AppError(`« ${nom} » (${noms.get(b) || '?'}) : le prix promo doit être plus bas que le prix normal (${normal})`);
        }
        const autre = await Promotion.findOne({ stock: st._id, arreteeLe: null, dateDebut: { $lte: dateFin }, dateFin: { $gte: dateDebut } }).lean();
        if (autre) {
          throw new AppError(`« ${nom} » (${noms.get(b) || '?'}) a déjà une promotion du ${autre.dateDebut} au ${autre.dateFin} : arrêtez-la ou changez les dates`, 409, 'PROMO_CHEVAUCHEMENT');
        }
        const params = await getParametres(st.boutique);
        const tva = st.tauxTVA ?? Number(params.tauxTVA) ?? 0;
        const ht = params.prixTTC !== false ? prix / (1 + (Number(tva) || 0) / 100) : prix;
        const cout = coutHT(st);
        if (cout !== null && ht < cout - 0.0005) sousCout.push(`${nom} (${noms.get(b) || '?'})`);
        aCreer.push({
          organisation: st.organisation, boutique: st.boutique, stock: st._id, reference: st.reference || '', designation: nom,
          libelle: String(body.libelle || '').trim(), typePromo, valeurPromo, dateDebut, dateFin, createdBy: user._id,
        });
      }
    }
  });
  if (!aCreer.length) throw new AppError(`Aucun article trouvé dans les boutiques choisies${absents.length ? ` : ${absents.join(', ')}` : ''}`);
  // Le coût n'est jamais montré ici : seulement le nom des articles concernés
  if (sousCout.length && body.confirmerSousCout !== true) {
    throw Object.assign(new AppError(`Prix promo en dessous du coût d'achat : ${sousCout.join(', ')}. Confirmez pour vendre à perte.`, 409, 'PROMO_SOUS_COUT'), { details: { articles: sousCout } });
  }

  // 2. Écrire
  const groupe = new mongoose.Types.ObjectId();
  const crees = await runWithTenant(contexteLarge(), () => Promotion.insertMany(aCreer.map((p) => ({ ...p, groupe }))));
  return { crees: crees.length, absents, groupe };
};

/** Liste de la boutique courante : etat = en_cours | a_venir | terminee | toutes ; avec les ventes faites en promo. */
const lister = async (query = {}) => {
  const DocumentVente = require('../models/DocumentVente');
  const jour = jourKey();
  const q = {};
  if (query.etat === 'en_cours') Object.assign(q, filtreEnCours(jour));
  else if (query.etat === 'a_venir') Object.assign(q, { arreteeLe: null, dateDebut: { $gt: jour } });
  else if (query.etat === 'terminee') q.$or = [{ arreteeLe: { $ne: null } }, { dateFin: { $lt: jour } }];
  if (query.stock && mongoose.isValidObjectId(query.stock)) q.stock = query.stock;
  const list = await Promotion.find(q).sort({ dateDebut: -1, createdAt: -1 }).limit(500).lean();
  const stocks = new Map((await Stock.find({ _id: { $in: list.map((p) => p.stock) } })
    .populate('typeArticle marque modele qualite', 'nom').lean()).map((s) => [String(s._id), s]));
  // Ventes faites au prix promo (tickets et factures validés ; une facture issue d'un BL n'est comptée qu'une fois)
  const ventes = list.length ? await DocumentVente.aggregate([
    { $match: { type: { $in: ['FACTURE', 'TICKET'] }, statut: 'valide', isDeleted: false, 'lignes.promotion': { $in: list.map((p) => p._id) } } },
    { $unwind: '$lignes' },
    { $match: { 'lignes.promotion': { $in: list.map((p) => p._id) } } },
    { $group: { _id: '$lignes.promotion', quantite: { $sum: '$lignes.quantite' }, montantTTC: { $sum: '$lignes.montantTTC' } } },
  ]) : [];
  const parPromo = new Map(ventes.map((v) => [String(v._id), v]));
  let data = list.map((p) => {
    const st = stocks.get(String(p.stock));
    const v = parPromo.get(String(p._id));
    return {
      ...p, etat: etatDe(p, jour), designation: st ? Stock.nomDe(st) : p.designation, code: st?.code || '',
      prixNormal: st ? Stock.prixVenteDe(st) : null, prixPromo: st ? prixPromo(p, st) : null,
      vendu: { quantite: v?.quantite || 0, montantTTC: round3(v?.montantTTC || 0) },
    };
  });
  const s = String(query.search || '').trim().toLowerCase();
  if (s) data = data.filter((p) => [p.designation, p.reference, p.code, p.libelle].some((x) => String(x || '').toLowerCase().includes(s)));
  return data;
};

/** Arrêter tout de suite. Pas encore commencée et jamais utilisée : supprimée. */
const arreter = async (id, user) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Promotion invalide');
  const p = await Promotion.findById(id);
  if (!p) throw new AppError('Promotion introuvable', 404);
  if (p.arreteeLe || p.dateFin < jourKey()) throw new AppError('Cette promotion est déjà terminée');
  const DocumentVente = require('../models/DocumentVente');
  const utilisee = await DocumentVente.exists({ 'lignes.promotion': p._id, isDeleted: false });
  if (p.dateDebut > jourKey() && !utilisee) {
    await Promotion.deleteOne({ _id: p._id });
    return { supprimee: true };
  }
  p.arreteeLe = new Date();
  p.arreteePar = user._id;
  await p.save();
  return { supprimee: false, promotion: p };
};

module.exports = { prixPromo, etatDe, enCours, infoPromo, enrichir, promoDeLigne, creer, lister, arreter };
