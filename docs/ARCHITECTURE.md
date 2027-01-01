# Architecture

```
iPhone (appli web Cocon)  →  Worker Cloudflare « cocon »  →  Cloud Atlantic  →  Hub Cozytouch  →  Salon / Chambre
        clé d'accès            secrets Cozytouch             (Magellan)          (Zigbee)
```

## Composants

| Élément | Rôle | Fichiers |
| --- | --- | --- |
| Application web (PWA) | Interface en français, clair/sombre, installée depuis Safari. Ne connaît que la clé d'accès de la personne. | `public/` |
| Relais (Worker Cloudflare) | Vérifie la clé d'accès, se connecte à Atlantic avec les secrets, appelle l'API, renvoie des erreurs compréhensibles. Sert aussi les fichiers de l'application. | `src/worker.js`, `src/auth.js` |
| Client Atlantic | Seul endroit qui connaît l'API Magellan : connexion, jeton en cache, reconnexion sur 401, gestion du quota (429) et des délais, écriture d'une capacité et suivi de son exécution. | `src/atlantic.js` |
| Modèle des pièces | Traduit la vue brute d'Atlantic en pièces (mode, consignes et bornes, température valide, ventilation, volets, options), et valide chaque commande avant de la traduire en écritures de capacités. | `src/rooms.js` |
| Programme | Lit les programmes chaud et froid, calcule le prochain changement à l'heure du logement, valide un jour de programme et le traduit en écritures. Gère aussi la dérogation jusqu'au prochain changement. | `src/program.js` |
| Absence | Lit l'état sur le hub ; valide une fenêtre ; prépare le PUT du logement. | `src/absence.js` |
| Aération | Arrête les unités allumées et retient leur mode ; un minuteur Cloudflare (Durable Object) les rallume à l'heure dite. `src/index.js` est le point d'entrée du Worker : il relie ce minuteur aux routes. | `src/airing.js`, `src/index.js` |
| Notifications | Garde l'adresse des téléphones qui ont activé le réglage, chiffre chaque message et l'envoie à Apple. | `src/push.js` |
| Commandes | Lit l'état (avec un cache de 60 s pour les commandes), exécute les écritures et suit leur confirmation. Gère aussi l'absence. | `src/commands.js`, `src/errors.js` |
| Tableau de bord : état et envois | État de l'écran, lecture toutes les 20 s, envoi des commandes (une à la fois par pièce), valeurs affichées dès la confirmation d'Atlantic (la consigne, elle, tout de suite), enchaînement des panneaux. | `public/index.html`, `public/assets/app.*` |
| Tableau de bord : écran de la pièce | Une pièce à la fois, colorée selon son état : onglets, marche/arrêt, bandeau, consigne réglée au doigt, niveau et vague, lignes d'état, quatre tuiles, couleur de la barre d'état. | `public/assets/room-view.js` |
| Tableau de bord : panneaux de réglages | Contenu des panneaux Mode, Vitesse, Volets, Options et Programme. | `public/assets/settings-view.js` |
| Logique d'affichage et éléments partagés | Calculs sans DOM, testés (`test/logic.test.js`) ; icônes, choix, interrupteurs, poignée, en-tête, ligne d'état et fermeture des panneaux. | `public/assets/logic.js`, `public/assets/ui.js` |
| Heures Éco | Retient les heures du programme où l'économie d'énergie doit être active, et envoie l'ordre à l'unité quand un changement du programme est passé. | `src/economy.js` |
| Programme, absence et aération (interface) | Texte du bandeau de programme, éditeur jour par jour, texte du bandeau et fiche Absence, texte du bandeau et fiche Aérer. | `public/assets/program-editor.js`, `public/assets/absence-view.js`, `public/assets/airing-view.js` |
| Notifications (interface) | Réglage du menu « … », inscription du téléphone, script de fond qui affiche les notifications reçues. | `public/assets/notifications.js`, `public/sw.js` |
| Tests dans le navigateur | Serveur d'essai (application + vrai code du relais + faux cloud Atlantic en mémoire) et scénario Chromium : parcours, Atlantic qui ne confirme pas, mise en page, accessibilité (axe-core). | `e2e/` |
| Installation sur l'écran d'accueil | Manifeste et icônes. | `public/manifest.webmanifest`, `public/assets/icons/` |
| Diagnostic | Lecture seule de tout ce que le compte expose, données sensibles masquées. | `src/diagnostic.js`, `public/diagnostic.html` |

