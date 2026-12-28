const mongoose = require('mongoose');
const bcrypt = require('bcrypt');

// ============================================================
// ✅ Modules disponibles (avec :read pour lecture seule)
// ============================================================
const AVAILABLE_MODULES = [
  'dashboard',
  'mon_dashboard',          // tableau de bord personnel
  'clients',
  'reparations',
  'ventes_occasion',        // vente occasion (réservations, tranches) — « réparations » y donne aussi accès
  'paiements',
  'familles',
  'familles:read',
  'categories',
  'categories:read',
  'objets',
  'objets:read',
  'statuses',
  'statuses:read',
  'marques',
  'marques:read',
  'modeles',
  'modeles:read',
  'pannes',           // ✅ AJOUT
  'pannes:read',      // ✅ AJOUT
  'zones',
  'stock',
  'stock:read',
  'stock_modifier_tout',    // modifier tous les champs d'un produit (classement, TVA figée, quantité, CMP)
  'depenses',
  'statistiques',
  'users',
  'history',
  // ✅ Module atelier (cahier des charges V1.1)
  'parametres_atelier',     // paramètres de la boutique (mode stock, valorisation...)
  'fournisseurs',
  'achats',                 // factures d'achat (saisie + validation)
  'remuneration',           // journal des rémunérations (lecture)
  'remuneration_autrui',    // consulter les rémunérations des autres réparateurs
  'remuneration_regles',    // modifier taux, règles et contrats
  'commissions_valider',
  'paiements_reparateurs',  // avances / paiements
  'operations_annuler',     // annuler une opération validée (contre-écriture)
  'clotures',               // clôtures journalières / mensuelles
  'clotures_rouvrir',
  'rapports',
  // ✅ Gestion commerciale
  'ventes',                  // devis, BL, factures, avoirs (saisie + validation)
  'ventes:read',
  'reglements',              // encaissements clients, relevés, créances
  'comptoir',                // vente comptoir (ticket + encaissement immédiat)
  'caisse',                  // ouverture / mouvements / fermeture de la caisse
  'rapport_commercial',      // statistiques commerciales (CA, marge, charges, résultat, encaissements, créances, alertes) — SANS TVA (§2.7)
  'etat_tva',                // ✅ §2.7 état TVA séparé (collectée, déductible, nette, par taux) + export
  'voir_marges',             // voir coûts d'achat, marges et valeur du stock dans les analyses
  'voir_stock_boutiques',    // consulter le stock (quantités, prix de vente) des autres boutiques
  'copies_internes',         // ✅ consulter les copies internes de factures (vues comme « Factures » par l'employé, écran seulement)
];

// ============================================================
// ✅ Permissions par défaut
// ============================================================
const DEFAULT_PERMISSIONS = {
  SUPER_ADMIN: [],
  ADMIN: [
    'dashboard', 'clients', 'reparations', 'paiements',
    'familles', 'categories', 'objets', 'statuses',
    'marques', 'modeles', 'pannes',              // ✅ AJOUT
    'zones', 'stock', 'depenses', 'statistiques',
    'users', 'history',
  ],
  COMMERCIAL: [
    'mon_dashboard',
    'dashboard',
    'clients',
    'reparations',
    'paiements',
    'categories:read',
    'objets:read',
    'statuses:read',
    'familles:read',
    'marques:read',        // ✅ AJOUT
    'modeles:read',        // ✅ AJOUT
    'pannes',              // ✅ AJOUT : accès complet
    'pannes:read',         // ✅ AJOUT : lecture
  ],
  REPARATEUR: [
    'mon_dashboard',
    'dashboard',
    'reparations',
    'stock',
    'categories:read',
    'objets:read',
    'statuses:read',
    'marques:read',        // ✅ AJOUT
    'modeles:read',        // ✅ AJOUT
    'pannes',              // ✅ AJOUT : accès complet
    'pannes:read',         // ✅ AJOUT : lecture
  ],
};

