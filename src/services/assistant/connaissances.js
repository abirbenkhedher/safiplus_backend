// ============================================================
// ✅ Assistant IA — base de connaissances de l'application
// ------------------------------------------------------------
// C'est le « cerveau » de l'assistant : il ne répond qu'à partir d'ici.
// À METTRE À JOUR quand une page, un bouton ou un parcours change
// (sinon l'assistant donne d'anciennes réponses).
//
//  PAGES  : pages où l'assistant peut envoyer l'utilisateur (bouton « Aller à »).
//           module : module souscrit requis ; perms : au moins une permission (vide = tous) ;
//           owner : propriétaire seulement.
//  VIDEOS : identifiants de utils/tutoriels.js (frontend) — mêmes `id`.
//  FICHES : « comment faire », en français simple, avec les vrais noms des boutons.
//           module : 'atelier' | 'commercial' | 'achats' (absent = commun).
// ============================================================

const PAGES = [
  // --- Commun ---
  { path: '/clients', nom: 'Clients', perms: ['clients'] },
  { path: '/clients?nouveau=1', nom: 'Nouveau client', perms: ['clients'] },
  { path: '/stock', nom: 'Produits / Pièces & stock', perms: ['stock', 'stock:read'] },
  { path: '/stock?nouveau=1', nom: 'Nouveau produit', perms: ['stock'] },
  { path: '/stock?onglet=operations', nom: 'Transferts / inventaire', perms: ['stock'] },
  { path: '/stock?onglet=defectueux', nom: 'Articles défectueux', perms: ['stock', 'stock:read'] },
  { path: '/stock?onglet=promotions', nom: 'Promotions (prix promo programmés)', perms: ['stock', 'stock:read'] },
  { path: '/depenses', nom: 'Dépenses', perms: ['depenses'] },
  { path: '/fin-de-journee', nom: 'Caisse', perms: ['caisse', 'clotures', 'clotures_rouvrir'] },
  { path: '/fin-de-journee?onglet=clotures', nom: 'Clôtures', perms: ['clotures', 'clotures_rouvrir'] },
  { path: '/statistiques', nom: 'Statistiques', perms: ['statistiques', 'rapports', 'rapport_commercial'] },
  { path: '/catalogue', nom: 'Catalogue', perms: ['familles', 'categories', 'objets', 'marques', 'modeles'] },
  { path: '/catalogue?onglet=types', nom: "Types d'article & qualités", perms: ['stock'] },
  { path: '/catalogue?onglet=articles', nom: "Classement des articles", perms: ['stock'] },
  { path: '/statistiques?onglet=resultat', nom: 'Résultat par activité', perms: ['statistiques'] },
  { path: '/statistiques?onglet=analyses', nom: 'Analyses des ventes', perms: ['rapport_commercial', 'rapports', 'statistiques', 'stock'] },
  { path: '/zones', nom: 'Zones', perms: ['zones', 'clients'] },
  { path: '/users', nom: 'Utilisateurs', perms: ['users'] },
  { path: '/boutiques', nom: 'Mes boutiques', owner: true },
  { path: '/parametres-atelier', nom: 'Paramètres', perms: ['parametres_atelier'] },
  { path: '/aide', nom: 'Aide & vidéos' },
  // --- Ventes (module commercial) ---
  { path: '/commerce', nom: 'Tableau de bord Vente', module: 'commercial', perms: ['rapport_commercial', 'rapports', 'ventes', 'ventes:read'] },
  { path: '/comptoir', nom: 'Vente comptoir', module: 'commercial', perms: ['comptoir', 'ventes'] },
  { path: '/ventes', nom: 'Ventes (factures & devis)', module: 'commercial', perms: ['ventes', 'ventes:read'] },
  { path: '/ventes?nouveau=FACTURE', nom: 'Nouvelle facture', module: 'commercial', perms: ['ventes'] },
  { path: '/ventes?nouveau=DEVIS', nom: 'Nouveau devis', module: 'commercial', perms: ['ventes'] },
  { path: '/reglements', nom: 'Paiements & créances', module: 'commercial', perms: ['reglements', 'ventes', 'ventes:read'] },
  { path: '/fin-de-journee?onglet=caisse', nom: 'Caisse', module: 'commercial', perms: ['caisse', 'clotures_rouvrir'] },
  { path: '/fin-de-journee?onglet=facturation', nom: 'Facturation des tickets', module: 'commercial', perms: ['ventes'] },
  { path: '/statistiques?onglet=ventes', nom: 'Statistiques des ventes', module: 'commercial', perms: ['rapport_commercial', 'rapports'] },
  // --- Atelier ---
  { path: '#nouvelle-reparation', nom: 'Nouvelle réparation', module: 'atelier', perms: ['reparations'] },
  { path: '/dashboard', nom: 'Accueil atelier', module: 'atelier', perms: ['dashboard'] },
  { path: '/reparations', nom: 'Réparations', module: 'atelier', perms: ['reparations'] },
  { path: '/ventes-occasion', nom: 'Vente occasion', module: 'atelier', perms: ['ventes_occasion', 'reparations'] },
  { path: '/pannes', nom: 'Pannes', module: 'atelier', perms: ['pannes', 'pannes:read'] },
  { path: '/statuses', nom: 'Statuts', module: 'atelier', perms: ['statuses'] },
  { path: '/remuneration', nom: 'Rémunérations', perms: ['remuneration', 'remuneration_autrui', 'remuneration_regles', 'commissions_valider', 'paiements_reparateurs'] },
  { path: '/ma-remuneration', nom: 'Ma rémunération', module: 'atelier' },
  { path: '/mon-tableau-de-bord', nom: 'Mon tableau de bord', module: 'atelier', perms: ['mon_dashboard'] },
  { path: '/statistiques?onglet=atelier', nom: 'Statistiques atelier', module: 'atelier', perms: ['statistiques', 'rapports'] },
  // --- Achats ---
  { path: '/achats', nom: 'Achats', module: 'achats', perms: ['achats', 'depenses', 'fournisseurs'] },
  { path: '/achats?onglet=fournisseurs', nom: 'Fournisseurs', module: 'achats', perms: ['fournisseurs', 'achats'] },
];

const VIDEOS = [
  { id: 'presentation-vente', titre: "L'espace Vente (présentation complète)", module: 'commercial' },
  { id: 'presentation-atelier', titre: "L'espace Atelier (présentation complète)", module: 'atelier' },
  { id: 'vente-comptant', titre: 'Vente payée comptant', module: 'commercial' },
  { id: 'vente-credit', titre: 'Vente à crédit', module: 'commercial' },
  { id: 'vente-acompte', titre: 'Vente avec acompte', module: 'commercial' },
  { id: 'retour-produit', titre: 'Retour / Échange', module: 'commercial' },
  { id: 'ajout-produit', titre: 'Ajouter un produit de vente', module: 'commercial' },
  { id: 'entree-stock', titre: 'Entrée en stock' },
  { id: 'facture-achat', titre: "Facture d'achat" },
  { id: 'page-comptoir', titre: 'La page Vente comptoir', module: 'commercial' },
  { id: 'page-ventes', titre: 'La page Ventes (factures & devis)', module: 'commercial' },
  { id: 'page-clients', titre: 'La page Clients' },
  { id: 'page-produits', titre: 'La page Produits', module: 'commercial' },
  { id: 'page-tableau-de-bord', titre: 'Le tableau de bord Vente', module: 'commercial' },
  // ✅ Vidéos citées par les fiches mais absentes ici auparavant (elles n'étaient jamais proposées)
  { id: 'vente-occasion', titre: "Vente occasion : réservation, tranches, vente", module: 'atelier' },
  { id: 'remuneration-contrats', titre: 'Rémunération : contrats des réparateurs', module: 'atelier' },
  { id: 'remuneration-regles', titre: 'Rémunération : règles de commission', module: 'atelier' },
  { id: 'remuneration-benefice', titre: 'Rémunération : commission sur le bénéfice', module: 'atelier' },
  { id: 'primes-benefice-cloture', titre: 'Primes sur bénéfice clôturé', module: 'atelier' },
];

