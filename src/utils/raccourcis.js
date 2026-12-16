// ============================================================
// ✅ Raccourcis clavier (réglés par boutique dans Paramètres > Raccourcis clavier)
//
// Format d'une touche : modificateurs puis touche, séparés par « + »
//   "F2", "Ctrl+Delete", "Alt+N", "+", "-", "Escape"  ("" = raccourci désactivé)
// Même liste côté frontend : src/utils/raccourcis.js
// ============================================================
const { AppError } = require('./appError');

const ACTIONS = {
  document: {
    enregistrer: 'F1',
    valider: 'F2',
    article: 'F3',
    client: 'F4',
    ligneLibre: 'F6',
    supprimerLigne: 'Ctrl+Delete',
  },
  achat: {
    enregistrer: 'F1',
    valider: 'F2',
    article: 'F3',
    fournisseur: 'F4',
    ligneLibre: 'F6', // ✅ comme les documents de vente
    supprimerLigne: 'Ctrl+Delete',
  },
  piece: {
    enregistrer: 'F1',
    enregistrerNouveau: 'F2',
  },
  comptoir: {
    encaisser: 'F2',
    article: 'F3',
    client: 'F4',
    modePaiement: 'F6',
    retour: 'F7',
    supprimerLigne: 'F8',
    reimprimer: 'F9',
    quantitePlus: '+',
    quantiteMoins: '-',
    annuler: 'Escape',
  },
  // ✅ Fenêtre Retour / Échange (comptoir, ticket, facture)
  retour: {
    bon: 'Alt+B',
    defectueux: 'Alt+D',
    articleRapporte: 'F3',
    articleDonne: 'F4',
    reglement: 'F6',
    valider: 'F2',
  },
};

// Touches réservées au navigateur ou à la saisie : refusées
const INTERDITES = new Set(['F5', 'F11', 'F12', 'Ctrl+R', 'Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+Tab', 'Alt+F4', 'Tab', 'Shift+Tab', 'Enter', 'Backspace', 'Space']);
const TOUCHE = /^((Ctrl|Alt|Shift)\+){0,3}([A-Z0-9]|F([1-9]|1[0-2])|Delete|Insert|Escape|Enter|Home|End|PageUp|PageDown|Backspace|Tab|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|[+\-*/.,;:!?=])$/;

/** Valeurs par défaut complétées par les réglages de la boutique. */
const raccourcisEffectifs = (enregistres = {}) => Object.fromEntries(
  Object.entries(ACTIONS).map(([scope, defauts]) => [scope, { ...defauts, ...(enregistres?.[scope] || {}) }])
);

/** Contrôle et nettoie les raccourcis envoyés (actions connues, touches valides, pas de doublon). */
const normaliserRaccourcis = (r) => {
  if (!r || typeof r !== 'object') throw new AppError('Raccourcis clavier invalides');
  const out = {};
  for (const [scope, defauts] of Object.entries(ACTIONS)) {
    const recu = r[scope] && typeof r[scope] === 'object' ? r[scope] : {};
    const vues = new Map();
    out[scope] = {};
    for (const action of Object.keys(defauts)) {
      if (recu[action] === undefined) continue;
      const t = String(recu[action] ?? '').trim();
      if (t === '') { out[scope][action] = ''; continue; } // désactivé
      if (t.length > 30 || !TOUCHE.test(t)) throw new AppError(`Raccourci « ${t} » invalide`);
      if (INTERDITES.has(t)) throw new AppError(`La touche « ${t} » est réservée (navigateur ou saisie) : choisissez-en une autre`);
      if (/^(Shift\+)?[A-Z0-9]$/.test(t)) throw new AppError(`« ${t} » seule gênerait la saisie : ajoutez Ctrl ou Alt (ex. Alt+${t.slice(-1)})`);
      if (vues.has(t)) throw new AppError(`La touche « ${t} » est utilisée deux fois (${vues.get(t)} et ${action})`);
      vues.set(t, action);
      out[scope][action] = t;
    }
    // Doublon avec une valeur par défaut non modifiée
    for (const [action, t] of Object.entries(raccourcisEffectifs({ [scope]: out[scope] })[scope])) {
      if (!t || out[scope][action] !== undefined) continue;
      if (vues.has(t)) throw new AppError(`La touche « ${t} » est déjà utilisée par défaut (${action}) : changez-la aussi`);
    }
  }
  return out;
};

module.exports = { ACTIONS, raccourcisEffectifs, normaliserRaccourcis };
