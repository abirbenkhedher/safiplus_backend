const mongoose = require('mongoose');
const Stock = require('../models/Stock');
const Boutique = require('../models/Boutique');
const MouvementStock = require('../models/MouvementStock');
const LotStock = require('../models/LotStock');
const { getTenant, runWithTenant } = require('../config/tenantContext');
const { AppError } = require('../utils/appError');
const { logAction } = require('./historyService');

// ============================================================
// ✅ BOUTIQUES OÙ UN ARTICLE EST VENDU (même référence = même article)
// Coché   + fiche absente   → fiche créée dans la boutique (stock 0, même référence / code)
// Coché   + fiche inactive  → réactivée (de nouveau vendable)
// Décoché + fiche présente  → désactivée : plus proposée à la vente ; stock et historique gardés
// Seulement les boutiques auxquelles l'utilisateur a accès.
// ============================================================
const CHAMPS_COPIES = ['categorie', 'objet', 'typeArticle', 'marque', 'modele', 'qualite', 'designation', 'reference', 'code',
  'unite', 'prixVente', 'prixGros', 'prixIndicatif', 'tauxTVA', 'tvaSource', 'usage', 'seuilAlerte', 'catalogue', 'commissionActive', 'observation',
  'cmp', 'dernierCoutAchat', 'coutManuel']; // ✅ même coût que la fiche d'origine
// ✅ Modification : TOUT est recopié sur les fiches de même référence des boutiques cochées, SAUF la quantité
//    (chaque boutique garde son stock, ses lots et son historique)
const CHAMPS_RECOPIES = CHAMPS_COPIES.filter((k) => k !== 'reference');

const autorisees = () => (getTenant()?.allowed || []).map(String);
const contexteLarge = () => {
  const ctx = getTenant();
  return { ...ctx, boutiques: autorisees().map((b) => new mongoose.Types.ObjectId(b)) };
};

const nomsBoutiques = async (ids) => {
  const org = getTenant()?.organisation;
  const list = await Boutique.find({ _id: { $in: ids }, ...(org ? { organisation: org } : {}) }).select('nom').lean();
  return new Map(list.map((b) => [String(b._id), b.nom]));
};

const chargerArticle = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Article invalide');
  const st = await Stock.findById(id).lean();
  if (!st) throw new AppError('Article introuvable', 404);
  if (st.usage === 'occasion') throw new AppError("Appareil d'occasion : une seule boutique", 409);
  return st;
};

/** État de l'article dans chaque boutique accessible. */
const etat = async (stockId) => {
  const st = await chargerArticle(stockId);
  const ids = autorisees();
  const noms = await nomsBoutiques(ids);
  const fiches = st.reference
    ? await runWithTenant(contexteLarge(), () => Stock.find({ reference: st.reference, boutique: { $in: ids } }).select('boutique quantite isActive').lean())
    : [st];
  return {
    reference: st.reference || '',
    boutiques: ids.map((b) => {
      const f = fiches.find((x) => String(x.boutique) === b);
      return {
        boutique: b, nom: noms.get(b) || '?', courante: String(st.boutique) === b,
        present: !!f, vendu: !!f && f.isActive !== false, quantite: f ? f.quantite : 0, stock: f?._id || null,
      };
    }).sort((a, b) => (b.courante - a.courante) || a.nom.localeCompare(b.nom, 'fr')),
  };
};

/** Applique le choix : boutiques = ids des boutiques où l'article est vendu.
 *  quantites (facultatif) = { boutiqueId: quantité de départ } pour les fiches créées (sinon 0). */
const appliquer = async (stockId, boutiquesVoulues, userId, quantites = {}, { recopier = false } = {}) => {
  const st = await chargerArticle(stockId);
  if (!st.reference) throw new AppError("L'article n'a pas de référence : enregistrez-le d'abord (la référence relie les boutiques)");
  const ids = autorisees();
  const voulues = new Set((Array.isArray(boutiquesVoulues) ? boutiquesVoulues : []).map(String).filter((b) => ids.includes(b)));
  const noms = await nomsBoutiques(ids);
  const res = { crees: [], reactives: [], desactives: [], recopies: [], erreurs: [] };
  await runWithTenant(contexteLarge(), async () => {
    const fiches = await Stock.find({ reference: st.reference, boutique: { $in: ids } });
    for (const b of ids) {
      const f = fiches.find((x) => String(x.boutique) === b);
      const nom = noms.get(b) || '?';
      try {
        if (voulues.has(b)) {
          if (!f) {
            const copie = Object.fromEntries(CHAMPS_COPIES.filter((k) => st[k] !== undefined).map((k) => [k, st[k]]));
            const q = Math.max(0, Math.floor(Number(quantites?.[b]) || 0));
            const neuf = await Stock.create({ ...copie, organisation: st.organisation, boutique: b, quantite: q, cmpQuantiteBase: q, isActive: true, createdBy: userId });
            if (neuf.cmp !== null && neuf.cmp !== undefined && q > 0) {
              await LotStock.create({ stock: neuf._id, boutique: b, quantiteInitiale: q, quantiteRestante: q, coutUnitaire: neuf.cmp, source: 'CREATION' });
            }
            await MouvementStock.create({
              stock: neuf._id, boutique: b, type: 'CREATION', quantite: q, quantiteAvant: 0, quantiteApres: q,
              motif: 'Création de la ligne de stock (copie depuis une autre boutique)', createdBy: userId,
            });
            res.crees.push(q ? `${nom} (stock ${q})` : nom);
          } else {
            const reactive = f.isActive === false;
            if (reactive) f.isActive = true;
            // ✅ recopie de la fiche modifiée (sauf quantité) — pas sur la fiche d'origine elle-même
            const changes = {};
            if (recopier && String(f._id) !== String(st._id)) {
              for (const k of CHAMPS_RECOPIES) {
                if (String(f[k] ?? '') === String(st[k] ?? '')) continue;
                changes[k] = { old: f[k] ?? null, new: st[k] ?? null };
                f[k] = st[k] ?? null;
              }
            }
            if (reactive || Object.keys(changes).length) {
              await f.save();
              if (reactive) res.reactives.push(nom);
              if (Object.keys(changes).length) {
                res.recopies.push(nom);
                await logAction({ entityType: 'Stock', entityId: f._id, action: 'UPDATE', userId, changes, comment: 'Recopié depuis une autre boutique (même référence)' }).catch(() => {});
              }
            }
          }
        } else if (f && f.isActive !== false) {
          f.isActive = false; await f.save(); res.desactives.push(nom);
        }
      } catch (e) {
        res.erreurs.push(`${nom} : ${e.code === 11000 ? 'un article identique (ou le même code-barres) existe déjà dans cette boutique' : e.message}`);
      }
    }
  });
  const parts = [];
  if (res.crees.length) parts.push(`ajouté à ${res.crees.join(', ')}`);
  if (res.recopies.length) parts.push(`modifications recopiées à ${res.recopies.join(', ')} (quantités inchangées)`);
  if (res.reactives.length) parts.push(`de nouveau vendu à ${res.reactives.join(', ')}`);
  if (res.desactives.length) parts.push(`plus vendu à ${res.desactives.join(', ')} (stock et historique gardés)`);
  if (res.erreurs.length) parts.push(`impossible : ${res.erreurs.join(' ; ')}`);
  return { ...res, message: parts.length ? `Boutiques : ${parts.join(' · ')}` : 'Boutiques : rien à changer' };
};

module.exports = { etat, appliquer };
