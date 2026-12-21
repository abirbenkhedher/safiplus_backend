const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ PARAMÈTRES DE FONCTIONNEMENT D'UNE BOUTIQUE (atelier)
// Un document par boutique. Les choix d'une boutique n'impactent
// jamais les autres.
// ============================================================
const MODES_STOCK = ['desactive', 'simplifie', 'detaille'];
const VALORISATIONS = ['CMP', 'FIFO', 'MANUEL'];

const parametresSchema = new mongoose.Schema({
  modeStock: { type: String, enum: MODES_STOCK, default: 'simplifie' },
  // ✅ Consommation du stock : uniquement dans le dossier de réparation
  methodeValorisation: { type: String, enum: VALORISATIONS, default: 'CMP' },

  // Bases de calcul (documentées, cf. §8.1 / §12)
  prixTTC: { type: Boolean, default: true },      // les prix saisis sont TTC
  tauxTVA: { type: Number, default: 19, min: 0, max: 100 },
  // ✅ Taux proposés sur les produits (flèches 7 % ↔ 19 %), saisie libre possible
  tauxTVAAutorises: { type: [Number], default: [7, 19] },
  remisesDeduites: { type: Boolean, default: true }, // les remises réduisent la base

  // Garantie / SAV : éviter les doubles commissions
  commissionSurSAV: { type: Boolean, default: false },

  // Paie
  periodicitePaie: { type: String, enum: ['mensuelle', 'hebdomadaire'], default: 'mensuelle' },

  // ✅ Gestion commerciale : en-tête des documents de vente (par boutique)
  commerce: {
    raisonSociale: { type: String, trim: true, default: '' },
    matriculeFiscal: { type: String, trim: true, default: '' },
    registreCommerce: { type: String, trim: true, default: '' },
    adresse: { type: String, trim: true, default: '' },
    telephone: { type: String, trim: true, default: '' },
    telephone2: { type: String, trim: true, default: '' }, // 2e numéro imprimé à côté du premier
    email: { type: String, trim: true, default: '' },
    rib: { type: String, trim: true, default: '' },
    piedPage: { type: String, trim: true, default: '' },
    timbreFiscal: { type: Number, default: 1, min: 0 },
    validiteDevisJours: { type: Number, default: 15, min: 0 },
    delaiPaiementJours: { type: Number, default: 0, min: 0 },
    // Espèces refusées tant qu'aucune caisse n'est ouverte
    caisseObligatoire: { type: Boolean, default: false },
    // ✅ Cahier V1.9 §18 : traites / chèques reçus mais pas encore encaissés comptés comme
    //    encore dus dans la limite de crédit des employés (false = déduits dès leur réception)
    titresDansPlafond: { type: Boolean, default: false },
    // ✅ Les fournisseurs sont payés avec un autre argent que le tiroir : factures d'achat,
    //    règlements et avances fournisseur ne sortent jamais de la caisse
    fournisseursHorsCaisse: { type: Boolean, default: false },
    // ✅ Prix saisis TTC en caisse, devis et factures (indépendant de prixTTC = réparations)
    prixTTC: { type: Boolean, default: true },
    // ✅ Mode complet : bons de commande et bons de livraison visibles (sinon masqués)
    modeComplet: { type: Boolean, default: false },
    // ✅ §2.5 Transformation des tickets en factures — règles à faire valider par le comptable
    //    passagerAutorise : regroupement sous « Client passager » permis (jamais à la place d'un
    //    client identifié par son matricule fiscal) ; delaiMaxJours : âge maximum d'un ticket
    //    transformable (0 = sans limite).
    // ✅ §2.8 Entreprise assujettie à la TVA : une facture / un BL ne se valide pas avec un article
    //    dont la TVA est « non renseignée » (catégorie sans taux) ; au comptoir : avertissement seulement
    assujettiTVA: { type: Boolean, default: true },
    facturationTickets: {
      passagerAutorise: { type: Boolean, default: true },
      delaiMaxJours: { type: Number, default: 0, min: 0 },
    },
  },

  // ✅ Rappel des réparations en retard (popup sonore + notifications push)
  //    tous = tous les commerciaux et réparateurs ; sinon uniquement les employés choisis
  rappelRetard: {
    actif: { type: Boolean, default: true },
    intervalleMinutes: { type: Number, default: 5, min: 5, max: 1440 },
    tous: { type: Boolean, default: true },
    utilisateurs: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  },

  // ✅ Logo de la boutique (image data URL, ≤ 150 Ko) imprimé sur les tickets de réparation.
  //    Non chargé par défaut (select: false) : les calculs courants n'en ont pas besoin.
  logo: { type: String, default: '', select: false },

  // ✅ Grille de la vente comptoir choisie par la boutique (ordre = affichage). Vide = automatique (plus vendus)
  grilleComptoir: [{ type: mongoose.Schema.Types.ObjectId, ref: "Stock" }],
  // ✅ Grille fixée par la boutique, même vide (tout retiré = aucun produit, pas les plus vendus).
  //    false = automatique. Anciennes boutiques : grille non vide = personnalisée.
  grilleComptoirPerso: { type: Boolean, default: false },

  // ✅ Raccourcis clavier de la boutique : { document: { valider: "F2", ... }, comptoir: { ... } }
  //    Seules les touches modifiées sont enregistrées (le reste = valeurs par défaut, utils/raccourcis.js)
  raccourcis: { type: mongoose.Schema.Types.Mixed, default: undefined },

  // Historique des changements de mode de stock (§5 : validation explicite)
  historiqueModeStock: [{
    ancien: String,
    nouveau: String,
    date: { type: Date, default: Date.now },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    motif: { type: String, default: '' },
  }],

  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

parametresSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
// Nom explicite : sans lui, l'index entre en conflit avec l'index simple « boutique_1 » du
// tenantPlugin (même nom généré) et n'est jamais créé.
parametresSchema.index({ boutique: 1 }, { unique: true, name: 'parametres_boutique_unique' });

const ParametresAtelier = mongoose.model('ParametresAtelier', parametresSchema);
ParametresAtelier.MODES_STOCK = MODES_STOCK;
ParametresAtelier.VALORISATIONS = VALORISATIONS;

module.exports = ParametresAtelier;
