// ============================================================
// ✅ RECHERCHE QUI TOLÈRE LES FAUTES (2026-12-23)
//   Sert seulement de SECOURS : quand la recherche normale (§2.2, rechercheArticle.js)
//   ne trouve rien, chaque mot tapé est corrigé à partir des mots du catalogue :
//     1. dictionnaire derja / phonétique / synonymes (« ayfoun » → iphone,
//        « chacha » → écran, « kitman » → écouteurs, « afficheur » ↔ écran…)
//     2. distance d'édition sur une forme phonétique (« samsong » → samsung,
//        « chrgeur » → chargeur), 1 faute sur un mot court, 2 sur un mot long
//   Les nombres et les mots avec chiffres (« 11 », « a52 », « 45w ») ne sont JAMAIS
//   corrigés : un iPhone 12 n'est pas un iPhone 11. Aucun service extérieur, aucune limite.
// Miroir front : safiplus_frontend/src/utils/rechercheTolerante.js (même code)
// ============================================================
const plier = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// Groupes de mots équivalents (formes pliées : sans accents ni majuscules). Le premier mot
// est la forme habituelle ; les autres : fautes fréquentes, derja, anglais, synonymes.
const GROUPES = [
  ['iphone', 'ayfoun', 'aifoun', 'ayfon', 'aifon', 'ayfone', 'aifone', 'ifone', 'iphon', 'ifon', 'afoun', 'ayphone', 'aiphone'],
  ['samsung', 'samsong', 'samsoung', 'samsang', 'samseng', 'samsun', 'samsoung', 'semsoung'],
  ['huawei', 'hwawi', 'huawi', 'hawawi', 'wawei', 'huwawi', 'huwei', 'hwawei'],
  ['xiaomi', 'chaomi', 'shaomi', 'xiomi', 'xaomi', 'chiaomi', 'shiaomi', 'kchaomi'],
  ['infinix', 'infinex', 'infinx', 'anfinix', 'infiniks'],
  ['tecno', 'techno', 'tekno'],
  ['realme', 'rialmi', 'realmi', 'rilmi'],
  ['motorola', 'motorolla', 'motoroula'],
  ['ecran', 'afficheur', 'lcd', 'display', 'chacha', 'shasha', 'chcha', 'echran', 'ecrant', 'screen'],
  ['vitre', 'blara', 'bellara', 'blar', 'vitr'],
  ['protection', 'protecteur', 'verre', 'glass', 'film', 'trempe'],
  ['batterie', 'battery', 'batri', 'batrie', 'baterie', 'battri', 'batteria', 'batt', 'batery', 'pile'],
  ['chargeur', 'charger', 'charjour', 'charjeur', 'chargeure', 'chargi', 'charjer'],
  ['cable', 'cordon', 'fil', 'khit', 'kabel'],
  ['ecouteur', 'kitman', 'kitmen', 'kit', 'earphone', 'earphones', 'oreillette', 'kitmane'],
  ['casque', 'headphone', 'kask', 'kaska'],
  ['coque', 'etui', 'cover', 'pochette', 'housse', 'kok', 'cok', 'coke', 'case'],
  ['connecteur', 'connector', 'konnekteur', 'konekteur', 'prise'],
  ['hautparleur', 'speaker', 'buzzer', 'hp'],
  ['micro', 'microphone', 'mic'],
  ['camera', 'kamera', 'camira', 'kamira', 'cam'],
  ['bouton', 'boutton', 'button', 'bouttoun'],
  ['telephone', 'tel', 'portable', 'gsm', 'mobile', 'smartphone', 'tilifoun', 'talifoun', 'tlifoun'],
  ['ordinateur', 'pc', 'laptop', 'ordi'],
  ['tablette', 'tablet', 'tab'],
  ['clavier', 'keyboard', 'klavier'],
  ['souris', 'mouse'],
  ['memoire', 'microsd', 'sd'],
  ['montre', 'watch', 'smartwatch'],
  ['adaptateur', 'adapter', 'adaptater'],
  ['reparation', 'tasli7', 'taslih', 'reparasion'],
  // Prénoms fréquents (fiche client) : orthographes courantes en Tunisie
  ['mohamed', 'mohammed', 'mouhamed', 'mhamed', 'mohamad', 'mohammad', 'mouhammed', 'med'],
  ['ahmed', 'ahmad', 'hmed', 'ahmet'],
  ['mahmoud', 'mahmud', 'mahmod', 'ma7moud'],
  ['youssef', 'yousef', 'youcef', 'yusuf', 'yosef'],
  ['abdallah', 'abdellah', 'abdalah', 'abdelah'],
  ['khaled', 'khalid', 'khaleed'],
  ['fatma', 'fatima', 'fatouma'],
  ['aicha', 'aisha', 'aycha', 'aiche'],
  ['nour', 'nur', 'noor'],
];

