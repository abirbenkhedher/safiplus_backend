// ============================================================
// ✅ Assistant IA — appel du modèle (fournisseur interchangeable)
// ------------------------------------------------------------
// Tous les fournisseurs proposés parlent le format « OpenAI chat completions » :
// Groq, Gemini, Mistral, OpenRouter (et OpenAI). On change de fournisseur dans .env :
//   ASSISTANT_FOURNISSEUR=groq|gemini|mistral|openrouter|openai
//   ASSISTANT_API_KEY=...            (obligatoire : sans clé, l'assistant est masqué)
//   ASSISTANT_MODELE=...             (facultatif : modèle par défaut du fournisseur)
//   ASSISTANT_MODELES_SECOURS=a,b    (facultatif : essayés si le modèle principal est saturé)
//   ASSISTANT_API_URL=...            (facultatif : autre serveur compatible)
//
// Offres gratuites = peu de « tokens » par minute : on n'envoie que les fiches
// utiles à la question (pas toute la base), et on bascule sur un modèle de secours
// quand le principal répond 429 (chaque modèle a sa propre limite).
//
// Phase 1 : AUCUNE donnée de la société n'est envoyée (ni clients, ni chiffres) :
// seulement la question, la page affichée, le rôle et la base de connaissances.
// ============================================================
const { PAGES, VIDEOS, FICHES } = require('./connaissances');

const FOURNISSEURS = {
  // Groq gratuit (nov. 2026) : 8 000 tokens / min et 1 000 requêtes / jour PAR MODÈLE
  groq: { url: 'https://api.groq.com/openai/v1', modele: 'qwen/qwen3.8-27b', secours: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'] },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai', modele: 'gemini-2.5-flash' },
  mistral: { url: 'https://api.mistral.ai/v1', modele: 'mistral-small-latest' },
  openrouter: { url: 'https://openrouter.ai/api/v1', modele: 'meta-llama/llama-3.3-70b-instruct:free' },
  openai: { url: 'https://api.openai.com/v1', modele: 'gpt-4o-mini' },
};

const config = () => {
  const nom = String(process.env.ASSISTANT_FOURNISSEUR || 'groq').toLowerCase();
  const f = FOURNISSEURS[nom] || {};
  const secours = process.env.ASSISTANT_MODELES_SECOURS !== undefined
    ? String(process.env.ASSISTANT_MODELES_SECOURS).split(',').map((s) => s.trim()).filter(Boolean)
    : (process.env.ASSISTANT_MODELE ? [] : (f.secours || []));
  return {
    nom,
    cle: process.env.ASSISTANT_API_KEY || '',
    url: String(process.env.ASSISTANT_API_URL || f.url || '').replace(/\/+$/, ''),
    modele: process.env.ASSISTANT_MODELE || f.modele || '',
    secours,
    delaiMs: Number(process.env.ASSISTANT_DELAI_MS) || 25000,
    maxTokens: Number(process.env.ASSISTANT_MAX_TOKENS) || 1500,
    nbFiches: Number(process.env.ASSISTANT_NB_FICHES) || 5,
  };
};

const estActif = () => { const c = config(); return !!(c.cle && c.url && c.modele); };

// ------------------------------------------------------------
// Droits de l'utilisateur (même règle que le frontend : admin = tout)
// ------------------------------------------------------------
const peut = (user, perms) => {
  if (!perms || !perms.length) return true;
  if (['ADMIN', 'SUPER_ADMIN'].includes(user?.role)) return true;
  return perms.some((p) => (user?.permissions || []).includes(p));
};
const moduleOk = (modules, m) => !m || modules?.[m] !== false;
const pageAccessible = (p, { user, modules }) =>
  moduleOk(modules, p.module) && (p.owner ? (user?.role === 'SUPER_ADMIN' || (user?.role === 'ADMIN' && !!user?.isOwner)) : peut(user, p.perms));

// ------------------------------------------------------------
// Choix des fiches utiles (mots de la question + page affichée)
// ------------------------------------------------------------
const normaliser = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const VIDES = new Set(['comment', 'faire', 'quoi', 'pour', 'dans', 'avec', 'est', 'une', 'des', 'les', 'que', 'qui', 'sur', 'pas',
  'mon', 'mes', 'vous', 'nous', 'peux', 'peut', 'faut', 'kifech', 'kifach', 'chnowa', 'chnia', 'fin', 'win', 'bech', 'nheb', 'n7eb', 'ou', 'trouve', 'trouver', 'aller']);
