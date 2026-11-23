// ============================================================
// ✅ Cas de référence des calculs de documents (serveur → frontend)
//
//   npm run fixture:calculs [-- <fichier_de_sortie>]
//
// Calcule ~300 documents variés avec DocumentVente.calculer (le calcul officiel du serveur)
// et écrit les résultats attendus. Le test du frontend (calculs.test.js) vérifie que l'écran
// trouve exactement les mêmes montants. À relancer après toute modification du calcul serveur.
// Aucune base de données n'est utilisée.
// ============================================================
const path = require('path');
const fs = require('fs');
const DocumentVente = require('../src/models/DocumentVente');

const SORTIE = process.argv[2]
  ? path.resolve(process.argv[2])
  // Dossier du frontend : "safiplus_frontend" ou "frontend" selon le poste
  : path.resolve(
    ['safiplus_frontend', 'frontend'].map((d) => path.resolve(__dirname, '..', '..', d)).find((d) => fs.existsSync(d)) || '',
    'src', 'components', 'commercial', 'calculs.cas-serveur.json');

// Générateur pseudo-aléatoire déterministe (mêmes cas à chaque exécution)
let graine = 20261119;
const alea = () => { graine = (graine * 1103515245 + 12345) % 2147483648; return graine / 2147483648; };
const choix = (l) => l[Math.floor(alea() * l.length)];
const montant = (max) => Math.round(alea() * max * 1000) / 1000;

const cas = [];
for (let n = 0; n < 300; n += 1) {
  const lignes = Array.from({ length: 1 + Math.floor(alea() * 5) }, () => {
    const remiseType = choix(['pct', 'pct', 'montant']);
    const quantite = choix([1, 1, 2, 3, 0.5, 1.25, 10]);
    const prixUnitaire = choix([montant(50), montant(500), montant(3000), 0.001, 19.99]);
    return {
      designation: 'x', quantite, prixUnitaire, tauxTVA: choix([0, 7, 13, 19, 19]),
      remiseType,
      remisePct: remiseType === 'pct' ? choix([0, 0, 5, 10, 12.5, 33.333, 100]) : 0,
      remiseMontant: remiseType === 'montant' ? Math.min(montant(40), prixUnitaire * quantite) : 0,
    };
  });
  const entree = {
    type: choix(['FACTURE', 'DEVIS', 'TICKET', 'BL']),
    prixSaisis: choix(['TTC', 'HT']),
    remiseGlobaleType: choix(['pct', 'montant']),
    remiseGlobaleValeur: choix([0, 0, 5, 10, 7.5, 3.333, 25]),
    appliquerTimbre: choix([true, true, false]),
    timbreFiscal: 1,
    lignes,
  };
  const doc = new DocumentVente(entree);
  doc.calculer();
  cas.push({
    entree,
    attendu: {
      totalHT: doc.totalHT, totalTVA: doc.totalTVA, totalTTC: doc.totalTTC, netAPayer: doc.netAPayer,
      totalAvantRemise: doc.totalAvantRemise, remiseGlobaleMontant: doc.remiseGlobaleMontant,
    },
  });
}

fs.writeFileSync(SORTIE, `${JSON.stringify({ genere: 'npm run fixture:calculs (safiplus_backend)', cas }, null, 1)}\n`);
console.log(`✅ ${cas.length} cas écrits dans ${SORTIE}`);