const FICHES = [
  // ---------------- Se repérer ----------------
  { titre: "Se repérer dans l'écran", texte: `
- Menu à gauche (sur téléphone : bouton ☰ en haut à gauche).
- En haut du menu : la bascule Atelier / Commerce (visible si la société a les deux), puis le gros bouton d'action : « Vente comptoir » dans l'espace Commerce, « Nouvelle réparation » dans l'espace Atelier.
- Champ « Rechercher une page… » dans le menu (raccourci Ctrl K) : on tape le nom d'une page et Entrée.
- En haut : bouton « + Nouveau » pour créer n'importe quoi depuis n'importe quel écran (Vente comptoir, Facture, Devis, Réparation, Client, Produit).
- En haut : le choix de la boutique, les alertes (réparations en retard, stock bas), les messages d'équipe et le menu du nom. Sur téléphone, une seule cloche réunit les retards, le stock et les messages (nombre total) : la toucher pour choisir.
- Menu du nom (en haut, au bout) : briefing du matin (administrateurs), « Vidéos d'aide » de la page affichée, raccourcis clavier (ordinateur et tablette), apparence claire / sombre, langue, déconnexion.
- Espace Commerce : le menu montre Ventes (factures et devis), Clients, Produits ; toutes les autres pages sont dans la section « Plus » (à déplier).
- Espace Atelier : menu en sections (Stock & achats, Argent, Analyses, Configuration).` },
  { titre: 'Toutes les boutiques / vue globale', texte: `
Si « Toutes les boutiques » est choisi en haut, c'est une vue de consultation : on ne peut rien créer. Pour vendre, créer une réparation ou un produit, choisir d'abord une boutique dans le sélecteur de boutique en haut.` },
  { titre: "Page non visible / accès refusé", texte: `
Chaque employé voit seulement les pages autorisées par l'administrateur (Configuration → Utilisateurs → modifier l'employé → cocher les droits). Si une page manque, demander à l'administrateur. Un module non souscrit par la société (Atelier, Ventes, Achats) n'apparaît pas du tout.` },

  // ---------------- Produits & stock ----------------
  { titre: 'Ajouter un produit', texte: `
1. « Produits » (Commerce) ou « Pièces & stock » (Atelier) → « Nouveau produit » / « Nouvelle ligne » ; ou « + Nouveau » → « Produit ».
2. Remplir : Désignation (nom sur ticket et facture, obligatoire), Type (obligatoire, ex. Coque), Code-barres (facultatif, scannable), Prix d'achat TTC et Prix de vente TTC (le HT se calcule), Quantité initiale, Seuil d'alerte.
3. Enregistrer.
Astuce : au comptoir, si la recherche ne trouve rien, le bouton « Créer ce produit » permet de le créer sur place.
Le classement (type, famille…) d'un produit qui a déjà eu des mouvements de stock n'est plus modifiable.`, videos: ['ajout-produit', 'page-produits'] },
  { titre: 'Recevoir de la marchandise (entrée en stock)', texte: `
Méthode rapide : page Produits / Pièces & stock → sur la ligne du produit, bouton « Entrée en stock (quantité + prix d'achat) » → saisir Quantité, Prix d'achat HT ou TTC, Motif / fournisseur → « Valider l'entrée ». Le prix d'achat moyen est recalculé automatiquement.
Avec facture du fournisseur (module Achats) : Achats → « Nouvelle facture » → fournisseur, n° de sa facture, mode de paiement, lignes → valider : le stock et le coût moyen se mettent à jour.`, videos: ['entree-stock', 'facture-achat'] },
  { titre: 'Corriger une quantité / inventaire / transfert', texte: `
- Corriger la quantité d'un produit : page Produits / Pièces & stock → bouton « Ajuster » sur la ligne → saisir la bonne quantité → « Valider la quantité ».
- Inventaire complet ou transfert entre boutiques : page Produits / Pièces & stock → onglet « Transferts / inventaire ».
- Historique des mouvements d'un produit : bouton « Historique » sur la ligne.` },
  { titre: 'Stock bas / alertes', texte: `
Chaque produit a un « Seuil d'alerte ». Sous ce seuil, il apparaît dans la carte « En alerte » de la page Produits et dans l'alerte de stock en haut de l'écran. Pour réapprovisionner : faire une entrée en stock ou une facture d'achat.` },
  { titre: 'Changer le prix de vente', texte: `
Page Produits / Pièces & stock → modifier le produit (bouton Modifier sur la ligne) → changer « Prix de vente TTC » → enregistrer. Le prix d'achat moyen, lui, n'est pas saisi à la main : il est mis à jour par les entrées en stock et les factures d'achat.` },
  { titre: 'Qualité des pièces (LCD, OLED, batterie…)', texte: `
Une même pièce peut exister en plusieurs qualités, chacune avec son stock et son prix (ex. « LCD Apple iPhone 11 — OLED » et « … — TFT » sont deux articles).
1. Créer les qualités d'un type de pièce : Configuration → Catalogue → onglet « Types d'article » → colonne « Qualités » → bouton + → écrire le nom (OLED, TFT, Original, Adaptable…) → ✓. La croix d'une qualité la supprime (refusé si des articles l'utilisent).
   Ou directement dans la fiche de la pièce : champ « Qualité » (après « Modèle ») → bouton + « Créer une qualité pour ce type ».
2. Fiche de la pièce (Pièces & stock → « Nouvelle ligne » ou Modifier) : choisir le Type d'article, puis la « Qualité » (facultative ; la liste dépend du type).
3. Liste du stock : colonne « Qualité » et filtre « Qualité ».
4. En réparation (« Nouvelle réparation » ou « Modifier ») : section « Pièces utilisées » → choisir le type de pièce puis, sur la même ligne, la « Qualité » : chaque choix montre la quantité disponible et le prix indicatif (ex. « OLED — 3 dispo · 180 DT » ; « épuisé » si 0). S'il n'y a qu'une qualité en stock, elle est choisie toute seule. Bouton ✓ pour ajouter la pièce ; la qualité est gardée dans la réparation.
Règles : la même pièce avec la même qualité ne peut pas exister deux fois. Donner une qualité à une pièce qui n'en a pas : permis avec le droit stock ; CHANGER une qualité déjà donnée : réservé à l'administrateur (ou droit « Modifier tous les champs d'un produit »).` },
  { titre: 'Référence interne, code-barres et étiquettes', texte: `
- Chaque article a une « Référence interne » unique, donnée automatiquement : préfixe du type + numéro (ex. CHA-0045). On peut la modifier dans la fiche.
- Le préfixe se choisit dans Configuration → Catalogue → onglet « Types d'article » (colonne « Préfixe des références ») ; il ne change que les prochains articles.
- Le code-barres (« Code ») se saisit ou se scanne (douchette ou caméra du téléphone).
- Étiquettes : page Produits / Pièces & stock → cocher les articles → bouton « Étiquettes » → imprimer (code-barres, nom, référence, prix). Un article sans code-barres reçoit un code EAN-13 interne, enregistré sur sa fiche.
- La recherche trouve un article par sa référence ou son code exact en premier.` },
  { titre: 'Plusieurs boutiques : même article partout', texte: `
Un article de même référence dans plusieurs boutiques est le même produit (chaque boutique garde son stock). En modifiant un article, l'administrateur peut cocher « Appliquer aussi le nom et le classement dans les autres boutiques (même référence) ». Le bouton « Historique » d'un article montre toutes ses modifications et mouvements.` },
  { module: 'achats', titre: 'Que commander ? (propositions d\'achat)', texte: `
Achats → onglet « Que commander ? » : l'application regarde les ventes récentes (« Ventes analysées »), le stock et ce qui est déjà en commande, puis propose une quantité par article (« Calculer »). Un article en « Surstock » est à ne pas racheter. Cocher les lignes, choisir le fournisseur, puis « Créer les bons de commande » : ils sont créés en brouillon dans l'onglet « Bons de commande ».` },
  { module: 'commercial', titre: 'Facturer des tickets de caisse', texte: `
Caisse → onglet « Facturation des tickets » : regrouper des tickets de comptoir dans une facture, soit « Une facture par client sur la période », soit « Une facture par journée et boutique (client passager) », ou « Une facture pour les tickets cochés ». La facture prend le même numéro de série que les factures, mais n'est pas ajoutée au chiffre d'affaires (les tickets y sont déjà). Annuler cette facture remet les tickets « non facturés ».` },
  { titre: "Classement des articles", texte: `
Catalogue → onglet « Classement des articles » : 4 niveaux, Collection (famille centralisatrice) › Famille › Catégorie › Sous-catégorie, communs à toutes les boutiques ; un article se range à n'importe quel niveau. Indépendant des familles / catégories de l'atelier (réparations). « + Collection », « + » sur un niveau = niveau en dessous ; renommer, déplacer, archiver, supprimer (si vide). Cocher plusieurs niveaux → « Placer la sélection sous… » (ex. plusieurs catégories sous une autre famille).
Cliquer un niveau : ses articles à droite (niveaux en dessous compris). « Ajouter des articles » : rechercher (réf., code, nom), cocher, « Ajouter ». « Déplacer » (sur un article ou une sélection) : vers un autre niveau ; « Retirer » = non classé. « Articles non classés » en bas de la liste. L'administrateur range aussi les fiches de même référence des autres boutiques. Stock, prix, référence et historique ne changent pas. Aussi : fiche produit (champ « Classement ») ou liste du stock → cocher → « Classer dans… ».` },
  { module: 'commercial', titre: 'Analyses des ventes', texte: `
Statistiques → onglet « Analyses ». Palmarès : par article, collection, famille, catégorie, sous-catégorie, client, vendeur ou boutique ; tri par quantité, CA, marge ou taux ; clic sur une collection → ses familles → … → ses articles (« Voir tous les articles »). Filtres : période (jour, semaine, mois, trimestre, année), Seulement / Sauf des collections ou familles, factures ou tickets, recherche. Quantités nettes des retours.
Santé des articles (90 jours par défaut) : plus / moins vendus, plus / moins rentables, vendus à perte, stock dormant (aucune vente), faible rotation (> 90 jours de stock), à réapprovisionner (< 7 jours).
Comparer deux périodes : écarts et évolution % = (B − A) / A, par collection, famille, article, client… et le résultat (CA, marge, dépenses, bénéfice).
Graphiques, Excel (mêmes lignes que l'écran), Imprimer / PDF. Coûts, marges et valeur du stock : seulement administrateur, droits statistiques / rapports ou « Voir les marges ».` },
  { titre: 'Choisir les colonnes affichées dans un tableau', texte: `
Au-dessus des tableaux (Réparations, Stock, Clients, Vente occasion, Dépenses, Utilisateurs, Ventes, Achats, Caisse, Paiements…) : bouton « Colonnes » → cocher les colonnes à afficher, décocher celles à cacher ; le tableau change tout de suite. Les colonnes avec un cadenas (identifiant, actions) restent toujours affichées.
Le réglage est personnel (chaque employé a le sien) et gardé sur le compte : on le retrouve sur tous ses appareils. « Tout afficher (réinitialiser) » revient à l'affichage d'origine. Le bouton indique combien de colonnes sont affichées (ex. 5/9). L'export Excel garde toujours toutes les colonnes.` },
  { titre: 'Mode sombre (thème)', texte: `
En haut de l'écran : menu du compte → choix du thème clair / sombre. En mode sombre, les champs ont un fond foncé et un texte clair. Si un champ ou une liste reste illisible après une mise à jour : recharger la page (Ctrl + F5). Si le navigateur pré-remplit un champ (nom, téléphone), le texte reste lisible.` },

  // ---------------- Vendre ----------------
  { module: 'commercial', titre: 'Vendre au comptoir (vente payée)', texte: `
1. Bouton « Vente comptoir » en haut du menu (espace Commerce), ou « + Nouveau » → « Vente comptoir ».
2. Ajouter les articles : toucher un produit dans la grille, ou le chercher / scanner dans « Scanner ou rechercher ». « Ligne libre (service) » pour un service sans article en stock.
3. Client : facultatif pour une vente payée.
4. Choisir le mode de paiement (Espèces, Chèque, Virement, Carte). En espèces, saisir le montant reçu (boutons rapides comme +50, ou « Compte juste ») : la monnaie à rendre est calculée. « Paiement mixte » pour payer avec plusieurs modes.
5. « Encaisser » : le stock, la caisse et le ticket sont mis à jour en une fois (le ticket s'imprime si « Imprimer le ticket » est coché).
« Personnaliser » permet de choisir les produits affichés dans la grille. « Vider le panier » recommence.`, videos: ['vente-comptant', 'page-comptoir'] },
  { module: 'commercial', titre: 'Vendre à crédit ou avec acompte', texte: `
Au comptoir : choisir obligatoirement un client (champ client ; le bouton + crée un client sur place). Saisir le montant reçu : 0 = vente entièrement à crédit, une partie = acompte. Le « Reste à crédit » s'affiche puis « Encaisser ».
Le reste dû apparaît ensuite dans Clients → « Qui me doit » et dans Paiements & créances.`, videos: ['vente-credit', 'vente-acompte'] },
  { module: 'commercial', titre: "Encaisser un client qui doit de l'argent", texte: `
- Page Clients → carte « Qui me doit » → bouton « Encaisser » à côté du client : toutes ses factures impayées sont cochées, on saisit le montant et le mode.
- Ou Paiements & créances → onglet « Qui me doit » → « Encaisser » sur la ligne du client.
- Pour une seule facture : ouvrir la facture → « Marquer payée » (pour un ticket : « Encaisser le reste »).
- « Encaissement » (Paiements & créances) : encaissement libre, avance, plusieurs factures. « Remboursement » : rendre de l'argent à un client.
- Chèques et traites sont suivis jusqu'à l'encaissement en banque (onglet « Chèques & traites ») ; « Relevé client » donne l'historique du compte d'un client.`, videos: ['vente-credit'] },
  { module: 'commercial', titre: 'Retour / Échange client (bon ou défectueux)', texte: `
Fenêtre unique « Retour / Échange » : au comptoir (bouton, F7) ou sur un ticket / une facture (Ventes → document → « Retour / Échange » ; « Annuler le ticket » = même fenêtre tout rempli).
0. D'abord : « ✓ Bon » (remis en stock vendable, Alt+B) ou « ⚠ Défectueux » (pas en stock vendable → Stock → Défectueux, Alt+D) ; modifiable par ligne.
1. Articles rapportés : scanner (↑ ↓ Entrée). Prix repris vide = prix payé (on peut le baisser). Sans client ni n° : dernière vente de l'article dans la boutique.
2. « Le client prend un autre article ? » : vide = retour remboursé ; article scanné = échange (prix TTC modifiable).
3. Règlement calculé : « À rendre » (mode, ou crédit si client nommé) ou « Le client paie » (mode, montant reçu). Client comptoir : différence rendue obligatoirement.
F2 / Ctrl+Entrée valide (documents imprimés) ; F3, F4, F6 vont aux blocs 1, 2, 3 ; touches dans Paramètres → Raccourcis clavier.
Ex. : câble 20 DT défectueux contre câble 30 DT → le client paie 10.`, videos: ['retour-produit'] },
  { module: 'commercial', titre: 'Prix de gros (clients revendeurs)', texte: `
Prix de gros = prix plus bas réservé aux revendeurs (réparateurs, magasins, sociétés qui achètent en quantité).
1. Fiche produit (Stock → Produits → modifier) : champ « Prix de gros (revendeurs) », facultatif, par boutique (vide = pas de prix de gros).
2. Fiche client : cocher « Client revendeur (prix de gros) ».
À la vente (comptoir, factures, devis, BL) : client revendeur + article avec prix de gros → ce prix est proposé (badge GROS, prix normal barré). Promo en même temps → le plus bas des deux. Client changé dans la vente : les prix automatiques suivent ; un prix tapé à la main reste. Avoirs : jamais.
Ex. : écran vendu 120 DT, prix de gros 95 DT → un particulier paie 120, le revendeur « Phone Sfax » paie 95.` },
  { module: 'commercial', titre: 'Prix promotionnel programmé (promotion du … au …)', texte: `
Stock → onglet « Promotions » → « Programmer une promotion » (droit stock) : nom facultatif, du … au … (inclus), articles, « Nouveau prix » ou « Remise % », boutiques (toutes cochées : l'article de même référence dans chaque boutique).
Le prix de vente normal n'est JAMAIS modifié : pendant la période, la vente comptoir, les factures, devis et BL proposent le prix promo (badge PROMO, prix normal barré) ; le lendemain de la date de fin, le prix normal revient tout seul.
Règles : une seule promotion à la fois par article ; prix promo plus bas que le prix normal ; sous le coût d'achat → confirmation « vente à perte ». « Arrêter » (■) : prix normal tout de suite ; pas encore commencée → supprimée.
Une vente faite en promo garde son prix même si le document est modifié plus tard. Prix changé à la main = pas compté en promo. Avoirs : jamais de prix promo. Colonne « Vendu en promo » : quantité et montant TTC (tickets + factures).
Ex. : chargeur à 35 DT, promo 25 DT du 21/11 au 05/12 → vendu 25 DT jusqu'au 05/12, 35 DT dès le 06/12.` },
  { module: 'commercial', titre: 'Défectueux et garantie fournisseur', texte: `
Stock → onglet « Défectueux » : articles rendus défectueux ou « Défaut trouvé dans le stock » ; jamais vendables (« + N défectueux » dans la liste des produits).
Boutons : envoyer au fournisseur · remplacé (retour en stock, sans perte) · remboursé (montant TTC ; espèces = entrée en caisse ; perte = coût non remboursé) · remettre en vente · passer en perte. Traitement partiel possible.
En attente = pas de perte. La perte compte dans le coût des ventes du Commerce (Statistiques → Résultat) à la date de la décision.` },
  { module: 'commercial', titre: 'Faire une facture ou un devis', texte: `
1. Menu « Ventes », ou « + Nouveau » → « Facture » / « Devis ».
2. Choisir le client, ajouter les lignes : « Article du stock » ou ligne libre ; quantité, prix, remise.
3. Valider. Un brouillon non validé reste à finaliser (badge sur « Ventes »).
- Imprimer ou enregistrer en PDF : ouvrir le document → « Imprimer ».
- Devis : suivre avec « Accepté » / « Refusé », puis « Créer la facture » en un clic.
- La page a un onglet par type de document (factures, devis, tickets, retours) et des filtres (période, statut, paiement, recherche).
- Une facture validée ne se modifie plus : on la corrige par un retour / avoir.`, videos: ['page-ventes'] },
  { module: 'commercial', titre: 'Facture : en-tête, matricule, timbre, BL', texte: `
Configuration → Paramètres → onglet « Atelier & stock », carte « Identité de la boutique » : nom affiché (raison sociale), adresse, téléphone, email et logo (imprimés sur les tickets de réparation et les factures). Onglet « Ventes & documents » : matricule fiscal, registre de commerce, RIB, pied de page, timbre fiscal, validité des devis, délai de paiement. « Mode complet » ajoute les bons de commande et bons de livraison. Le matricule fiscal du client se saisit dans sa fiche client.` },
  { module: 'commercial', titre: 'Caisse : ouvrir, entrée/sortie, fermer', texte: `
- Ouvrir : Caisse → onglet « 1. Caisse » → « Ouvrir la caisse » (avec le fond de caisse). Aussi proposé au comptoir.
- Si le paramètre « Caisse obligatoire » est activé, on ne peut pas encaisser en espèces sans caisse ouverte.
- « Entrée » / « Sortie » : mouvement d'argent (monnaie, dépôt en banque…). Une dépense payée en espèces sort aussi de la caisse.
- « Espèces théoriques » = ce qui doit être dans le tiroir (fond + ventes − remboursements − dépenses).
- Le soir : « Fermer la caisse » → compter les espèces → l'écart s'affiche. L'historique des caisses montre les écarts.` },
  { module: 'commercial', titre: 'Tableau de bord Vente', texte: `
Menu « Tableau de bord » (espace Commerce, dans « Plus ») : ventes du jour, encaissé aujourd'hui par mode, raccourcis (vendre, facturer, encaisser un client, caisse).`, videos: ['page-tableau-de-bord', 'presentation-vente'] },

  // ---------------- Clients ----------------
  { titre: 'Ajouter ou retrouver un client', texte: `
- Ajouter : menu Clients → bouton d'ajout, ou « + Nouveau » → « Client ». Nom complet et téléphone (8 chiffres) obligatoires ; téléphone 2, email, adresse, zone facultatifs.
- Majuscule automatique au début de chaque mot du nom (« ahmed ben ali » → « Ahmed Ben Ali ») ; un ancien nom est corrigé à l'enregistrement de sa fiche.
- Pendant une vente ou une réparation : dans le champ client, bouton + pour créer, ✎ pour modifier.
- Retrouver : recherche par nom, téléphone, email ou code client. Un clic sur un client ouvre sa fiche (historique, ce qu'il doit).
- Importer / exporter la liste en Excel : boutons « Importer » et « Exporter » de la page Clients.`, videos: ['page-clients'] },

  // ---------------- Fin de journée, dépenses, stats ----------------
  { titre: 'Caisse / clôture de la journée', texte: `
Menu « Caisse » :
1. (si le module Ventes est actif) onglet « 1. Caisse » : compter les espèces puis « Fermer la caisse ».
2. Onglet « Clôtures » : « Clôturer » fige les chiffres du jour. La clôture est refusée tant qu'une caisse est ouverte. Une journée clôturée ne se modifie plus sans réouverture (droit réservé).` },
  { titre: 'Enregistrer une dépense', texte: `
Menu « Dépenses » (section Argent, ou « Plus » en Commerce) → « Nouvelle dépense » (loyer, électricité, transport…). Payée en espèces, elle sort de la caisse. La page montre le total, la TVA nette (collectée − déductible) et propose « Exporter en Excel » pour le comptable.
Type « Réparation » : « Directe — un dossier » (dépense pour une réparation précise, voir la fiche « Dépense directe ») ou « Générale » (avec une famille, ou répartie sur toutes). Filtre « Directes / Générales » dans la liste ; une dépense directe porte un badge 🔗 avec le n° du dossier.` },
  { module: 'atelier', titre: 'Dépense directe (liée à une réparation)', texte: `
À quoi ça sert : une dépense payée pour UNE réparation précise (main-d'œuvre d'un technicien externe, pièce achetée pour ce dossier, transport…) compte dans le bénéfice AVEC ce dossier, comme son prix et ses pièces.
Saisie : Dépenses → « Nouvelle dépense » → type « Réparation » → « 🔗 Directe — un dossier » → écrire ou scanner le n° de dossier (douchette ou caméra) → « Chercher » → choisir le dossier. La famille et la catégorie sont reprises du dossier. Ou directement depuis la fiche réparation : bloc « Dépenses directes du dossier » → bouton « Dépense directe ».
Plusieurs dépenses peuvent viser le même dossier ; la fiche réparation les liste avec leur total et leur situation (« Engagée (attend la livraison) », « Comptée avec le dossier », « Perte du … »).
Caisse : la dépense sort de la caisse à SA date de paiement (rien ne change pour la caisse).
Bénéfice : elle ne compte PAS dans le mois où elle est payée. Elle compte :
- dans le bénéfice NET le mois où le dossier passe en « Sortie réparée » (payé ou non) ;
- dans le NET CLÔTURÉ le mois où le dossier est livré ET entièrement payé ;
- avant la livraison : nulle part, elle apparaît en « dépenses engagées » dans le bloc « Réparés non livrés ».
Exemple : imprimante 120 DT, pièce 20 DT, technicien externe 40 DT payés en novembre ; livrée en décembre avec 80 DT payés ; solde payé en janvier → novembre : rien ; décembre : net 60 DT (120 − 20 − 40), clôturé 0 ; janvier : net clôturé 60 DT, commission 25 % = 15 DT. Jamais comptée deux fois.
La fiche réparation (« Coûts, marge et commissions ») montre « Dépenses directes du dossier » et la marge après ces dépenses ; les commissions « % du bénéfice net / net clôturé » les déduisent aussi.
Erreurs : « Dossier de réparation introuvable dans cette boutique » → le dossier est d'une autre boutique : saisir la dépense dans la boutique du dossier. « Seule une dépense Réparation se rattache à un dossier » → choisir le type Réparation. Une dépense administrative (vue « Toutes les boutiques ») ne se rattache pas à un dossier.
Pour détacher : modifier la dépense → « Générale ».` },
  { module: 'atelier', titre: 'Réparation abandonnée : perte des dépenses', texte: `
Cas : le client ne récupère jamais son appareil, mais des dépenses directes ont été payées pour ce dossier. Tant que l'appareil n'est pas livré, elles restent « engagées » (elles ne comptent dans aucun mois).
Le responsable décide : fiche réparation → bloc « Dépenses directes du dossier » → « Constater la perte » → motif obligatoire (ex. client injoignable depuis 3 mois). Il faut le droit « Annuler une opération ».
Effet : ces dépenses comptent dans le bénéfice net ET le net clôturé du MOIS DU CONSTAT (et dans les commissions sur bénéfice de ce mois) ; elles sortent des « dépenses engagées ». La ligne affiche « Perte du jj/mm/aaaa ».
Erreur de saisie ou client revenu : « Annuler la perte » (motif obligatoire) → les dépenses suivent à nouveau le dossier. Constat et annulation sont notés dans l'historique du dossier.
Refus : dossier déjà livré (« Sortie réparée » : ses dépenses comptent déjà) ; aucune dépense engagée ; mois clôturé (le rouvrir d'abord).` },
  { module: 'commercial', titre: 'Résultat par activité', texte: `
Statistiques → onglet « Résultat » : Atelier, Commerce et Global (tableau comparé ou une seule activité). Lignes : CA HT, coût des ventes, marge brute = CA HT − coût, dépenses affectées, charges communes, bénéfice net = marge − dépenses − charges communes, primes et commissions, bénéfice final = net − primes, taux de rentabilité = final / CA HT.
Atelier = réparations réalisées + vente occasion (même chiffre que le Bénéfice détaillé). Commerce = factures et tickets hors réparations moins les avoirs ; coût = CMUP figé à la vente, les retours en stock le rendent ; une vente à crédit compte tout de suite ; les achats de marchandises ne sont jamais des dépenses. Clic sur un montant du Commerce ou des charges communes = liste des opérations.
Charges communes (bouton « Charges communes », administrateur) : sans répartition (déduites seulement du global : seul le global est le bénéfice final), % fixe Atelier/Commerce, au prorata du CA ou de la marge brute. Chaque règle part d'un mois ; les mois d'avant gardent la leur (historique). Prime sur bénéfice : source « Commerce » possible.` },
  { module: 'commercial', titre: "Activité d'une dépense", texte: `
Une dépense diverse ou une facture d'achat indique l'activité qui la supporte : Atelier (consommables, sous-traitance…), Commerce (publicité, emballages, livraison, vitrine…) ou Charges communes (loyer, électricité, internet, salaires communs). Une dépense Réparation est toujours Atelier ; la vente occasion a ses propres dépenses. Le choix n'apparaît que si la société a les deux modules ; sinon tout va à l'activité unique.
La dépense est saisie une seule fois. Les dépenses Commerce ne sont pas déduites du bénéfice de l'atelier ; les charges communes le sont encore tant qu'aucune répartition entre activités n'est réglée. Les anciennes dépenses sont « Atelier ».
Changer : Dépenses → ouvrir la dépense → Activité → « Changer » (aussi sur une facture d'achat validée : stock et caisse inchangés). Chaque changement est gardé dans l'historique de la dépense (qui, quand, ancien → nouveau). Filtres de la liste : activité, catégorie, période ; le cadre « Dépenses par activité » exclut les achats de marchandises pour le stock.` },
  { module: 'atelier', titre: 'Répartition des dépenses générales', texte: `
Les dépenses sans famille ni dossier (loyer, électricité, internet…) sont réparties entre les familles dans « Bénéfice détaillé ». Trois choix pour toute la société (administrateur) : Statistiques → « Bénéfice détaillé » → note sous le tableau → lien « modifier la répartition » :
- « Au prorata du CA » (par défaut) : chaque famille porte sa part du CA réalisé ;
- « Parts égales » : partagées à égalité entre les familles qui ont des réparations sur la période ;
- « Pourcentages fixes » : un % par famille, total 100 % obligatoire (ex. GSM 70 %, Informatique 30 % : loyer 1 000 DT → 700 et 300 DT).
Le bénéfice total ne change pas : seule la part de chaque famille change. Les dépenses rattachées à une famille ou à un dossier ne sont jamais réparties. Dans une famille, ses catégories reçoivent leur part au prorata de leur CA.` },
  { module: 'atelier', titre: "Chiffre d'affaires réalisé, réparés non livrés", texte: `
CA réalisé (onglets « Bénéfices » et « Bénéfice détaillé ») = réparations passées en « Sortie réparée » pendant la période, à la date de livraison, payées ou non (crédit et paiement partiel compris). Une réparation terminée mais encore à l'atelier n'y entre pas ; une réparation non réparée non plus. Exemple : reçue le 28 octobre, livrée le 3 novembre à crédit → elle compte en novembre.
Pourquoi le CA d'un mois peut être plus bas qu'avant : l'ancien calcul comptait les réparations REÇUES dans le mois, même pas livrées ou non réparées.
Anciennes réparations sans date de livraison enregistrée : la date de clôture, sinon la date de fin de réparation, sinon la date de réception est utilisée.
CA clôturé = réparations livrées ET entièrement payées dans la période (reste 0).
Bloc « Réparés non livrés » (bas des deux onglets, situation d'aujourd'hui, pas de période) : appareils au statut « Réparé » encore à l'atelier ; CA potentiel, coûts engagés (pièces + dépenses directes déjà payées), marge potentielle, par famille et catégorie, et le nombre réparés depuis plus de 30 jours (clients à relancer). Ces montants entrent dans le CA réalisé le jour où le statut passe en « Sortie réparée ». Si un appareil a déjà été rendu au client, passer son statut en « Sortie réparée » pour qu'il sorte de ce bloc.` },
  { titre: 'Voir les chiffres / bénéfice', texte: `
Menu « Statistiques » : onglets Atelier, Ventes, et Vue globale (si « Toutes les boutiques » est choisi). Choisir la période (7, 30, 90 jours, année). Atelier : chiffre d'affaires, réparations, familles, appareils, réparateurs, « Bénéfices » et « Bénéfice détaillé » (CA réalisé = réparations livrées en « Sortie réparée » ; net, clôturé, final après primes et commissions ; bloc « Réparés non livrés »), rapports. Ventes : meilleures ventes, clients qui doivent le plus, marge.` },

  // ---------------- Atelier ----------------
  { module: 'atelier', titre: 'Créer une réparation', texte: `
1. Bouton « Nouvelle réparation » en haut du menu (espace Atelier), ou « + Nouveau » → « Réparation ».
2. Client : chercher par téléphone, code client ou code fidélité, ou en créer un.
3. Appareil : Catégorie, Objet, Marque (obligatoires), Modèle (facultatif). Une marque ou un modèle manquant peut être créé directement depuis le formulaire.
4. Pannes (au moins une ; « Ajouter une panne personnalisée » si elle n'est pas dans la liste), description du problème du client.
5. Prix, acompte éventuel, réparateur, statut.
6. « Enregistrer » (raccourci Ctrl+S). Le reçu s'imprime depuis la liste (bouton Imprimer) ; il contient un QR code de suivi pour le client.`, videos: ['presentation-atelier'] },
  { module: 'atelier', titre: "Suivre une réparation : statut, paiement, pièces, clôture", texte: `
- Changer le statut : page Réparations → cliquer sur le statut de la ligne (une note peut être demandée).
- Modifier (prix, pièces, paiement) : bouton « Modifier » de la réparation. Section Paiement pour l'acompte / le paiement ; « Pièces utilisées » pour sortir des pièces du stock.
- « Diagnostic & Imprévus » : ajouter un coût découvert pendant la réparation, avec la décision du client (Accepté / Refusé / En attente).
- Accord du client depuis son téléphone : ajouter l'imprévu avec un prix, le laisser « En attente », enregistrer, puis ouvrir la fiche de la réparation → « Demander l'accord du client » → WhatsApp, SMS ou « Copier le lien ». Le client appuie sur « J'accepte » ou « Je refuse » ; la réponse, la date et l'heure apparaissent dans la fiche, et le prix total se met à jour s'il accepte. Sa réponse ne se modifie pas ; si le texte ou le prix change, il doit répondre de nouveau. Pas de demande si l'appareil est déjà rendu, non réparé ou facturé.
- Une réparation est clôturée quand elle passe au statut de sortie « Sortie réparé » et que le reste à payer est 0.
- Réparations en retard : alerte en haut de l'écran (et rappel sonore si activé dans Paramètres).
- Recherche : n° de reçu, téléphone, client, marque… Filtres : dates, famille, statut, réparateur, zone. Export « Excel ».`, videos: ['presentation-atelier'] },
  { module: 'sms', titre: 'Envoyer un SMS au client', texte: `
Dans le formulaire de la réparation (« Nouvelle réparation » ou « Modifier »), cocher « 📱 Envoyer un SMS au client » puis « Enregistrer » : le SMS part à l'enregistrement, au numéro de téléphone du client (8 chiffres valides).
Les SMS partent du téléphone SMS de la boutique : « SMS en cours d'envoi » = il part dans quelques secondes (téléphone allumé et connecté). Le résultat (envoyé / échoué) apparaît dans l'historique de la réparation.
Si « Aucun téléphone SMS lié à cette boutique » s'affiche : contacter le support Safiteck.
Si « SMS non envoyé » ou « SMS échoué » s'affiche, la réparation est quand même enregistrée : vérifier le numéro du client.` },
  { module: 'atelier', titre: "Vente occasion (téléphones et PC d'occasion)", texte: `
Menu « Vente occasion » (sous Réparations) → « Nouvelle vente occasion » : client, catégorie (GSM occasion ou Informatique occasion : l'objet se remplit tout seul), marque, modèle, IMEI (écrire ou scanner), état en un clic (« + Ajouter » crée un nouvel état), prix, acompte. Tout tient sur un seul écran ; si la fenêtre est fermée avant d'enregistrer, la saisie revient (« Brouillon récupéré », bouton Effacer).
Statut « Réservé » : l'appareil reste au magasin, le client paie le reste en tranches ; chaque tranche a sa date d'échéance : choisir le nombre de tranches (1, 2, 3, 4, 6…) et la date de la 1re échéance, les tranches mensuelles sont calculées toutes seules (« Modifier les dates ou les montants » pour les changer à la main). Statut « Vendu » : le client a pris l'appareil.
Bouton « Encaisser » (main avec pièce) : paiement d'une tranche ; les espèces entrent dans la caisse. Quand tout est payé, cocher « passer en Vendu » ou utiliser le bouton « Remettre l'appareil ».
Annuler une vente VENDUE qui comptait déjà dans une prime sur bénéfice validée (vente occasion, bénéfice total, ou sélection qui la contient, sur la période de la prime) : après l'annulation, un message orange nomme chaque prime (collaborateur, montant, libellé). Les primes ne sont pas corrigées toutes seules (elles peuvent être payées) : Rémunérations → « Historique » → annuler la prime puis la recalculer si besoin. Une réservation annulée ne déclenche aucun message.
À la date d'échéance d'une tranche non payée, une popup avec sonnerie s'affiche une seule fois pour chaque personne ; on les retrouve avec le filtre « Paiement » → « Échéance dépassée » (et la carte « Échéances dépassées » en haut).
Annuler : motif obligatoire et montant rendu au client (0 = acompte gardé). Imprimer : bon de réservation / de vente avec l'échéancier.`, videos: ['vente-occasion'] },
  { module: 'atelier', titre: "Acheter un appareil d'occasion (Pièces & stock)", texte: `
Pièces & stock → onglet « 📱 Appareils d'occasion » → « Acheter un appareil d'occasion » (ou « Nouveau » → « Achat appareil occasion ») : catégorie, marque, modèle, IMEI, état, prix d'achat, vendeur, paiement.
Crayon = fiche de l'appareil : modifier, ajouter un frais (pièce montée ou réparation payée, ajouté au coût), annuler l'achat.
Vente : « Vente occasion » → Nouvelle vente → « Appareil en stock » : coût exact (achat + frais), vraie marge ; obligatoire en stock « détaillé ».`, videos: ['vente-occasion'] },
  { module: 'atelier', titre: 'Vente occasion : liste, filtres, dates', texte: `
La page « Vente occasion » fonctionne comme la liste des réparations :
- Cartes en haut : Total affiché, Réservés, Vendus, Reste à encaisser, Échéances dépassées.
- Filtres, section « Périodes » : « Créée — Du / Au » (date de création de la vente) et « Remise — Du / Au » (date où le client a pris l'appareil) ; bouton « Effacer les dates ».
- Section « Critères » (choix multiples) : Statut (Réservé, Vendu, Annulé), Paiement (Échéance dépassée, Reste à payer, Soldé), Catégorie, Marque ; bouton « Effacer les filtres ».
- Sur téléphone : boutons « Période » et « Filtres » pour déplier les filtres.
- Barre de recherche : client, téléphone, n°, IMEI, état.
- Tableau : colonnes triables (clic sur le titre), colonne « Date » (création, et « remis le … »), pagination ; un clic sur une ligne ouvre le détail de la vente.
Anciennes ventes d'occasion saisies avant comme des réparations (catégorie « VENTE GSM OCCASION » / « VENTE PC OCCASION ») : elles peuvent être transférées dans Vente occasion par le support Safiteck. Elles gardent leurs dates d'origine, leurs paiements, et l'ancien numéro s'affiche sous le nouveau (« ex R… ») ; l'ancien dossier disparaît alors de la liste des réparations. La caisse ne change pas.`, videos: ['vente-occasion'] },
  { module: 'atelier', titre: 'Facturer des réparations', texte: `
Avec le module Ventes : Ventes → « Facturer des réparations » → choisir les réparations terminées du client. Les paiements de la facture sont reportés sur les réparations.` },
  { module: 'atelier', titre: 'Statuts, pannes, catalogue des appareils', texte: `
- Statuts (Configuration → Statuts) : « Nouveau statut » (couleur, ordre) ; « Définir » choisit le statut par défaut des nouvelles réparations.
- Pannes (Configuration → Pannes) : « Nouvelle panne » ; elles sont proposées dans chaque réparation.
- Catalogue (Configuration → Catalogue) : onglets dans l'ordre 1. Familles → 2. Catégories → 3. Objets → 4. Marques → 5. Modèles.` },
  { module: 'atelier', titre: 'Rémunération des réparateurs', texte: `
Menu « Rémunérations » (section Argent), onglets :
- « Soldes » : pour chaque réparateur, Salaires, Commissions validées, À valider, Primes / ajust., Gains bruts, Avances, Paiements et « Solde dû (cumul) » = ce qu'il reste à lui payer.
- « Commissions » : choisir le « Mois de référence » (ex. novembre 2026), puis « Calculer novembre 2026 » calcule les commissions de ce mois selon les règles et « Valider novembre 2026 » les rend dues. On peut calculer un mois passé n'importe quand : les commissions comptent dans CE mois.
- « Règles » : « Nouvelle règle » (pourcentage, montant fixe par unité, forfait par intervention ou barème ; sur une ou plusieurs familles / catégories, un type d'article ou une panne ; base prix du dossier, main-d'œuvre, marge, bénéfice net…).
- « Contrats » : « Nouveau contrat » = salaire fixe, commission ou les deux (mixte) ; « Terminer le contrat » avec une date de fin.
- « Primes / ajustements » : « Prime sur bénéfice » (calculée sur le bénéfice) ou « Prime / ajustement » (montant saisi à la main, avec un libellé obligatoire et un « Mois de référence » = le mois dont le bénéfice est réduit ; un ajustement peut être négatif).
- « Avances & paiements » : « Avance / paiement » = argent remis au réparateur (espèces, chèque, virement, carte). Le paiement est daté du jour où on paie ; il ne change pas le bénéfice des statistiques (la prime / commission est déjà déduite de son mois) et n'est pas enregistré dans la caisse.
- « Historique » : toutes les commissions et primes, filtrées par année, mois de référence, collaborateur et statut (Calculée, Validée, Payée, Annulée).
Un employé voit la sienne dans « Ma rémunération » et ses chiffres dans « Mon tableau de bord ».`, videos: ['remuneration-contrats', 'remuneration-regles', 'remuneration-benefice'] },
  { module: 'atelier', titre: 'Annuler une prime, un ajustement ou un salaire', texte: `
Supprimer une PRIME (erreur, prime en double) : bouton rouge 🗑️ « Supprimer la prime » (onglet « Primes / ajustements » ou « Historique ») → confirmer → motif. La prime et son annulation éventuelle disparaissent des primes, des soldes et des statistiques ; la suppression est gardée dans le journal. Impossible sur une ligne « Contre-écriture » seule (supprimer la prime d'origine) ou si le mois est clôturé. Une prime déjà payée supprimée → le montant est à retenir sur le prochain paiement.
Un ajustement ou un salaire ne se supprime pas. Pour annuler une prime, un ajustement ou un salaire en gardant la trace : Rémunérations → onglet « Primes / ajustements » → bouton rouge « Contre-écriture » (⊘) sur la ligne → écrire le motif (ex. « Date incorrecte », « Erreur de montant ») → valider.
Cela crée une 2e ligne du même montant en NÉGATIF (libellé « Contre-écriture : motif », badge gris « Contre-écriture »), saisie aujourd'hui mais rattachée au MÊME mois de référence que la prime. Les deux lignes s'annulent : le total du réparateur revient à 0 pour cette prime, et le bénéfice de ce mois est rétabli dans les statistiques.
Exemple : prime +195 DT le 10/12, contre-écriture −195 DT le 11/12 → total 0. Si on refait la bonne prime (+195), le total devient 195 : c'est normal de voir 3 lignes.
À savoir :
- Chaque ligne ne s'annule qu'UNE fois. La ligne d'origine reste affichée après l'annulation : ne pas recliquer dessus, sinon le message « Écriture déjà annulée » apparaît (rien n'est cassé).
- Pour savoir ce qui reste vraiment : additionner les montants des lignes du réparateur, ou regarder l'onglet « Soldes » (colonne Primes / ajust.).
- La contre-écriture tombe dans le mois de référence de la prime (ex. prime de novembre annulée en décembre → corrigée dans novembre). Si ce mois est clôturé, il faut d'abord le rouvrir (Caisse → Clôtures → Rouvrir).
- Si la prime était déjà payée, le réparateur doit ce montant : son « Solde dû » baisse (à retenir sur le prochain paiement).
- Pour corriger une prime : contre-écriture, puis nouvelle prime correcte. On peut aussi annuler depuis l'onglet « Historique ».` },
  { module: 'atelier', titre: 'Prime sur bénéfice (familles, Commerce)', texte: `
À quoi ça sert : donner à n'importe quelle date une prime calculée sur le bénéfice réellement gagné, sans attendre la fin du mois.
Où : Rémunérations → onglet « Primes / ajustements » → bouton vert « Prime sur bénéfice » (permission « valider les commissions »).
Étapes :
1) « Bénéfice de » : une famille (Informatique, GSM…), « Vente occasion (toute) » ou une catégorie occasion (ex. VENTE PC OCCASION), « Bénéfice total (atelier + occasion) », ou « Plusieurs familles / catégories… » (cocher les familles et catégories voulues).
2) Période « Du » / « Au » : par défaut le 1er du mois, ou le lendemain de la dernière prime sur la même source. La prime est déduite du bénéfice du mois de la date « Au » (la fenêtre l'écrit : « La prime sera déduite du bénéfice de novembre 2026 »), même si on la donne plus tard.
3) « Calculé sur : » « Bénéfice net clôturé » (réparations sorties réparées ET payées dans la période, appareils d'occasion vendus) ou « Bénéfice net » (réparations sorties réparées dans la période, payées ou non).
4) Le bénéfice final s'affiche tout de suite (après pièces, charges, commissions et primes déjà données), avec le nombre de réparations / appareils vendus.
5) Cocher les bénéficiaires (un, plusieurs ou « Tous »).
6) « Calcul » : « % pour chacun », « % partagé » (le % est divisé entre eux), « Montant fixe chacun », « Par unité, pour chacun » ou « Par unité, partagé » (montant × nombre de réparations / appareils vendus).
7) « Total des primes » et « Bénéfice restant » s'affichent ; bouton « Donner la prime ».
Exemple : bénéfice VENTE PC OCCASION 780 DT, 25 % pour chacun, Rayen et Atef → 195 DT chacun, total 390 DT, il reste 390 DT.
Règles : bénéfice nul ou négatif → prime impossible (« Pas de bénéfice sur cette période : prime impossible »). Primes plus grandes que le bénéfice → avertissement, mais possible. Une ligne de prime par personne, saisie aujourd'hui, rattachée au mois de la date « Au » et validée tout de suite. Une erreur → bouton rouge « Contre-écriture » puis refaire la prime.
Statistiques : les primes sont retirées du bénéfice de leur source (colonne « Primes et commissions » de Bénéfice détaillé ; prime sur le total ou prime ordinaire → ligne « Primes sur bénéfice total »). Les salaires ne sont pas retirés. Une prime annulée par contre-écriture n'est plus retirée.`, videos: ['primes-benefice-cloture'] },
  { titre: 'Commissions Commerce', texte: `
Rémunérations → « Règles » → « Nouvelle règle » : un seul système pour l'Atelier et le Commerce.
- « Activité » : Atelier uniquement, Commerce uniquement, ou Atelier et Commerce (les deux sont additionnés, la commission garde la part de chaque activité ; elle n'est comptée qu'une fois dans le résultat global).
- Périmètre : familles / catégories / panne (Atelier) ; collections, familles, catégories, sous-catégories d'articles et articles précis (Commerce ; vide = toutes les ventes).
- « Qui touche ? » : chacun sur ses propres opérations (commercial = ses ventes, technicien = ses réparations), chaque caissier sur les ventes enregistrées à son nom, les personnes choisies (chacune sur tout le périmètre), ou une équipe (une commission partagée à parts égales ou en %, total 100 %).
- Calcul : % du chiffre d'affaires réalisé ou clôturé (HT ou TTC), % de la marge brute (ou clôturée), % du bénéfice net (ou clôturé) avant commissions, montant fixe par article vendu, par vente ou par intervention (opérations réalisées ou intégralement réglées), prime fixe par mois.
- Commerce, bénéfice net : « Charges du Commerce » = aucune répartition (base = marge après charges directes, pas un bénéfice complet), au prorata du CA ou de la marge.
- « Cumulable » : la règle s'ajoute aux autres. Sinon, la plus précise s'applique ; une double commission non prévue est refusée (message avec les règles en conflit) ; le bandeau « Règles qui se chevauchent » les liste.
Commercial ≠ caissier : chaque vente a un « Commercial » (par défaut celui qui saisit ; au comptoir « Commercial (vendeur) » ; modifiable sur la fiche, même validée).
Calcul : « Commissions » → mois de référence → « Calculer » (une commission par règle et par personne et par mois). Clôturé = ventes entièrement réglées dans le mois. Un retour, un avoir ou un règlement annulé après validation donne une ligne « Régularisation » dans le même mois (jamais de double calcul).
Exemples : 1 % des Téléphones sur 20 000 DT = 200 DT ; 5 % de 4 000 DT de marge = 200 DT ; 3 DT × 40 smartphones = 120 DT ; mixte 10 % de (2 000 Atelier + 1 500 Commerce) = 350 DT.
Primes : « Prime / ajustement » → nature (exceptionnelle, rendement, mensuelle, objectif commercial, autre), motif, activité (Atelier ou Commerce), mois de référence. Statistiques → « Résultat » : primes et commissions à part des dépenses, bénéfice final = bénéfice net − primes et commissions, vues Atelier, Commerce et Global. Historique : filtre et colonne « Activité ».` },
  { module: 'atelier', titre: 'Commissions : mois, historique, corrections', texte: `
Mois de référence : une commission ou une prime appartient au mois qu'elle concerne, pas au jour du calcul.
Exemple : le 5 décembre, on calcule les commissions de NOVEMBRE (Rémunérations → « Commissions » → Mois de référence = novembre 2026 → « Calculer novembre 2026 »). Bénéfice net clôturé de novembre 4 000 DT, commission 25 % = 1 000 DT. Dans les statistiques de NOVEMBRE : bénéfice net clôturé 4 000, primes et commissions 1 000, bénéfice final clôturé 3 000. Décembre ne change pas. Le paiement fait en décembre est seulement un mouvement d'argent (Avances & paiements).
Une prime sur bénéfice compte dans le mois de sa date « Au » ; une prime manuelle dans son « Mois de référence ».
Historique (Rémunérations → onglet « Historique ») : collaborateur, mois de référence, date du calcul, objet, « Familles / catégories » (familles et catégories visées par la règle ou « Toutes » ; « Famille › Catégorie » du dossier pour une commission de réparation ; « Vente occasion », « Bénéfice total » ou la sélection pour une prime), base de calcul, taux ou montant fixe, montant, date de validation, date de paiement, statut (Calculée, Validée, Payée, Annulée ; « Annulation » = la ligne négative). Filtres : année, mois, collaborateur, statut. « Payée » : les paiements du collaborateur couvrent ce qu'on lui doit, du mois le plus ancien au plus récent.
Corrections (boutons sur la ligne de l'Historique) :
- ✏️ Modifier : seulement une commission « Calculée » (pas encore validée) ; nouveau montant + motif ; un nouveau calcul ne l'écrase plus.
- 📅 Changer le mois : seulement une commission SUR BÉNÉFICE « Calculée », calculée sur le mauvais mois → choisir le bon mois + motif : le calcul du mauvais mois est retiré, le bon mois est calculé, le changement est noté au journal. Refusé pour une commission de dossier (elle suit la date de clôture du dossier), une commission validée (l'annuler) ou le même mois. Si on relance plus tard le calcul de l'ancien mois, sa vraie commission revient : c'est normal.
- 🗑️ Supprimer : seulement une commission « Calculée » (ni validée, ni payée) ; tracée dans le journal ; elle sera recalculée au prochain « Calculer » si sa source est toujours valable (corriger d'abord la règle).
- ⊘ Annuler : une commission ou prime « Validée » ou « Payée » → ligne négative dans son mois de référence ; une commission annulée n'est plus jamais recalculée (pas de double calcul). Déjà payée → « X DT à retenir sur le prochain paiement ».
Les statistiques du mois concerné se mettent à jour toutes seules. Mois clôturé (clôture mensuelle) : rien ne change tant qu'on ne l'a pas rouvert (« Le mois 2026-11 est clôturé : rouvrez-le… »). Les clôtures de caisse d'une journée ne bloquent pas les commissions.` },
  { module: 'atelier', titre: 'Bénéfice détaillé : net, clôturé, final', texte: `
Statistiques → onglet « Bénéfice détaillé » : une ligne par famille / catégorie, plus « VENTE OCCASION » (GSM et PC séparés) et « Primes sur bénéfice total ».
- « Marge directe » = CA HT − « Coût pièces ».
- « Bénéfice net » = marge directe − « Charges hors commissions » (dépenses).
- « Net clôturé » = même calcul mais seulement sur les réparations clôturées (sorties réparées ET payées) dans la période, avec les seules dépenses imputables : charges de la famille × CA clôturé ÷ CA réalisé (ex. 2 000 DT de charges, 8 000 DT clôturés sur 10 000 DT réalisés → 1 600 DT). Une famille sans aucune clôture n'a pas de dépense imputée au clôturé.
- « Réparés non livrés » = appareils au statut « Réparé » encore à l'atelier : CA potentiel, coûts engagés (pièces + dépenses directes), marge potentielle (hors CA réalisé).
- Les dépenses directes d'un dossier comptent avec le dossier (livraison → net ; payé en entier → net clôturé) ; une perte constatée compte au mois du constat. Les dépenses générales sont réparties selon le choix « modifier la répartition » (prorata du CA, parts égales ou % fixes).
- « Primes et commissions » = commissions des réparateurs + primes sur bénéfice de la période.
- « Bénéfice final » = bénéfice net − primes et commissions ; « Final clôturé » = la même chose sur le clôturé. C'est sur ce montant que se calcule une nouvelle prime sur bénéfice.
Les colonnes « Taux » donnent le % du CA. Le bouton « Colonnes » permet de cacher les colonnes inutiles.` },
  { titre: 'Filtres gardés quand on change de page', texte: `
Sur les listes (Réparations, Vente occasion, Stock, Dépenses, Statistiques…), les filtres et la période choisis restent en place quand on va sur une autre page puis qu'on revient. Ils s'effacent avec le bouton « Effacer les filtres » / « Effacer les dates », en rechargeant la page, ou à la déconnexion.` },

  // ---------------- Achats ----------------
  { module: 'achats', titre: 'Achats et fournisseurs', texte: `
Menu « Achats » : onglet « Commandes & factures d'achat » (« Nouvelle facture » : fournisseur, n° de sa facture, mode de paiement, lignes avec article, quantité, prix, remise ; les factures en brouillon sont à valider ; pièces jointes possibles) et onglet « Fournisseurs ». Les bons de commande fournisseur sont dans la même page.`, videos: ['facture-achat'] },

  // ---------------- Cahier V1.9 : comptes clients / fournisseurs (2026-12-21) ----------------
  { titre: 'Qté vendue des articles', texte: `
Produits / Pièces & stock : la colonne « Qté vendue » montre combien de pièces de chaque article ont été vendues sur la période choisie (filtre de dates en haut). Les retours sont déduits. Avec « Toutes les boutiques », la quantité additionne les boutiques autorisées.` },
  { titre: "Fiche article multi-boutiques", texte: `
Double-cliquez sur un article (ou bouton 👁) pour ouvrir sa fiche : stock, prix d'achat moyen et prix de vente dans chaque boutique (même référence), puis l'historique complet en onglets : ventes, achats, mouvements de stock (avec le coût moyen après chaque entrée), transferts, retours, changements de prix. Choisissez une boutique ou « Toutes ».` },
  { module: 'commercial', titre: 'Compte client, reste à payer', texte: `
Dans la liste Clients, la colonne « Reste à payer » est le crédit libre du client : ce qu'il doit encore, moins ce qui est couvert par des traites ou chèques pas encore encaissés. Filtres : clients qui doivent, avec titres en attente. Double-cliquez sur un client → « Compte client » : onglets Documents, Règlements, Échéances (traites/chèques), Relevé (solde au fil des opérations) et Articles achetés. Boutons rapides : Encaisser, Nouvelle vente, Imprimer le relevé (PDF) ou Excel, sur une période. Le sélecteur de boutique montre le compte d'une boutique, ou de toutes avec un tableau par boutique.` },
  { module: 'commercial', titre: 'Traites/chèques clients', texte: `
Un règlement par traite ou chèque reste « en attente » jusqu'à son encaissement. Paiements & créances → onglet « Chèques & traites » : pour chaque titre, « Remettre à la banque », « Encaissé », « Rejeté » (motif ; la somme redevient due par le client) ou « Remplacer » (nouveau titre ou espèces à la place d'un titre rejeté). Le relevé du client suit chaque étape. Paramètres atelier → « Compter les traites/chèques en attente dans la limite de crédit » décide si un titre non encaissé occupe encore la limite de crédit du vendeur.` },
  { module: 'commercial', titre: 'Échéances clients', texte: `
Paiements & créances → onglet « Échéances » : la liste des traites et chèques clients par date d'échéance, avec la boutique, le client, la banque et l'état ; filtres période, boutique, état ; totaux ; export Excel. Sert à préparer les remises en banque.` },
  { module: 'achats', titre: 'Compte fournisseur', texte: `
Achats → Fournisseurs : la colonne « Reste à payer » montre ce que vous devez à chaque fournisseur (factures non réglées, moins les avances) ; filtres et totaux en bas. Double-cliquez sur un fournisseur (ou 👁) → son compte : factures, règlements, traites/chèques émis, relevé avec solde progressif, imprimable en PDF ou Excel sur une période. Bouton « Payer » : un ou plusieurs factures à la fois, ou une avance sans facture.` },
  { module: 'achats', titre: 'Traites/chèques fournisseurs', texte: `
Un paiement fournisseur par traite ou chèque a un état : émis (pas encore remis au fournisseur, case « pas encore remis »), remis (par défaut), débité (l'argent est sorti de la banque), rejeté (la somme redevient due) ou remplacé. Achats → onglet « Traites & chèques émis » pour faire avancer chaque titre ; onglet « Échéances fournisseurs » pour voir ce qui sera débité et quand (filtres, totaux, Excel). Saisissez la banque, le compte bancaire, la date d'émission et l'échéance.` },
  { module: 'achats', titre: "Acompte sur facture d'achat", texte: `
Dans la facture d'achat, mode de paiement « À crédit » : tout reste dû au fournisseur. Pour payer une partie tout de suite, remplissez le cadre « Acompte / règlement » (montant, mode, référence, banque, échéance) : à la validation, ce règlement est enregistré et affecté à la facture, le reste apparaît dans « Reste à payer ». Mode « Traite » ou « Chèque » avec un fournisseur : la facture est payée par ce titre, qui suit son cycle (remis → débité) dans « Traites & chèques émis ». L'acompte ne peut pas dépasser le total.` },
  { titre: 'Ancien solde (dette sans facture)', texte: `
Dans le compte d'un client (fiche client → Compte du client) ou d'un fournisseur (Achats → Fournisseurs, double-clic), le bouton « Ancien solde » reprend un montant dû d'avant SAFITECK ou un crédit sans facture enregistrée : type (Solde d'ouverture, Crédit sans facture, Régularisation réservée à l'administrateur, qui augmente ou diminue), date d'origine, montant, motif obligatoire, observation, boutique, échéance et référence externe facultatives. Il s'ajoute au « Reste à payer », au relevé et aux échéances, sans vente, achat, stock, dépense, chiffre d'affaires ni bénéfice. Pour le payer : onglet « Anciens soldes » → bouton « Régler » (espèces, virement, chèque, traite ; en plusieurs fois ; un chèque rejeté remet le montant à payer). Il se règle depuis la boutique où il a été saisi. « Annuler » (avec motif) est possible seulement sans règlement.` },
  { titre: 'Liste retrouvée au retour ; bouton Consulter sur téléphone', texte: `
En revenant sur une liste (articles, clients, fournisseurs, échéances, traites…), on retrouve le tri, la page, le nombre de lignes par page et la position dans la page, avec les filtres, la recherche et les colonnes choisies. Tout s'efface avec « Effacer les filtres », en rechargeant la page (F5) ou à la déconnexion. Sur téléphone / tablette (pas de double-clic) : bouton 👁 « Consulter » au début de la ligne pour ouvrir la fiche article, le compte, le document ou l'historique. Annuler un paiement fournisseur ou un ancien solde demande le droit « Annuler une opération » (operations_annuler), comme un règlement client.` },
  // ---------------- Nouveautés précédentes (retirées du message d'accueil) ----------------
  { module: 'atelier', titre: 'Description sur le suivi QR', texte: `
Quand une réparation est « en cours » depuis plus de 48 h ou au statut « non réparé », la page de suivi ouverte avec le QR code du ticket affiche au client la « Description du problème » du dossier (Modifier la réparation → « Description du problème du client »). Le client peut toucher « Écouter la description » pour l'entendre, avec la voix de son téléphone (français ou arabe selon le texte) ; le bouton n'apparaît pas si son navigateur ne sait pas lire à voix haute. Les observations ne sont jamais montrées au client.` },
  { titre: "Ajouter ici (autre boutique)", texte: `
Produits → « Stock des boutiques » → « Ajouter ici » dans la colonne de votre boutique : le formulaire « Nouveau produit » s'ouvre rempli (même référence, nom, classement, TVA, prix). Saisissez votre quantité. Aucun transfert : l'autre boutique ne bouge pas. En tapant une référence qui existe ailleurs, « Reprendre sa fiche » fait la même chose. À la création d'un produit, les boutiques sont toutes cochées et on peut saisir la quantité de chacune.` },
  { titre: 'Pagination', texte: `
Sous chaque tableau : « Lignes par page » (20, 50, 100 ou Tous) et flèches pour changer de page (« 1-20 sur 80 »).` },
  { module: 'achats', titre: 'Référence fournisseur, GOV/STE', texte: `
Chaque fournisseur a une référence (001, 002…) en première colonne, utilisable dans la recherche ; un nouveau fournisseur reçoit la suivante (plus grande + 1), modifiable mais unique. Les clients gouvernementaux (code GOV…) et sociétés (STE…) peuvent être enregistrés sans téléphone.` },
  { titre: 'Bon de transfert', texte: `
Stock → onglet « Transferts / inventaire » → « Bon de transfert » : choisissez « De » (départ) et « Vers » (arrivée), ajoutez les articles (chaque scan = +1), validez une fois. On peut aussi récupérer du stock d'une autre boutique (De = l'autre, Vers = la vôtre). Il faut avoir accès aux deux boutiques. Chaque bon a un numéro TR-AAAA-NNNN, visible dans l'historique et imprimable.` },
  { titre: 'Limite crédit employé', texte: `
Utilisateurs → Modifier → limite de crédit : le maximum que les clients d'un employé peuvent lui devoir (vide = pas de limite). Compte : sortie de réparation, vente comptoir ou remise d'occasion avec un reste à payer. Quand un client paie, la limite se libère. Au-delà, l'opération est bloquée ; l'administrateur reçoit une alerte une fois ; l'employé voit sa marge restante sur son tableau de bord. Les administrateurs ne sont jamais limités.` },
  { module: 'atelier', titre: 'Tranches occasion', texte: `
Vente occasion → ✏️ Modifier : chaque tranche non payée a « Encaisser » (montant proposé = reste de la tranche). Pour diviser une échéance, baissez son montant : la différence passe sur la tranche suivante (ou une nouvelle tranche un mois après).` },
  { titre: 'Relance clients (clients perdus)', texte: `
Réservé aux administrateurs : page Clients, onglet « Relance clients » (l'ancienne adresse /relances ouvre cet onglet). Trois cas : client perdu (au moins 3 visites en 2 ans, absent depuis plus de 2,5 fois son rythme habituel et au moins 60 jours), contrôle batterie (batterie changée il y a 12 à 24 mois), protection d'écran (écran réparé il y a 15 jours à 6 mois, sans verre trempé ni protection acheté depuis). Une visite = une vente ou une réception de réparation. Ne sont jamais proposés : un client dont l'appareil est encore à l'atelier, le client comptoir, un client sans numéro valide. Chaque carte a un message prêt et modifiable, puis « Envoyer le SMS » (si l'option SMS est active), « WhatsApp », « Appeler » ou « Écarter ». Relancé = plus proposé pendant 60 jours ; écarté = 6 mois ; case « Afficher les relancés et écartés » pour les revoir. « Revenus après relance » = clients revenus dans les 30 jours après la relance (relances des 90 derniers jours). Rien n'est envoyé automatiquement.` },
  { titre: 'Organisation des achats : destination, pièces pour une réparation, appareils d’occasion', texte: `
Usage d'un article : produit de vente (vendu tel quel), pièce atelier (montée en réparation), mixte (les deux), appareil d'occasion (un par appareil). Dans un bon de commande, un bon de livraison ou une facture d'achat : chaque article de la liste porte un badge Vente / Atelier / Mixte ; le menu « Articles : tous / produits de vente / pièces atelier » sous la grille filtre la liste ; les appareils d'occasion ne sont jamais proposés (ils s'achètent un par un : Achats → onglet « Appareils d'occasion » → « Acheter un appareil », ou Pièces & stock). Création rapide d'un article pendant la saisie : choisir sa destination (produit de vente, pièce atelier, les deux). Champ « Destination » du document (facultatif : non précisée, produits de vente, pièces atelier, vente et atelier) : filtre les articles proposés ; reprise du bon de commande par ses bons de livraison et par la facture ; facture créée depuis plusieurs bons de livraison = leur destination commune (vente + atelier = mixte). Liste des factures d'achat : colonne et filtre « Destination » (choisie, sinon déduite des articles, marquée *), cartes « Produits de vente (HT) », « Pièces atelier (HT) », « Articles mixtes (HT) », « Lignes libres (HT) » = coût HT des lignes des factures finalisées de la période, selon l'usage de chaque article. Onglet Achats → « Appareils d'occasion » : appareils achetés aux particuliers par période d'achat (vendeur, IMEI, prix payé, frais, coût, statut en stock / vendu / annulé), fiche pour frais, modification ou annulation. Pièce commandée pour une réparation : dans un bon de commande, champ « Pour la réparation n° » sous l'article (n° d'un dossier de la même boutique, sinon refus). La fiche de la réparation affiche « Pièces commandées au fournisseur » : bon en préparation (brouillon), commandée, arrivée en partie, arrivée (bon de livraison reçu, ou facture validée faite directement depuis le bon de commande), avec le fournisseur, le n° du bon et la date d'arrivée.` },
  { titre: 'Comptoir et filtres clients', texte: `
Vente comptoir : dans le panier, chaque ligne montre la référence du produit avant sa désignation (« Réf. 1024 · Chargeur 20W »), aussi dans la liste de recherche et sur les tuiles ; puis le prix (titre « Prix »), la quantité avec − et + (titre « Qté »), la remise (titre « Remise % ») et le total. Le ticket imprimé ne change pas. Liste des clients : les filtres « Paiement » (entièrement payés, aucun paiement, partiellement payés) et « Compte » (crédit libre positif ou nul, soldé, traite ou chèque à encaisser, en retard, avance) acceptent plusieurs choix à la fois = clients de l'un OU de l'autre ; case de recherche dans le filtre ; la croix efface. Les autres filtres (réparations, top clients, montant, tri) gardent un seul choix.` },
  { titre: 'Dictée vocale (micro) dans la fiche de réparation', texte: `
Fiche de réparation (ajout ou modification) : bouton micro à côté de la note interne, de la description du problème et de chaque observation. Appuyer, parler, le texte s'écrit ; appuyer encore (carré rouge) pour arrêter. Le texte dicté s'ajoute après le texte déjà écrit, avec une majuscule en début de phrase, et reste modifiable avant d'enregistrer. Ponctuation dite : « virgule », « point final », « point d'interrogation », « point d'exclamation », « à la ligne ». Bouton FR / ع : langue de la dictée (français, ou arabe de Tunisie écrit en lettres arabes), retenue sur ce poste. La derja est comprise moyennement et s'écrit en lettres arabes, jamais en lettres latines (« barcha », « 3ich ») ; les mots français mélangés passent mal en mode ع : pour une note technique, le mode FR marche mieux. Fonctionne sur Chrome, Edge et Chrome Android, avec internet (le son est transcrit par Google ou Microsoft) ; absent sur Firefox. Micro refusé : autoriser le micro pour le site (cadenas de la barre d'adresse). Le site doit être en https.` },
  { titre: 'Recherche qui tolère les fautes (fautes de frappe, derja)', texte: `
Quand une recherche d'article ou de client ne trouve RIEN, SAFITECK corrige les mots tapés à partir des articles et des clients de l'organisation, puis affiche « Aucun résultat exact — résultats pour … ». Il reconnaît les fautes de frappe (« samsong » = Samsung, « chrgeur » = chargeur, deux lettres inversées comptent pour une faute), l'écriture phonétique ou derja (« ayfoun », « aifon » = iPhone ; « chacha » = écran ; « blara » = vitre ; « batri » = batterie ; « kitman » = écouteurs ; « koke » = coque ; « chaomi » = Xiaomi ; « hwawi » = Huawei) et les synonymes (écran = afficheur = LCD ; coque = étui = pochette ; câble = cordon). Prénoms : « mouhamed », « mhamed », « med » = Mohamed ; « yousef » = Youssef. Les nombres et mots avec chiffres (11, A52, 45W, codes-barres) ne sont jamais corrigés : « iphone 13 » ne donne pas un iPhone 11. Un mot inconnu est ignoré et signalé. Si la recherche normale trouve déjà quelque chose, rien ne change. À la caisse comptoir, un article trouvé par correction n'est jamais ajouté automatiquement (même avec la douchette) : le vendeur le choisit. Dans une liste de choix avec création rapide, Entrée crée toujours ce qui est tapé quand les résultats ne sont qu'approchants (cliquer la suggestion pour la prendre). Où : liste du stock, caisse comptoir, retours/échanges, grille du comptoir, stock des boutiques, listes de choix (articles, pannes, marques, modèles…), liste des clients. Calculé par SAFITECK sans IA externe, sans limite.` },
  { titre: 'Briefing du matin', texte: `
Réservé aux administrateurs. À la première connexion de la journée, une fenêtre « Bonjour … ☀️ » résume : ventes et réparations de la veille (ou du dernier jour d'activité) comparées au même jour de la semaine précédente, article le plus vendu, alertes graves du gardien, réparations en retard (plus de 48 h en cours), appareils réparés pas encore rendus, articles bientôt en rupture (7 jours au plus au rythme des 30 derniers jours) ou déjà épuisés, échéances clients du jour et montants échus. Chaque ligne ouvre la page concernée. Elle s'ouvre une fois par jour ; pour la revoir : menu du nom, en haut de l'écran → « Briefing du matin ». Les ventes sont en HT, nettes des avoirs. Calculé par SAFITECK, sans IA externe.` },
  { module: 'atelier', titre: 'Diagnostic et prix proposés', texte: `
Dans une nouvelle réparation, après le choix de l'objet, de la marque, du modèle et de la panne, la carte « Diagnostic proposé » (sous la panne) montre, d'après vos réparations terminées semblables des 2 dernières années : le prix habituel et sa fourchette, le délai habituel, le pourcentage réparé et la pièce habituelle avec la quantité en stock. Ordre de recherche : même modèle, sinon même marque, sinon même objet ; mêmes pannes. SAV, dossiers supprimés et en cours ne comptent pas. Sans cas dans la boutique, les autres boutiques de l'utilisateur sont utilisées (« dans vos boutiques »). « Utiliser ce prix » remplit le prix, ou l'estimation si « Prix à définir » est coché. Moins de 3 cas : « Peu de cas, à prendre comme une indication ». Rien ne s'affiche si la panne n'a jamais été réparée sur ce type d'appareil. Calcul fait par SAFITECK, sans IA externe, gratuit et illimité. La croix masque la carte.` },
  { module: 'atelier', titre: 'Prix à définir', texte: `
À la réception, cochez « Prix à définir (après diagnostic) » : le client peut verser un acompte, une estimation facultative s'imprime sur le ticket, la liste affiche « À définir » (filtre « Prix »). La sortie est bloquée tant que le prix n'est pas saisi. Si le prix final est inférieur à l'acompte (ou réparation refusée) : « Rembourser » (sortie de caisse) ou « Garder en avoir client ».` },
  { titre: 'Stock des autres boutiques', texte: `
Droit « Voir le stock des autres boutiques » : l'employé voit la quantité et le prix de vente d'un article dans chaque boutique (onglet « Stock des boutiques »), sans coûts ni ventes des autres. Au comptoir : « Disponible ailleurs : Boutique B (3) ».` },
  { module: 'achats', titre: 'BL fournisseur, facture du mois', texte: `
Achats → « Bons de livraison » → « Nouveau bon de livraison » : les articles entrent en stock tout de suite. En fin de mois, cochez les bons du fournisseur → « Créer la facture » : une seule facture regroupe tout, sans refaire l'entrée en stock. Les documents d'achat ont les mêmes boutons et la même saisie que les ventes (onglets, filtres, Finaliser, Marquer payée, Retours & avoirs, touches F1-F6).` },
  { module: 'commercial', titre: "Commercial d\'une vente", texte: `
Chaque facture, ticket, devis ou BL a son « Commercial » (celui qui a vendu), distinct du caissier. Au comptoir, choisissez-le dans « Commercial (vendeur) » : il reste choisi pour les ventes suivantes. Un responsable peut le corriger sur la fiche. Sert aux commissions Commerce.` },
  { titre: 'Messages en bas', texte: `
Quand un message apparaît en haut de la page alors que vous êtes plus bas, une copie s'affiche en bas de l'écran. Au comptoir, les erreurs s'affichent juste au-dessus du bouton « Encaisser ».` },

  // ---------------- Messages d'erreur (bouton « Pourquoi ? ») ----------------
  { erreurs: true, titre: "Messages d'erreur fréquents", texte: `
- « Une caisse est déjà ouverte » : une seule caisse ouverte par boutique ; continuer avec elle, ou la fermer dans Caisse → « 1. Caisse ».
- « Caisse fermée : ouvrez la caisse… » : le paramètre « Caisse obligatoire » est activé ; ouvrir la caisse (Caisse → « 1. Caisse » → « Ouvrir la caisse », aussi proposé au comptoir).
- « La caisse … est encore ouverte : fermez-la avant de clôturer la journée » : d'abord « Fermer la caisse » (comptage), ensuite « Clôturer ».
- « La journée de cette caisse est clôturée » : la journée est figée ; un administrateur peut la rouvrir dans Caisse → Clôtures.
- « Stock insuffisant » : la quantité en stock est trop faible ; faire une « Entrée en stock » ou corriger avec « Ajuster » (page Produits / Pièces & stock).
- « Crédit client insuffisant » : le crédit du client (avoirs, avances) ne couvre pas le montant ; choisir un autre mode de paiement pour le reste.
- « Il manque … Choisissez un client pour vendre à crédit » : le montant reçu est inférieur au total ; compléter le paiement, ou choisir un client pour laisser le reste à crédit.
- « Client choisi : saisissez le montant reçu » : avec un client, le montant est obligatoire : « Compte juste » = tout payé, 0 = tout à crédit.
- « Facture validée : modification impossible (faites un avoir) » : ouvrir la facture → « Retour / Échange » ou « Annuler la facture ».
- « … retour(s) sans vente correspondante … Vendu sur : TK-… » (Retour / Échange) : l'article n'a pas été vendu à ce client / sur ce n°, ou il a déjà été rendu ; choisir le client ou saisir le n° proposé dans le message.
- « Sans client choisi : remboursez le client… » / « L'article rendu vaut plus : rendez la différence… » : pour le Client comptoir, choisir un mode « Rendre l'argent » ; pour garder un crédit, choisir le nom du client.
- « Complément à payer : … » (échange) : l'article donné coûte plus ; saisir le montant reçu, ou choisir un client pour lui laisser une dette.
- « Les articles rendus viennent de ventes à des clients différents » : choisir le client ou saisir le n° du ticket.
- « Ce dossier est déjà traité » (Stock → Défectueux) : l'article a déjà été remplacé, remboursé, remis en vente ou passé en perte.
- « Réparation facturée : le prix et le client ne sont plus modifiables » : corriger par un « Retour / Échange » sur la facture.
- « Clôture impossible : la réparation doit être en statut « Sortie réparé » avec un reste à payer de 0 » : encaisser le reste puis passer au statut « Sortie réparé ».
- « Un client avec ce téléphone existe déjà » : le client existe ; le rechercher par son téléphone au lieu de le recréer.
- « Le produit … existe déjà » ou « Le code … est déjà utilisé » : modifier le produit existant (ou changer le nom / le code).
- « … figée : le produit a déjà eu des mouvements de stock » : TVA et classement ne changent plus après le premier mouvement ; créer un autre produit si besoin.
- « Le module … n'est pas activé pour votre société » : module non compris dans l'abonnement ; contacter le support.
- « Abonnement expiré … consultation seulement » ou « essai gratuit terminé » : renouveler ou choisir un abonnement auprès du support ; les données sont conservées.
- « Session expirée pour inactivité » : un commercial est déconnecté après 10 minutes sans activité ; se reconnecter.
- « Accès refusé » / « Permission requise » : droit non donné ; demander à l'administrateur (Configuration → Utilisateurs).
- Message sur « toutes les boutiques » / vue globale : choisir une boutique en haut de l'écran pour créer ou modifier.
- « Trop de tentatives de connexion » : attendre 2 minutes puis réessayer avec le bon mot de passe.
- « Requête identique déjà en cours de traitement » : double clic ; attendre la fin, ne pas recliquer.
- « Choisissez la qualité de la pièce » (réparation, Pièces utilisées) : ce type de pièce existe en plusieurs qualités ; choisir la qualité dans la liste à droite du type, puis ✓.
- « Stock insuffisant (0 dispo) » sur une qualité : cette qualité est épuisée ; choisir une autre qualité ou faire une entrée en stock.
- « Cette qualité n'appartient pas à ce type d'article » : choisir une qualité du bon type (ou la créer pour ce type).
- « Changer la qualité d'un article est réservé à l'administrateur » : demander à l'administrateur (ou le droit « Modifier tous les champs d'un produit »).
- « Qualité utilisée par … article(s) » : retirer d'abord cette qualité des articles concernés, puis la supprimer.
- « … existe déjà avec cette qualité » : la même pièce avec la même qualité existe déjà ; modifier sa quantité au lieu de la recréer.
- « Écriture déjà annulée » (Rémunérations) : cette prime / cet ajustement a DÉJÀ une contre-écriture ; la ligne d'origine reste affichée mais ne compte plus. Ne rien refaire : le total du réparateur est déjà juste (voir l'onglet « Soldes »).
- « Écriture introuvable ou non annulable » : on a cliqué sur une ligne qui est elle-même une contre-écriture, ou sur une ligne déjà annulée ; une contre-écriture ne s'annule pas. Pour remettre une prime : créer une nouvelle prime.
- « Libellé obligatoire » (Prime / ajustement) : écrire dans « Libellé » la raison de la prime (ex. « Prime vente PC occasion novembre »), puis enregistrer.
- « Motif obligatoire » : écrire la raison de l'annulation (ex. « Date incorrecte », « Erreur de montant ») avant de valider.
- « Montant invalide » : saisir un montant supérieur à 0 (une prime ne peut pas être négative ; pour retirer de l'argent, utiliser un « ajustement » négatif ou une contre-écriture).
- « Pas de bénéfice sur cette période : prime impossible » : le bénéfice final de la source choisie est nul ou négatif sur ces dates ; changer la période (Du / Au), la source, ou « Calculé sur » (net / clôturé).
- « Aucune unité (réparation ou appareil vendu) sur cette période » : mode « Par unité » mais aucune réparation clôturée / aucun appareil vendu dans la période ; changer les dates ou le mode de calcul.
- « Choisissez au moins un bénéficiaire » : cocher au moins un employé (ou « Tous »).
- « Choisissez au moins une famille ou une catégorie » : avec « Plusieurs familles / catégories… », cocher au moins un élément.
- « Pourcentage invalide (entre 0 et 100) » : saisir un pourcentage entre 0 et 100.
- « La date « du » doit précéder la date « au » » : corriger les dates de la période.
- « La période du … est clôturée » : la journée est clôturée ; pour enregistrer à cette date, la rouvrir (Caisse → onglet Clôtures → Rouvrir, permission « Rouvrir une clôture »), ou choisir une date ouverte.
- « Un contrat commence déjà à cette date ou après » : choisir une date de début plus tardive que le dernier contrat du réparateur (ou terminer d'abord l'ancien contrat).
- « Montant du salaire requis pour ce mode » : contrat « Salaire fixe » ou « Mixte » → saisir le montant du salaire.
- « Règle désactivée : créez une nouvelle règle » : une règle désactivée ne se modifie plus ; créer une « Nouvelle règle ».
- « Paiement introuvable ou déjà annulé » : ce paiement / cette avance a déjà été annulé ; rafraîchir la page.
- « Le montant dépasse le reste à payer » (Vente occasion) : encaisser au maximum le reste à payer affiché.
- « Les tranches restantes … doivent être égales au reste à payer » : corriger les montants des tranches pour que leur total = reste à payer.
- « Reste à payer … : ajoutez au moins une tranche avec sa date d'échéance » : vente « Réservé » non soldée → ajouter une tranche et sa date.
- « Une tranche déjà (partiellement) payée ne peut pas être supprimée » : on peut seulement modifier les tranches non payées.
- « Cette vente a des paiements : annulez-la au lieu de la supprimer » : utiliser « Annuler » (motif + montant rendu).
- « Vente déjà annulée » / « Vente annulée : modification impossible » : la vente est annulée, elle reste seulement en consultation.
- « Le prix de vente est obligatoire » : saisir le prix de vente de l'appareil d'occasion.` },

  // ---------------- Administration ----------------
  { titre: 'Ajouter un employé et ses droits', texte: `
(Administrateur) Configuration → Utilisateurs → « Nouvel utilisateur » : nom, identifiant, mot de passe, Rôle (admin, commercial ou réparateur), Boutiques où il travaille, puis cocher les droits par module (Ventes, Atelier…). Un commercial est déconnecté automatiquement après 10 minutes d'inactivité.` },
  { titre: 'Paramètres de la société', texte: `
(Administrateur) Configuration → Paramètres : Identité de la boutique (nom, adresse, téléphone, logo du ticket), Documents de vente (mentions des factures), Mode complet (bons de commande / livraison), Caisse obligatoire, Timbre fiscal, Gestion du stock (mode et méthode de valorisation : coût moyen pondéré recommandé), Bases de calcul (TVA, prix saisis TTC, bases des commissions), Rappel des réparations en retard. Les boutiques se gèrent dans « Mes boutiques » (propriétaire).` },
];

module.exports = { PAGES, VIDEOS, FICHES };
