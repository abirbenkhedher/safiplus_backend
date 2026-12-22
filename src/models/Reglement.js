const mongoose = require('mongoose');
const tenantPlugin = require('./plugins/tenantPlugin');

// ============================================================
// ✅ RÈGLEMENTS CLIENTS (encaissements / remboursements)
// ------------------------------------------------------------
// Un règlement peut être affecté à une ou plusieurs factures.
// Pour une facture issue de réparations, la part affectée est d'abord
// reportée sur l'acompte des réparations (statistiques et clôture
// existantes inchangées), le reste est « direct » sur la facture.
// La partie non affectée = avance / crédit du client.
// Jamais supprimé : annulation (contre-écriture) avec motif.
// ============================================================
// ✅ TRAITE (lettre de change) : comme un chèque — n°, banque, échéance, en portefeuille / encaissée / impayée
// ✅ AVOIR = utilisation du crédit client (avoir, avance) : aucune entrée d'argent.
//    Toujours en paire : un remboursement « AVOIR » (le crédit diminue) + un encaissement
//    « AVOIR » affecté à la facture payée, reliés par `liaison` (annulés ensemble).
const MODES = ['ESPECES', 'CHEQUE', 'TRAITE', 'VIREMENT', 'CARTE', 'AUTRE', 'AVOIR'];
const MODES_ECHEANCE = ['CHEQUE', 'TRAITE'];

const reglementSchema = new mongoose.Schema({
  numero: { type: String, trim: true, default: null },
  sens: { type: String, enum: ['ENCAISSEMENT', 'REMBOURSEMENT'], default: 'ENCAISSEMENT', index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: [true, 'Le client est obligatoire'], index: true },
  date: { type: Date, default: Date.now, index: true },
  mode: { type: String, enum: MODES, required: true },
  montant: { type: Number, required: true, min: [0.001, 'Montant invalide'] },
  reference: { type: String, trim: true, default: '' }, // n° chèque, virement...
  banque: { type: String, trim: true, default: '' },
  dateEcheance: { type: Date, default: null },          // chèque
  // ✅ Cahier V1.9 §6 / §18 : cycle du titre (chèque / traite)
  //   en_portefeuille (reçu) → remis_banque → encaisse ; impaye = rejeté (règlement annulé, le
  //   montant revient dans le crédit libre) ; remplace = remplacé par un autre titre / paiement
  //   (règlement annulé, lié au nouveau). « À échéance » / « échu non encaissé » : calculés.
  etatCheque: { type: String, enum: ['en_portefeuille', 'remis_banque', 'encaisse', 'impaye', 'remplace', null], default: null },
  dateEmission: { type: Date, default: null },      // date écrite sur le titre
  dateRemise: { type: Date, default: null },        // remis à la banque
  compteBancaire: { type: String, trim: true, default: '' }, // compte de destination
  dateEncaissement: { type: Date, default: null },  // date réelle de l'encaissement (une seule fois)
  dateRejet: { type: Date, default: null },
  motifRejet: { type: String, trim: true, default: '' },
  remplacePar: { type: mongoose.Schema.Types.ObjectId, ref: 'Reglement', default: null },
  remplaceTitre: { type: mongoose.Schema.Types.ObjectId, ref: 'Reglement', default: null }, // titre que celui-ci remplace
  suiviTitre: [{
    _id: false, date: { type: Date, default: Date.now }, etat: String, note: { type: String, default: '' },
    par: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  }],
  // Espèces : session de caisse ouverte au moment du règlement
  sessionCaisse: { type: mongoose.Schema.Types.ObjectId, ref: 'SessionCaisse', default: null, index: true },

  affectations: [{
    document: { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentVente', required: true },
    montant: { type: Number, required: true, min: 0 },
    direct: { type: Number, default: 0 }, // part portée sur la facture (hors acomptes réparations)
    reparations: [{
      _id: false,
      reparation: { type: mongoose.Schema.Types.ObjectId, ref: 'Reparation' },
      montant: Number,
    }],
  }],
  montantAffecte: { type: Number, default: 0 },
  // ✅ Cahier V1.9 §14 : règlement d'un ancien solde (créance sans document) ; montantAffecte = montant
  ancienSolde: { type: mongoose.Schema.Types.ObjectId, ref: 'AncienSolde', default: null, index: true },

  statut: { type: String, enum: ['valide', 'annule'], default: 'valide', index: true },
  motifAnnulation: { type: String, trim: true, default: '' },
  annuleLe: { type: Date, default: null },
  annulePar: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  observation: { type: String, trim: true, default: '' },
  liaison: { type: mongoose.Schema.Types.ObjectId, ref: 'Reglement', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

reglementSchema.plugin(tenantPlugin, { scope: 'boutique', requireBoutique: true });
reglementSchema.index(
  { organisation: 1, boutique: 1, numero: 1 },
  { unique: true, partialFilterExpression: { numero: { $type: 'string' } } }
);
reglementSchema.index({ 'affectations.document': 1 });

const Reglement = mongoose.model('Reglement', reglementSchema);
Reglement.MODES = MODES;
Reglement.MODES_ECHEANCE = MODES_ECHEANCE;
module.exports = Reglement;