/** Forme « phonétique » : ph=f, ch=sh=x, c/q/k=k, y=i, w=u, ou=u, h muet, lettres doublées, e final. */
const cle = (mot) => {
  const k = plier(mot)
    .replace(/ph/g, 'f').replace(/sh|ch/g, 'x').replace(/ck/g, 'k').replace(/qu/g, 'k').replace(/q/g, 'k')
    .replace(/c([eiy])/g, 's$1').replace(/c/g, 'k').replace(/y/g, 'i').replace(/w/g, 'u').replace(/ou/g, 'u')
    .replace(/h/g, '').replace(/(.)\1+/g, '$1');
  return k.length > 3 ? k.replace(/e$/, '') : k;
};

const PAR_MOT = new Map();
const PAR_CLE = new Map();
GROUPES.forEach((g) => g.forEach((m) => {
  if (!PAR_MOT.has(m)) PAR_MOT.set(m, g);
  if (m.length >= 4 && !PAR_CLE.has(cle(m))) PAR_CLE.set(cle(m), g);
}));

/** Distance de Damerau-Levenshtein (transposition de deux lettres voisines = 1 faute). */
const distance = (a, b) => {
  const n = a.length; const m = b.length;
  if (!n) return m; if (!m) return n;
  const d = Array.from({ length: n + 1 }, (_, i) => [i, ...new Array(m).fill(0)]);
  for (let j = 1; j <= m; j += 1) d[0][j] = j;
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[n][m];
};

/** Fautes permises selon la longueur (forme phonétique) : 0 sous 4 lettres, 1 jusqu'à 5, 2 au-delà. */
const fautesPermises = (k) => (k.length < 4 ? 0 : k.length <= 5 ? 1 : 2);
const aChiffre = (m) => /\d/.test(m);
const MOTS_TEXTE = /[^\p{L}\p{N}]+/u;

/**
 * Recherche tolérante sur une liste déjà chargée.
 * @param {Array} list éléments
 * @param {string} terme texte tapé
 * @param {Function} champs élément → { code, reference, texte } (comme scoreArticle)
 * @param {Function} nom élément → nom (tri)
 * @returns {{ resultats: Array, correction: string|null, ignores: string[] }}
 */