## Choix techniques

**Application web installable (PWA) plutôt qu'une appli native.**
L'App Store et TestFlight demandent un compte développeur Apple payant, et une appli
installée avec un compte gratuit expire au bout de 7 jours. Une PWA s'installe depuis
Safari (« Sur l'écran d'accueil »), ne coûte rien et se met à jour pour tout le monde
dès qu'une nouvelle version est publiée. Un APK serait inutile : les deux utilisateurs
ont un iPhone.

**HTML, CSS et JavaScript simples, sans framework ni compilation.**
Le code publié est exactement le code du dépôt. Moins de dépendances, moins de mises à
jour forcées, et rien à « construire » avant de publier. La police (Bricolage
Grotesque, licence OFL) est hébergée avec l'application : aucune ressource externe.

**Un relais Cloudflare (offre gratuite).**
Il est indispensable pour trois raisons :

1. Garder le mot de passe Cozytouch hors du code, du dépôt et des téléphones (secrets
   chiffrés chez Cloudflare).
2. Donner une clé personnelle à chaque utilisateur, révocable séparément, alors que
   le compte Cozytouch est partagé.
3. Appeler l'API Atlantic, qu'un navigateur ne peut probablement pas appeler
   directement depuis un autre site (restriction CORS).

L'offre gratuite autorise 100 000 requêtes par jour ; deux personnes en utilisent
quelques centaines. Le même Worker sert l'application et l'API : une seule adresse,
un seul déploiement, aucune configuration CORS.

**Déploiement automatique depuis GitHub.**
Cloudflare est relié au dépôt : chaque mise à jour de la branche `main` est publiée
automatiquement (`npx wrangler deploy`). Les secrets saisis dans Cloudflare ne sont
pas touchés par ces déploiements.

**Programmation horaire stockée dans l'appareil.**
L'API lit et écrit le programme hebdomadaire de chaque unité. Il s'exécute même si
le téléphone ou Cloudflare sont indisponibles. Seules les heures Éco et l'aération,
que l'unité ne sait pas enregistrer, dépendent d'un minuteur chez Cloudflare.

## Déroulement d'une commande

```
Téléphone                    Relais                               Atlantic
   │ POST /api/rooms/1001        │                                     │
   │ { setting, value } ───────▶ │ lit l'état (mémoire ≤ 60 s, sinon ≈ 2 s chez Atlantic)
   │                             │ planCommand : valide, traduit       │
   │                             │ POST executions/writecapability ──▶ │ → n° d'exécution
   │                             │ GET executions/<n> ─────────────▶ │ 1 attente, 2 en cours, 3 terminé
   │                             │ (toutes les 0,5 s, puis plus espacé : 10 lectures, ≈ 10 s max)
   │                             │ confirmé : retient les valeurs écrites (90 s max)
   │ ◀── 200 confirmé / 202 en attente / 4xx-5xx refus                 │
   │ confirmé : affiche la nouvelle valeur jusqu'à ce qu'Atlantic la renvoie (90 s max)
   │ en attente : rien ne change avant que la lecture suivante la montre
   │ (sauf la consigne, affichée dès le geste)
```

- **Réponse lente** : Atlantic exécute parfois un ordre sans le dire à temps. Si
  l'envoi ou son suivi reste 3 s sans réponse (ou échoue avec une erreur de ses
  serveurs), le relais relit l'état du logement, 4 fois au plus en 9 s, tout en
  attendant encore la réponse. L'ordre est confirmé dès que la valeur s'y voit. Il
  n'est jamais renvoyé. Quand une commande compte plusieurs ordres (dérogation puis
  consigne, ou un ordre par jour de programme), les suivants partent toutes les 0,5 s
  dès que l'un tarde, et tous sont vérifiés ensemble. Une valeur déjà affichée avant l'ordre ne prouve rien : la
  commande reste alors « en attente ». L'absence suit la même règle.