// Derja (lettres latines ou arabes) et synonymes → mots de la base
const SYNONYMES = [
  [/^(n?bi3|bey3|bi3a|nbiع|بيع|نبيع|vend|vent)/, 'vendre vente comptoir'],
  [/^(kr[ie]d|cr[eé]d|كريدي|دين|tal9a)/, 'credit doit'],
  [/^(dyoun|dioun|ديون|msal|yetsal|يتسال|dett|impay)/, 'doit credit encaisser'],
  [/^(sel3a|sl3a|سلعة|منتج|mantouj|artic|produ|marchandis)/, 'produit stock'],
  [/^(z[iy]d|nzid|زيد|ajout|ajoute|cree|creer|nouveau)/, 'ajouter nouveau'],
  [/^(7rif|hrif|7arif|حريف|زبون|kliy|clien)/, 'client'],
  [/^(flous|فلوس|argent|paye|paie|pai|khlas|خلاص)/, 'encaisser paiement'],
  [/^(kas+a|كاسة|صندوق|caiss)/, 'caisse'],
  [/^(fatour|فاتورة|factur)/, 'facture'],
  [/^(tasli7|sala7|tsale7|تصليح|إصلاح|اصلاح|repar|panne|telephone|portable)/, 'reparation'],
  [/^(khad+em|3amel|عامل|employ|vendeur|utilisat|droit)/, 'employe utilisateur droits'],
  [/^(masrouf|masarif|مصاريف|depens|loyer|kra)/, 'depense'],
  [/^(n?raj+a3|rja3|رجع|نرجع|retour|rembours|annul|ramen|rapport|rend|cass|defect|abime|echang|n?b[ae]d+el|tbadel|بدل|نبدل)/, 'retour remboursement echange'],
  // ✅ Articles défectueux / garantie fournisseur (derja : fesda, khesra, mkasra…)
  [/^(f[ae]s[ae]?da|fesed|فاسد|فسدت|khas?ra|5asra|خاسر|mkas+ra|مكسر|panne|defect|garant|ضمان|dhm[ae]n)/, 'defectueux garantie fournisseur'],
  [/^(stok|ستوك|stock|quantit|inventair)/, 'stock quantite'],
  [/^(fournis|achat|cheri|شري)/, 'achat fournisseur'],
  [/^(statist|chiffr|benef|marge|rib7|ربح)/, 'statistiques benefice detaille final'],
  [/^(clotur|ferm|soir)/, 'cloture caisse fin journee'],
  [/^(devis|9raya)/, 'devis facture'],
  [/^(sms|msg|mesaj|ميساج|رسالة|texto)/, 'sms'],
  // ✅ Nouveautés : qualité des pièces, occasion, étiquettes, thème, commandes fournisseur…
  [/^(qualit|jouda|جودة|oled|tft|incell|lcd|ecran|ecra|chacha|شاشة|batter|batri|بطارية|origin|adapt|copie|9ualit)/, 'qualite piece types article'],
  [/^(occas|okaz|okkaz|مستعمل|reserv|tranch|echean|9ist|9sat|أقساط)/, 'occasion vente tranche'],
  [/^(filtr|period|date|mois|annee|semain|tari5|تاريخ)/, 'filtres periode date'],
  [/^(etiquet|ettiqu|code.?barre|barcod|ean|douchet|scann|refer|ref$)/, 'etiquettes reference code'],
  [/^(sombr|nuit|night|dark|noir|lil|ليل|theme|couleur|lisibl|visibl|wadh|ma.?nchouf|ماشوفش)/, 'mode sombre theme'],
  [/^(majusc|capital|kbir|ism|اسم)/, 'client nom majuscule'],
  [/^(command|nkoumandi|kmandi|bon.?de.?com|reappro|rupture|manque)/, 'commander achat propositions'],
  [/^(ticket|tiquet|تيكي)/, 'tickets facturation caisse'],
  [/^(boutiq|magas|7anout|حانوت|succurs)/, 'boutiques autres'],
  [/^(colonn|cacher|masqu|affich|tableau|5ana|khana|خانة|عمود)/, 'colonnes tableau afficher'],
  [/^(prim|bonus|cadeau|recompens|motiv|مكافأة|منحة)/, 'prime benefice remuneration'],
  [/^(contre|ecritur|negati|annul|effac|supprim|n7i|na7i|نحي|الغاء)/, 'contre ecriture annuler'],
  [/^(salair|commiss|paye|khlas|5las|خلاص|راتب|avance|solde)/, 'remuneration soldes commissions'],
  [/^(histori|referen)/, 'historique mois reference correction commissions primes'],
  // ✅ Cahier V1.9 : traites, chèques, relevé, compte client / fournisseur
  [/^(trait|cheq|chek|chik|شيك|كمبيال|kambial|effet|titre|banq|bank|بنك|rejet|impaye|debit|remis)/, 'traites cheques echeances titres'],
  [/^(relev|compte|solde|kachf|كشف|reste|rest|9adech|قداش|yetsal|nets?al)/, 'compte releve reste payer'],
  [/^(acompt|avanc|tasbi9|تسبقة|partiel)/, 'acompte avance'],
  [/^(vendu|qte|quantit|kadech.?tba3|تباع)/, 'quantite vendue'],
  [/^(transf|na9l|نقل|ba3th|بعث)/, 'bon transfert boutiques'],
  [/^(ancien|9dim|qdim|قديم|ouvertur|reprise|carnet|kona[sš]|كناش|regulari)/, 'ancien solde ouverture'],
  [/^(tri$|trie|ordre|position|mobil|double.?clic|dbl.?clic|consult)/, 'liste position consulter mobile'],
];
const PAGE_MOTS = {
  '/comptoir': 'vendre comptoir', '/ventes': 'facture devis', '/reglements': 'encaisser doit', '/stock': 'produit stock',
  '/clients': 'client', '/reparations': 'reparation', '/dashboard': 'reparation', '/fin-de-journee': 'caisse cloture',
  '/achats': 'achat fournisseur', '/depenses': 'depense', '/users': 'employe utilisateur', '/parametres-atelier': 'parametres',
  '/statistiques': 'statistiques', '/remuneration': 'remuneration', '/catalogue': 'catalogue types qualite reference',
  '/ventes-occasion': 'occasion tranche filtres', '/reparations/': 'reparation piece qualite',
};
const mots = (texte) => normaliser(texte).split(/[^a-z0-9؀-ۿ]+/).filter((m) => m.length >= 3 && !VIDES.has(m));
const enrichir = (texte) => mots(texte).flatMap((m) => {
  const s = SYNONYMES.filter(([re]) => re.test(m)).map(([, v]) => v).join(' ');
  return s ? [m, ...s.split(' ')] : [m];
});
const racine = (m) => m.slice(0, 5);
const INDEX = FICHES.map((f) => ({
  fiche: f,
  titre: new Set(mots(f.titre).map(racine)),
  texte: new Set(mots(f.texte).map(racine)),
}));