const rechercheTolerante = (list, terme, champs, nom = () => '') => {
  const vide = { resultats: [], correction: null, ignores: [] };
  const brut = String(terme || '').trim().split(/\s+/).filter(Boolean);
  if (!brut.length || !list.length) return vide;

  // Textes des éléments + vocabulaire (mot plié → fréquence, forme affichée, forme phonétique)
  const textes = list.map((a) => { const c = champs(a) || {}; return `${c.code || ''} ${c.reference || ''} ${c.texte || ''}`; });
  const plies = textes.map(plier);
  const vocab = new Map();
  const motsElem = plies.map((t) => new Set(t.split(MOTS_TEXTE)));
  textes.forEach((t) => t.split(MOTS_TEXTE).forEach((w) => {
    const p = plier(w);
    if (p.length < 2) return;
    const v = vocab.get(p);
    if (v) v.n += 1; else vocab.set(p, { n: 1, affiche: w, cle: cle(p) });
  }));
  const mots = [...vocab.keys()];
  // Mot court (« hp », « lcd », « tab ») : mot entier seulement ; sinon contenu dans le texte
  const contient = (i, c, strict) => (strict || c.length >= 4 ? plies[i].includes(c) : motsElem[i].has(c));
  const connu = (m) => (m.length < 4 ? vocab.has(m) : plies.some((t) => t.includes(m)));

  // Candidats pour chaque mot tapé
  const parMot = brut.map((original) => {
    const m = plier(original).replace(/[^a-z0-9-]/g, '');
    if (!m) return { original, m, cands: [], strict: false };
    if (aChiffre(m) || m.length < 3) return { original, m, cands: [m], strict: true };
    const cands = [];
    const ajouter = (c) => { if (c && !cands.includes(c)) cands.push(c); };
    if (connu(m)) ajouter(m);
    const groupe = PAR_MOT.get(m) || (m.length >= 4 ? PAR_CLE.get(cle(m)) : null);
    if (groupe) groupe.filter((alt) => alt !== m && connu(alt)).forEach(ajouter);
    if (!cands.length) {
      const km = cle(m);
      const max = fautesPermises(km);
      if (max) {
        mots.filter((w) => w.length >= 3 && !aChiffre(w))
          .map((w) => {
            const kv = vocab.get(w).cle;
            // mot entier, ou début du mot (saisie en cours : « samsoun » → samsung)
            const d = Math.min(distance(km, kv), kv.length > km.length ? distance(km, kv.slice(0, km.length)) + 0.5 : Infinity);
            return { w, d };
          })
          .filter((x) => x.d <= max)
          .sort((x, y) => x.d - y.d || vocab.get(y.w).n - vocab.get(x.w).n)
          .slice(0, 3)
          .forEach((x) => ajouter(x.w));
      }
    }
    return { original, m, cands, strict: false };
  });

  const actifs = parMot.filter((p) => p.cands.length);
  // Au moins un mot reconnu ; et pas seulement des nombres (« 11 » seul ne dit rien)
  if (!actifs.length || actifs.every((p) => p.strict)) return vide;
  const ignores = parMot.filter((p) => !p.cands.length && p.m).map((p) => p.original);

  const trouves = [];
  plies.forEach((t, i) => {
    const choix = [];
    for (const p of actifs) {
      const c = p.cands.find((x) => contient(i, x, p.strict));
      if (!c) return;
      choix.push(c);
    }
    const intacts = actifs.filter((p, j) => choix[j] === p.m).length;
    trouves.push({ a: list[i], choix, intacts });
  });
  if (!trouves.length) return { ...vide, ignores };

  trouves.sort((x, y) => y.intacts - x.intacts || String(nom(x.a)).localeCompare(String(nom(y.a)), 'fr'));

  // Texte de la correction : pour chaque mot, la forme retenue par le plus de résultats
  let change = ignores.length > 0;
  const morceaux = [];
  parMot.forEach((p) => {
    if (!p.cands.length) return;
    const j = actifs.indexOf(p);
    const compte = new Map();
    trouves.forEach((x) => compte.set(x.choix[j], (compte.get(x.choix[j]) || 0) + 1));
    const retenu = [...compte.entries()].sort((x, y) => y[1] - x[1])[0][0];
    if (retenu === p.m) { morceaux.push(p.original); return; }
    change = true;
    // Forme affichée : le mot du catalogue qui le contient (« iphone » → « iPhone »)
    const w = vocab.has(retenu) ? retenu : mots.find((x) => x.includes(retenu));
    morceaux.push(w ? vocab.get(w).affiche : retenu);
  });

  return { resultats: trouves.map((x) => x.a), correction: change ? morceaux.join(' ') : null, ignores };
};

module.exports = { rechercheTolerante, distance, cle, GROUPES };