- **Une commande à la fois par pièce.** Les choix de la pièce sont désactivés
  pendant l'envoi, et l'écran dit ce qui a été demandé à Atlantic.
- **L'écran ne montre que ce qu'Atlantic a confirmé.** Le mode (et donc la couleur),
  la vitesse, les volets et les options changent à la confirmation, pas à l'appui.
- **Consigne** : glissée au doigt, la valeur suit le geste et part quand le doigt se
  lève (un seul envoi par geste). Au curseur natif (clavier, VoiceOver), elle part
  1,2 s après le dernier réglage ; si une autre commande est partie entre-temps,
  elle part dès que celle-ci a sa réponse.
- **Programme actif** : la commande passe d'abord en dérogation (capacité 157),
  sinon le programme reprendrait la main.
- **Multi-split** : passer en chaud pendant que l'autre pièce refroidit, ou
  l'inverse, demande un second appui de confirmation.
- **État** : relu toutes les 20 s quand l'appli est au premier plan, 1,5 s après une
  confirmation et 8 s après une commande restée en attente. Cela représente environ
  3 lectures par minute et par téléphone, plus, par commande, une écriture par
  réglage, en général 3 ou 4 vérifications (10 au plus) et parfois une lecture de
  l'état. Le quota Atlantic est de 30 requêtes par minute, partagé avec l'appli
  officielle.
- **Mémoire du relais** : l'état lu reste valable 60 s pour préparer une commande
  (sans relecture de ≈ 2 s). Les valeurs qu'Atlantic vient de confirmer y sont
  ajoutées, car sa vue du logement met quelques secondes à les montrer : elles
  s'effacent dès qu'une lecture les montre, au bout de 90 s, si une commande
  suivante reste sans confirmation, ou quand une absence est envoyée (le hub arrête
  ou relance les unités). Ce que le téléphone lit reste la vue d'Atlantic.
- **Temps d'une commande** : chaque commande laisse une ligne dans le journal du
  Worker (Cloudflare, onglet *Logs* du Worker `cocon`), par exemple
  `confirmed 1366 ms · état en mémoire · 1 écriture (envoi 122 ms) · attente
  d'Atlantic 1244 ms · 2 vérifications`. L'« attente d'Atlantic » est sa part :
  le relais ne peut pas la réduire. « Réponse lente, 2 contrôles de l'état » s'y
  ajoute quand la confirmation vient de l'état du logement.

## Programme hebdomadaire

Chaque unité stocke deux programmes de 7 jours, chaud (capacités 100320 à 100326, du
lundi au dimanche) et froid (100327 à 100333). Un jour est une chaîne de 10 triplets
`[minute, consigne, état]`, les emplacements inutilisés valant `[0,0,0]`. L'état 1
signifie **Arrêt** : c'est ce que dit le catalogue Atlantic (capacité 100013), mais
cela reste à confirmer sur l'unité (voir l'essai guidé du README). Les règles
viennent de l'unité : pas de 15 min (295), au moins 60 min entre deux changements
(296), au plus 8 changements par jour (306) et au moins 1 par semaine (348).

- **Activation** : capacité 184 (0 manuel, 1 programme). Elle ne change pas le mode
  (capacité 7) : une pièce à l'arrêt le reste. Le panneau propose alors de l'allumer
  dans un mode qui suit un programme (chaud, froid ou déshumidification).
- **Affichage après confirmation** : la réponse à `program` et `schedule` contient le
  programme à jour. Le téléphone l'affiche jusqu'à ce qu'Atlantic le montre (90 s max).