/**
 * Fiche des erreurs réduite aux messages proches de l'erreur reçue (la liste complète
 * est longue : on reste sous la limite de jetons du fournisseur gratuit).
 * Aucun message proche → fiche complète.
 */
const ficheErreurs = (texte) => {
  const f = FICHES.find((x) => x.erreurs);
  const cles = new Set(mots(texte).map(racine));
  const lignes = f.texte.split('\n').filter((l) => l.startsWith('- '))
    .map((l) => ({ l, s: mots(l.split(' : ')[0]).map(racine).filter((m) => cles.has(m)).length }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 8);
  return lignes.length ? { ...f, texte: `\n${lignes.map((x) => x.l).join('\n')}` } : f;
};

/** Fiches les plus utiles pour la question (et la question précédente, pour les relances). */
const choisirFiches = ({ question, precedente = '', page = '', modules, nb = 4, erreur = false }) => {
  const q = enrichir(question).map(racine);
  const avant = enrichir(precedente).map(racine);
  const pageCle = Object.keys(PAGE_MOTS).find((p) => page === p || page.startsWith(`${p}/`) || page.startsWith(`${p}?`));
  const ctxPage = pageCle ? PAGE_MOTS[pageCle].split(' ').map(racine) : [];
  const score = (ix, liste, poids) => liste.reduce((s, m) => s + (ix.titre.has(m) ? 3 : 0) * poids + (ix.texte.has(m) ? 1 : 0) * poids, 0);
  const classees = INDEX
    .filter((ix) => moduleOk(modules, ix.fiche.module) && !(erreur && ix.fiche.erreurs))
    .map((ix) => ({ f: ix.fiche, s: score(ix, q, 1) + score(ix, avant, 0.4) + score(ix, ctxPage, 0.3) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s);
  const choisies = classees.slice(0, erreur ? nb - 1 : nb).map((x) => x.f);
  if (erreur) choisies.unshift(ficheErreurs(question));
  // Rien de précis : la fiche « Se repérer » aide toujours
  if (!choisies.length) choisies.push(FICHES[0]);
  return choisies;
};

const LIBELLES_ROLES = { ADMIN: 'administrateur', SUPER_ADMIN: 'administrateur', COMMERCIAL: 'commercial (vendeur)', REPARATEUR: 'réparateur' };

/** Consigne système : règles + fiches utiles (ou toute la base si `fiches` absent). */
const construireConsigne = ({ user, modules, page, espace, fiches }) => {
  const toutes = FICHES.filter((f) => moduleOk(modules, f.module));
  const utiles = (fiches || toutes).filter((f) => moduleOk(modules, f.module));
  const autres = toutes.filter((f) => !utiles.includes(f)).map((f) => f.titre);
  const videos = VIDEOS.filter((v) => moduleOk(modules, v.module));
  const pagesOk = PAGES.filter((p) => pageAccessible(p, { user, modules }));
  const pagesNon = PAGES.filter((p) => moduleOk(modules, p.module) && !pageAccessible(p, { user, modules }));
  const role = user?.isOwner && user?.role === 'ADMIN' ? 'propriétaire (administrateur)' : (LIBELLES_ROLES[user?.role] || 'utilisateur');
  const modulesTxt = [modules?.atelier !== false && 'Atelier (réparations)', modules?.commercial !== false && 'Ventes', modules?.achats !== false && 'Achats']
    .filter(Boolean).join(', ');

  return `Tu es l'assistant d'aide de l'application Safiteck (gestion de boutique de réparation et de vente, Tunisie, TND). Ta seule mission : expliquer comment utiliser l'application.

RÈGLES :
- Réponds UNIQUEMENT avec les FICHES ci-dessous. N'invente jamais un bouton, une page ou une fonction.
- Si la réponse n'y est pas : dis-le en une phrase, conseille la page « Aide & vidéos » ou le support, et mets "trouve": false.
- Hors sujet : refuse poliment en une phrase ("trouve": true).
- Tu n'as accès à AUCUNE donnée de la boutique ; pour un chiffre ou une donnée, explique où la trouver.
- Tu ne fais aucune action. Vouvoiement. Par défaut : français.
- Court (120 mots max), étapes numérotées, noms des boutons entre « ». Ne cite jamais les chemins (/stock…) ni les identifiants de vidéos dans le texte : ils vont dans "liens" et "videos" (des boutons s'affichent).
- Si la question porte sur une page de la liste NON AUTORISÉES : ne donne PAS les étapes ; réponds seulement que c'est réservé à l'administrateur et qu'il faut le lui demander.
- Ne décris que ce qui est écrit dans les fiches : pas d'étape, de clic ou d'icône supplémentaire.
- Question en arabe → réponds en arabe ; en derja → derja simple ou français simple.
- Comprends l'intention, pas seulement les mots : « écran OLED », « batterie adaptable » = qualité des pièces ; « nchouf ken chay » / « ma nchoufch » = problème d'affichage ; tiens compte de la page affichée et de la conversation (une relance courte continue le sujet précédent).
- Question vague ou à plusieurs sens : donne la réponse la plus probable, puis propose en une ligne l'autre possibilité (« Si vous parliez de …, dites-le-moi »).
- Va droit au but : commence par l'action à faire ; ajoute au plus une astuce utile tirée des fiches.

CONTEXTE : rôle ${role} ; modules : ${modulesTxt || 'aucun'} ; espace ${espace === 'commerce' ? 'Commerce (Vente)' : 'Atelier'} ; page affichée ${page || 'inconnue'}.

SORTIE : uniquement un objet JSON :
{"reponse":"texte (markdown simple)","liens":["chemin de PAGES"],"videos":["id de VIDÉOS"],"trouve":true}
0 à 2 liens (chemin copié exactement), 0 à 2 vidéos pertinentes.

PAGES (chemin = nom) :
${pagesOk.map((p) => `${p.path} = ${p.nom}`).join('\n')}
NON AUTORISÉES : ${pagesNon.map((p) => p.nom).join(', ') || 'aucune'}

VIDÉOS : ${videos.map((v) => `${v.id} = ${v.titre}`).join(' ; ')}

FICHES :
${utiles.map((f) => `### ${f.titre}${f.videos?.length ? ` (vidéos : ${f.videos.join(', ')})` : ''}\n${f.texte.trim()}`).join('\n\n')}
${autres.length ? `\nAUTRES SUJETS CONNUS (pas détaillés ici ; si la question porte dessus, invite à la reformuler avec ces mots) : ${autres.join(' ; ')}` : ''}`;
};

// ------------------------------------------------------------
// Lecture de la réponse du modèle (JSON, parfois entouré de ```json)
// ------------------------------------------------------------
const lireReponse = (brut, ctx) => {
  const texte = String(brut || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  let obj = null;
  const candidats = [texte, texte.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')];
  const debut = texte.indexOf('{'); const fin = texte.lastIndexOf('}');
  if (debut >= 0 && fin > debut) candidats.push(texte.slice(debut, fin + 1));
  for (const c of candidats) {
    try { const o = JSON.parse(c); if (o && typeof o === 'object') { obj = o; break; } } catch { /* suivant */ }
  }
  if (!obj) obj = { reponse: texte, liens: [], videos: [], trouve: true };

  const reponse = String(obj.reponse || '').trim().slice(0, 3000)
    || "Désolé, je n'ai pas compris. Pouvez-vous reformuler votre question ?";
  // Seulement des pages réelles, autorisées pour cet utilisateur ; seulement des vidéos connues
  const liens = [...new Set(Array.isArray(obj.liens) ? obj.liens.map(String) : [])]
    .map((path) => PAGES.find((p) => p.path === path))
    .filter((p) => p && pageAccessible(p, ctx))
    .slice(0, 2)
    .map((p) => ({ path: p.path, nom: p.nom }));
  const videos = [...new Set(Array.isArray(obj.videos) ? obj.videos.map(String) : [])]
    .filter((id) => VIDEOS.some((v) => v.id === id && moduleOk(ctx.modules, v.module)))
    .slice(0, 2);
  return { reponse, liens, videos, trouve: obj.trouve !== false };
};

class ErreurAssistant extends Error {
  constructor(message, status = 502, code = 'ASSISTANT_ERREUR') { super(message); this.status = status; this.code = code; }
}

/** Un appel à un modèle. Renvoie { sature:true } sur 429 pour essayer le suivant. */
const appeler = async (c, modele, messages, fetchImpl) => {
  const corps = { model: modele, messages, temperature: 0.2, max_tokens: c.maxTokens };
  if (/gpt-oss/.test(modele)) corps.reasoning_effort = 'low'; // moins de tokens de réflexion
  let res;
  try {
    res = await fetchImpl(`${c.url}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.cle}` },
      body: JSON.stringify(corps),
      signal: AbortSignal.timeout(c.delaiMs),
    });
  } catch (e) {
    throw new ErreurAssistant(e?.name === 'TimeoutError' ? "L'assistant met trop de temps à répondre. Réessayez." : "L'assistant est injoignable. Réessayez dans un instant.");
  }
  if (res.status === 429) return { sature: true };
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const err = new ErreurAssistant("L'assistant est momentanément indisponible. Réessayez plus tard.");
    err.detail = `${modele} ${res.status} ${detail.slice(0, 300)}`;
    throw err;
  }
  const data = await res.json().catch(() => null);
  const contenu = data?.choices?.[0]?.message?.content;
  if (!contenu) throw new ErreurAssistant("L'assistant n'a pas donné de réponse. Réessayez.");
  return { contenu, modele };
};

/**
 * Pose la question au modèle.
 * @param {object} p { question, historique:[{role:'user'|'assistant', texte}], page, espace, user, modules }
 */
const demander = async ({ question, erreur = '', historique = [], page, espace, user, modules }, { fetchImpl = fetch } = {}) => {
  const c = config();
  if (!estActif()) throw new ErreurAssistant("L'assistant n'est pas configuré sur ce serveur.", 503, 'ASSISTANT_INDISPONIBLE');
  const ctx = { user, modules };
  const precedente = [...historique].reverse().find((m) => m.role === 'user')?.texte || '';
  const fiches = choisirFiches({ question: `${erreur} ${question}`, precedente, page, modules, nb: c.nbFiches, erreur: !!erreur });
  const contenuQuestion = erreur
    ? `L'application m'affiche ce message : « ${erreur} ». ${question || 'Pourquoi, et que dois-je faire ?'}`
    : question;
  const messages = [
    { role: 'system', content: construireConsigne({ user, modules, page, espace, fiches }) },
    ...historique.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.texte })),
    { role: 'user', content: contenuQuestion },
  ];

  for (const modele of [c.modele, ...c.secours]) {
    const r = await appeler(c, modele, messages, fetchImpl);
    if (!r.sature) return { ...lireReponse(r.contenu, ctx), modele: r.modele };
  }
  throw new ErreurAssistant("L'assistant est très sollicité. Réessayez dans une minute.", 503, 'ASSISTANT_SATURE');
};

module.exports = { demander, estActif, construireConsigne, choisirFiches, lireReponse, pageAccessible, ErreurAssistant, config };