const userSchema = new mongoose.Schema({
  username: {
    type: String,
    required: [true, 'Le nom d\'utilisateur est obligatoire'],
    unique: true,
    trim: true,
    minlength: [3, 'Minimum 3 caractères'],
    maxlength: [30, 'Maximum 30 caractères'],
  },
  email: {
    type: String,
    required: false,
    unique: true,
    sparse: true,
    trim: true,
    lowercase: true,
    default: undefined,
    validate: {
      validator: function (v) {
        if (!v || v.trim() === '') return true;
        return /^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/.test(v);
      },
      message: 'Email invalide',
    },
  },
  phone: {
    type: String,
    trim: true,
    default: '',
  },
  password: {
    type: String,
    required: [true, 'Le mot de passe est obligatoire'],
    minlength: [6, 'Minimum 6 caractères'],
    select: false,
  },
  firstName: {
    type: String,
    required: [true, 'Le prénom est obligatoire'],
    trim: true,
  },
  lastName: {
    type: String,
    required: [true, 'Le nom est obligatoire'],
    trim: true,
  },
  role: {
    type: String,
    enum: ['SUPER_ADMIN', 'ADMIN', 'COMMERCIAL', 'REPARATEUR'],
    default: 'COMMERCIAL',
  },
  // ============================================================
  // ✅ MULTI-TENANT
  // ============================================================
  organisation: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Organisation',
    default: null,
    index: true,
  },
  // Propriétaire : accès à TOUTES les boutiques de son organisation
  isOwner: {
    type: Boolean,
    default: false,
  },
  // Boutiques affectées (ignoré si isOwner)
  boutiques: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Boutique',
  }],
  permissions: {
    type: [String],
    enum: AVAILABLE_MODULES,
    default: function () {
      return DEFAULT_PERMISSIONS[this.role] || [];
    },
  },
  isActive: {
    type: Boolean,
    default: true,
  },
  // ✅ Limite de crédit client par année civile (DT) ; null = pas de limite.
  //    Les administrateurs ne sont jamais limités. Voir services/creditEmployeService.js
  plafondCredit: { type: Number, default: null, min: 0 },
  lastLogin: {
    type: Date,
  },
  lastActivity: {
    type: Date,
  },
  // ✅ Tableaux : colonnes masquées par l'utilisateur (clé = identifiant du tableau → noms des colonnes)
  colonnesMasquees: { type: Map, of: [String], select: false, default: undefined },
  // ✅ Nouveautés déjà lues (message de l'assistant à la connexion de l'admin)
  nouveautesVues: { type: [String], select: false, default: undefined },
  // ✅ Langue de l'interface choisie par l'utilisateur (retrouvée sur tous ses appareils) ; vide = français
  langue: { type: String, enum: ['fr', 'ar', 'en'], default: undefined },
  // Ancien jeton unique (avant les sessions par appareil) : migré au premier renouvellement
  refreshToken: {
    type: String,
    select: false,
  },
  // ✅ Une session par appareil connecté (empreinte SHA-256 du jeton, jamais le jeton lui-même)
  sessions: {
    type: [{
      _id: false,
      hash: { type: String, required: true },
      createdAt: { type: Date, default: Date.now },
      lastUsed: { type: Date, default: Date.now },
      appareil: { type: String, default: '' },
      ip: { type: String, default: '' },
    }],
    select: false,
    default: undefined,
  },
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

userSchema.virtual('fullName').get(function () {
  return `${this.firstName} ${this.lastName}`;
});

// Un utilisateur (hors SUPER_ADMIN) doit appartenir à une organisation
userSchema.pre('validate', function () {
  if (this.role !== 'SUPER_ADMIN' && !this.organisation) {
    this.invalidate('organisation', "L'organisation est obligatoire");
  }
  if (this.role === 'SUPER_ADMIN') {
    this.organisation = null;
    this.isOwner = false;
    this.boutiques = [];
  }
  if (this.isOwner && this.role !== 'ADMIN') this.isOwner = false;
});

userSchema.pre('save', async function () {
  if (this.isModified('password')) {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
  }
});

userSchema.methods.comparePassword = async function (candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

userSchema.methods.hasRole = function (role) {
  return this.role === role;
};

userSchema.methods.hasAnyRole = function (roles) {
  return roles.includes(this.role);
};

// ✅ Vérifier une permission
userSchema.methods.hasPermission = function (module) {
  if (this.role === 'ADMIN' || this.role === 'SUPER_ADMIN') return true;
  if (this.permissions.includes(module)) return true;
  return false;
};

// ✅ Vérifier une permission (avec fallback sur :read)
userSchema.methods.hasPermissionOrRead = function (module) {
  if (this.role === 'ADMIN') return true;
  return (
    this.permissions.includes(module) ||
    this.permissions.includes(`${module}:read`)
  );
};

userSchema.methods.hasAnyPermission = function (modules) {
  if (this.role === 'ADMIN') return true;
  return modules.some(m => this.permissions.includes(m));
};

userSchema.statics.AVAILABLE_MODULES = AVAILABLE_MODULES;
userSchema.statics.DEFAULT_PERMISSIONS = DEFAULT_PERMISSIONS;
// ✅ Rôles qui peuvent réparer (choix de l'atelier : un commercial est aussi réparateur) :
//    affectation des réparations, catégories, contrats, commissions, « Ma rémunération »…
userSchema.statics.ROLES_REPARATEUR = ['REPARATEUR', 'COMMERCIAL'];

module.exports = mongoose.model('User', userSchema);