- **Heures Éco** : un créneau de l'unité ne contient qu'une consigne ou un arrêt. Cocon
  garde donc les heures Éco à part, dans un second Durable Object de la même classe
  (`getByName("economy")`), sous la forme jour et minute, par pièce et par programme.
  `GET /api/state` et les réponses à `program` et `schedule` les ajoutent aux créneaux
  (`eco`). Tant qu'une heure Éco existe, le minuteur relit l'état tous les quarts
  d'heure (les horaires de l'unité sont au quart d'heure), soit 96 lectures par jour.
  Pour chaque pièce allumée qui suit son programme, il compare le dernier changement
  passé au dernier traité (`doneAt`, `doneOn`) et n'écrit la capacité 100507 qu'une fois
  par changement, si elle diffère : un choix à la main tient donc jusqu'au suivant, même
  si on enregistre un autre jour. Il est remplacé si on change Éco sur l'heure en cours. Rien
  n'est envoyé pendant une absence, pour un créneau Arrêt, ni si le programme suivi
  n'a aucune heure Éco. En cas d'échec, nouvel essai toutes les 3 min, 5 refus au plus
  par changement. Une heure Éco dont le créneau a disparu (programme modifié dans
  Cozytouch) est ignorée.
- **Dérogation** : quand on change la consigne pendant un programme actif, le relais
  écrit d'abord la durée jusqu'au prochain changement (158, au plus 24 h), puis
  active la dérogation (157), puis écrit la consigne.
- **Heure du logement** : le prochain changement est calculé avec le décalage
  horaire porté par le hub (315).
- **Écriture de plusieurs jours** : on envoie toutes les écritures, puis on suit la
  dernière jusqu'au bout et on vérifie les autres une seule fois. Pour 7 jours, cela
  fait environ 20 requêtes au lieu d'une cinquantaine. Le quota d'Atlantic est
  d'environ 30 requêtes par minute.

## Mode Absence

L'absence vaut pour tout le logement. Le relais envoie
`PUT /magellan/v2/setups/<id>` avec les champs modifiables du logement (recopiés
depuis Atlantic) et `absence: { startDate, endDate }` en secondes Unix, ou un objet
vide pour l'annuler. Il recopie ensuite la fenêtre sur le hub (capacité 222). Si le
hub refuse cette copie, l'absence reste enregistrée sur le logement : la réponse est
« en attente ». L'état se lit sur le hub : 152 vaut 0 (désactivée), 1 (en cours) ou
2 (programmée).

