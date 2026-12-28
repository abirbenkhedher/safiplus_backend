const mongoose = require('mongoose');

// ============================================================
// ✅ ORGANISATION (tenant) : le propriétaire / franchisé
// Une organisation possède une ou plusieurs boutiques.
// ============================================================
const organisationSchema = new mongoose.Schema({
  nom: {
    type: String,
    required: [true, "Le nom de l'organisation est obligatoire"],
    trim: true,
    unique: true,
  },
  telephone: { type: String, trim: true, default: '' },
  email: { type: String, trim: true, lowercase: true, default: '' },
  adresse: { type: String, trim: true, default: '' },
  // Nombre maximum de boutiques autorisées (0 = illimité)
  maxBoutiques: { type: Number, default: 0, min: 0 },
  // ✅ Modules souscrits (formule SaaS). Gestion commerciale active par défaut
  //    (comportement des organisations existantes inchangé).
  //    atelier (réparations), commercial (= Ventes : comptoir, factures, caisse), achats.
  modules: {
    atelier: { type: Boolean, default: true },
    commercial: { type: Boolean, default: true },
    achats: { type: Boolean, default: true },
    // ✅ Option du module Ventes : copies internes de factures (inactive par défaut, cochée au backoffice)
    copiesInternes: { type: Boolean, default: false },
  },
  // ✅ Catalogue d'articles (§2.3, à la manière de Sage) : arbre libre sur 4 niveaux au plus,
  //    FACULTATIF, pour les statistiques détaillées. Noms des niveaux au choix de la société.
  catalogue: {
    actif: { type: Boolean, default: false },
    niveaux: { type: [String], default: () => ['Rayon', 'Famille', 'Catégorie', 'Sous-catégorie'] },
  },
  // ✅ Répartition des dépenses GÉNÉRALES (sans famille) entre les familles, dans les statistiques :
  //    ca = au prorata du CA (défaut) ; egal = parts égales entre familles actives ; fixe = % par famille
  repartitionDepenses: {
    mode: { type: String, enum: ['ca', 'egal', 'fixe'], default: 'ca' },
    parts: [{ _id: false, famille: { type: mongoose.Schema.Types.ObjectId, ref: 'Famille' }, pct: { type: Number, min: 0, max: 100 } }],
  },
  // ✅ Répartition des CHARGES COMMUNES entre Atelier et Commerce (services/resultatActivitesService.js),
  //    par mois de départ : la règle d'un mois reste celle qui était en vigueur (historique).
  //    Vide = « aucune » (déduites seulement du résultat global).
  repartitionActivites: [{
    _id: false,
    depuis: { type: String, required: true },           // AAAA-MM
    mode: { type: String, enum: ['aucune', 'fixe', 'ca', 'marge'], required: true },
    pctAtelier: { type: Number, default: null, min: 0, max: 100 }, // mode fixe
    le: { type: Date, default: Date.now },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  }],
  // ✅ Nombre maximum d'utilisateurs actifs (0 = illimité)
  maxUtilisateurs: { type: Number, default: 0, min: 0 },
  // ✅ Abonnement (géré par le super admin). dateFin null = sans échéance (organisations existantes).
  //    Après la date de fin : 7 jours de grâce, puis lecture seule (cf. utils/abonnement.js).
  abonnement: {
    offre: { type: String, enum: ['essai', 'atelier', 'atelier_commerce', 'commerce', 'sur_mesure'], default: 'atelier_commerce' },
    dateFin: { type: Date, default: null },
    note: { type: String, trim: true, default: '' },
    historique: [{
      _id: false,
      date: { type: Date, default: Date.now },
      par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      offre: String,
      dateFin: Date,
      note: String,
    }],
  },
  // ✅ Origine du compte : créé par le super admin ou par inscription en ligne
  origine: { type: String, enum: ['backoffice', 'inscription'], default: 'backoffice' },
  // ✅ Inscription en ligne : traces (date, IP, acceptation des CGU)
  inscription: {
    date: { type: Date, default: null },
    ip: { type: String, default: '' },
    cguAccepteesLe: { type: Date, default: null },
  },
  // ✅ Validation des inscriptions en ligne par le super admin.
  //    'validee' par défaut : les sociétés créées au backoffice (et les existantes) ne sont pas concernées.
  //    'en_attente' : connexion refusée, kit non installé, essai non démarré.
  //    'refusee' : connexion refusée ; demande supprimée automatiquement après 30 jours.
  validation: {
    statut: { type: String, enum: ['validee', 'en_attente', 'refusee'], default: 'validee', index: true },
    le: { type: Date, default: null },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    motif: { type: String, trim: true, default: '' },
  },
  // ✅ Option SMS (abonnement) : SMS aux clients envoyés par le téléphone de chaque boutique.
  //    Inactive par défaut : le super admin l'active (sociétés existantes : conservée, cf. migrate:sms).
  //    Société sans l'option : aucun SMS, et rien de SMS n'apparaît dans son interface.
  sms: {
    actif: { type: Boolean, default: false },
    // Repère interne du super admin (qui facturer) ; jamais montré à la société
    facturation: { type: String, enum: ['payant', 'offert'], default: 'payant' },
    // Nombre maximum de SMS par mois civil pour toute la société (0 = illimité)
    quotaMensuel: { type: Number, default: 0, min: 0 },
    // Par où partent les SMS (choix du super admin, jamais nommé à la société) :
    //  telephone = téléphone Android de chaque boutique (appli Safiteck SMS) — nouvelles sociétés
    //  textbee   = passerelle de la plateforme (sociétés existantes, cf. migrate:sms) — aucun repli entre les deux
    passerelle: { type: String, enum: ['telephone', 'textbee'], default: 'telephone' },
  },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });

module.exports = mongoose.model('Organisation', organisationSchema);