| Route | Rôle |
| --- | --- |
| `GET /api/state` | Pièces (avec leur programme), absence et aération en cours |
| `POST /api/rooms/:id` | Réglages : `mode`, `setpoint`, `fan`, `louver`, `powerful`, `economy`, `program`, `schedule` |
| `POST /api/absence` | Programmer une absence `{ start, end }` (secondes Unix) |
| `DELETE /api/absence` | Annuler l'absence |
| `POST /api/airing` | Aérer `{ minutes }` (5, 10, 15 ou 20) |
| `DELETE /api/airing` | Rallumer maintenant |
| `GET /api/notifications` | Clé publique du relais, pour abonner un téléphone |
| `POST /api/notifications` | Inscrire ce téléphone (abonnement donné par l'iPhone) |
| `DELETE /api/notifications` | Effacer ce téléphone `{ endpoint }` |

## Aération

```
Téléphone            Worker                          Minuteur (Durable Object)
   │ POST /api/airing  │ relit l'état chez Atlantic      │
   │ ────────────────▶ │ begin : pièces, modes, fin ───▶ │ enregistre, puis pose un réveil
   │                   │ mode 0 sur chaque pièce allumée │
   │ ◀── 200 / 202 ─── │                                 │
   │                                       … 5, 10, 15 ou 20 min …
   │ ◀──────────── notification (par Apple) ──────────── │ réveil, 2 min avant la fin
   │                                                     │ réveil : relit l'état, rallume,
   │                                                     │ réactive le programme si besoin
```

- **Le rallumage est enregistré avant l'arrêt.** Si le relais s'interrompt entre les
  deux, les pièces se rallument quand même.
- **Pourquoi un Durable Object** : l'offre gratuite de Cloudflare l'inclut, son réveil
  survit à un redémarrage et il est livré au moins une fois. Le mode Absence
  d'Atlantic ne convient pas : 15 min au moins, et sa reprise n'est pas encore
  confirmée sur les unités.
- **Arrêt vérifié** : une pièce n'est « en pause » qu'une fois son arrêt confirmé
  (`stopped`). Sinon (Atlantic saturé, ordre accepté mais pas exécuté), le minuteur se
  réveille toutes les 30 s pour renvoyer l'ordre, trois fois au plus, puis alerte. Un
  refus net retire la pièce aussitôt et s'affiche ; une erreur 5xx aussi, après une
  dizaine de secondes de vérification dans l'état du logement.
- **Nouvelle demande pendant une aération** : elle est acceptée et sa durée remplace
  l'ancienne. Les pièces déjà en pause gardent le mode retenu au départ.
- **Au réveil**, une pièce n'est rallumée que si elle est encore à l'arrêt : un mode
  choisi entre-temps à la télécommande est gardé. Un mode choisi dans Cocon retire la
  pièce de l'aération dès qu'il est confirmé ; sinon le rallumage prévu reste en place. Une pièce dont le programme prévoyait un arrêt pendant la pause
  reste à l'arrêt.
- **« Rallumer maintenant »** écrit toujours le mode, sans se fier à la vue d'Atlantic :
  juste après l'arrêt, elle peut encore montrer les pièces allumées. Si Atlantic ne
  répond pas, la demande est retenue et réessayée une minute plus tard.
- **Échecs** : une pièce non confirmée est réessayée après 1, 2, 3, 4 puis 5 min, et
  toutes les 5 min ensuite, pendant 2 h. Les autres ne sont pas rejouées.
- **Notifications** : le minuteur a deux réveils, l'annonce puis le rallumage. Le second
  est posé avant d'écrire à Apple : une notification perdue ne retarde pas le rallumage.
  Une alerte part après deux essais ratés, une autre à l'abandon.
- **Données gardées** : heure de fin, et pour chaque pièce son numéro, son nom, son mode
  et le suivi du programme. Elles sont effacées à la fin de l'aération.
- **Déploiement** : Cloudflare ne permet pas de revenir, depuis son tableau de bord, à
  une version antérieure à la création du minuteur. Pour annuler, on publie un nouveau
  commit.

## Sécurité

- Secrets Cloudflare : `COZYTOUCH_EMAIL`, `COZYTOUCH_PASSWORD`, `COZYTOUCH_CLIENT_ID`,
  `ACCESS_KEYS`. Aucun n'apparaît dans le dépôt (`.dev.vars` est ignoré par Git).
- Clés d'accès : 24 à 256 caractères (lettres, chiffres, `-`, `_`), comparées en temps
  constant (empreintes SHA-256). Pour couper l'accès d'une personne, on retire son
  entrée du secret `ACCESS_KEYS`.
- Session : la clé n'est envoyée qu'à la connexion (`POST /api/session`). Le relais pose
  alors un cookie `HttpOnly; Secure; SameSite=Strict` limité à `/api` et valable
  180 jours. Le code de la page ne peut pas le lire, donc une faille d'affichage
  (XSS) ne permettrait pas de voler la clé.
- Requêtes qui modifient quelque chose (tout sauf `GET`) : refusées si l'en-tête
  `Origin` n'est pas celui de l'application (protection CSRF, en plus de `SameSite`).
  Corps limité à 1 Ko.
- Page : CSP stricte (`script-src 'self'`, `style-src 'self'`, sans code en ligne),
  HSTS, `frame-ancestors 'none'`, aucune ressource externe. Les données d'Atlantic
  sont insérées comme texte, jamais comme HTML.
- Programme : chaque jour est validé par le relais (horaires, écart, nombre de
  changements, degrés entiers dans les bornes, état Arrêt seulement si l'unité le
  déclare) puis réécrit par lui. Les valeurs envoyées par le téléphone ne sont jamais
  transmises telles quelles.
- Absence : les dates doivent être des entiers. Le départ ne peut pas être passé
  (5 min de tolérance), le retour doit le suivre d'au moins 15 min et arriver dans
  moins d'un an. Le PUT ne renvoie que les champs modifiables du logement.
- Notifications :
  - le relais n'écrit qu'aux adresses `https://*.push.apple.com` et ne suit aucune
    redirection ;
  - chaque message est chiffré pour un seul téléphone (RFC 8291) : Apple le transmet sans
    pouvoir le lire. Il ne cite ni pièce ni compte ;
  - la clé qui signe les envois (VAPID) est créée par le relais au premier usage et reste
    dans le stockage du minuteur. Elle n'est ni dans le dépôt ni dans les secrets ;
  - l'adresse d'un téléphone est effacée quand on coupe le réglage, quand on se
    déconnecte, quand Apple ne la connaît plus, ou au premier envoi qui suit le retrait
    de la clé d'accès de la personne. 10 téléphones au plus.
- Aération : la durée doit être 5, 10, 15 ou 20 ; les pièces et leurs modes sont lus chez
  Atlantic, jamais repris du téléphone.
- Commandes : la pièce doit exister dans le logement et être une pièce climatisée
  (le hub est refusé). Le réglage doit faire partie d'une liste fermée et la valeur
  doit être autorisée par l'unité : modes déclarés, bornes et pas de consigne,
  vitesses déclarées. L'identifiant d'exécution renvoyé par Atlantic doit être
  numérique avant d'être placé dans une URL. Chaque commande est journalisée dans
  Cloudflare (personne, pièce, réglage, résultat, durée), sans aucun secret.
- Réponses de l'API : `Cache-Control: no-store`, aucune autorisation cross-origin.
- Rapport de diagnostic : numéros de série, adresses, localisation et URL internes
  masqués. Les lectures facultatives (catalogue, consommation) peuvent échouer sans
  faire échouer le rapport.
- Limite connue : pas de limitation du nombre d'essais de connexion. Elle n'est pas
  disponible sur l'adresse gratuite `workers.dev`, et une clé générée (192 bits
  aléatoires) ne peut pas être devinée par force brute. Quelqu'un qui saturerait l'API
  pourrait épuiser le quota gratuit du jour (100 000 requêtes) ; l'application serait
  alors indisponible jusqu'au lendemain.

## Erreurs gérées

| Situation | Réponse du relais | Ce que voit l'utilisateur |
| --- | --- | --- |
| Clé fausse, session absente ou expirée | 401 `UNAUTHORIZED` | Retour à l'écran de connexion |
| Requête venue d'un autre site | 403 `FORBIDDEN_ORIGIN` | (ne concerne pas l'application) |
| Corps de requête illisible ou trop gros | 400 `BAD_REQUEST` | Message explicite |
| Secrets manquants | 503 `CONFIG` | Quel secret manque |
| Mot de passe Cozytouch refusé | 503 `AUTH_REFUSED` | Message explicite |
| Jeton Atlantic expiré | Reconnexion automatique (une fois) | Rien |
| Quota Atlantic dépassé | 429 `RATE_LIMITED` + délai | « Réessayez dans N s » |
| Atlantic lent ou injoignable à la lecture | 504 `TIMEOUT` / 502 `UPSTREAM` | Message explicite |
| Ordre sans réponse, mais visible dans l'état | 200 `confirmed` | « Confirmé par Atlantic » |
| Pièce inconnue (ou le hub) | 404 `ROOM_NOT_FOUND` | Message explicite |
| Valeur ou réglage refusé par le relais | 422 `INVALID_VALUE`, `INVALID_STATE`, `UNKNOWN_SETTING`, `UNAVAILABLE` | Message explicite, rien n'est envoyé |
| Écriture rejetée par Atlantic (et non visible dans l'état, si ses serveurs sont en erreur) | 502 `COMMAND_REFUSED` | « Atlantic a refusé la commande » |
| L'unité n'applique pas la commande | 502 `COMMAND_FAILED` | « L'unité n'a pas pu appliquer la commande » |
| Pas de confirmation dans les ≈ 10 s | 202 `pending` | « Envoyé, Atlantic n'a pas encore confirmé » |

## Phases

1. **Découverte** : relais et page de diagnostic en lecture seule. *(terminée)*
2. **Application** : tableau de bord Salon / Chambre, toutes les commandes exposées,
   suivi de chaque commande (envoyée, confirmée, échec) avec son délai. *(terminée)*
3. **Programmation et finition** : éditeur du programme hebdomadaire, mode Absence
   (toute la maison), icône et installation PWA, README final. *(terminée, essai
   guidé sur les unités à faire)*
