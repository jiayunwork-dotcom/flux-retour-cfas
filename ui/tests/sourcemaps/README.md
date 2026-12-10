# Source maps UI : livraison filtrée et régression terminale

## Problème

`ui/next.config.mjs` activait `productionBrowserSourceMaps: true` avec le
plugin webpack Sentry en mode `hideSourceMaps: false` : après `yarn build`,
`ui/.next/static` contenait donc toutes les `.map` (dont celle du chunk de la
carte France chargée à la demande) et les scripts/styles portaient une directive
`sourceMappingURL` publique.

## Solution

Le build reste capable de produire des cartes de qualité identique (les positions
connues restent stables), mais la livraison publique est nettoyée et les cartes
sont envoyées de façon filtrée :

1. `next.config.mjs` conserve `productionBrowserSourceMaps: true` et désactive le
   plugin webpack Sentry natif (`disableClientWebpackPlugin` /
   `disableServerWebpackPlugin`), qui uploaderait toutes les cartes sans
   distinguer le code du dépôt des dépendances.
2. La script `build` du package `ui` enchaîne, après `next build`, avec
   `scripts/sourcemaps/postbuild.ts` :
   - `common/sourcemaps/sourcemapCore.ts` analyse chaque carte de
     `ui/.next/static`, classe chaque `sources` entre `repo-ui`,
     `repo-shared`, `dependency`, `runtime` et `other` (résolution du chemin
     absolu, segment `node_modules`, vérification d'existence pour écarter les
     sources chaînées des dépendances comme `@codegouvfr/react-dsfr/src/*`) ;
   - une carte n'est éligible que si au moins une source pointe réellement vers
     `ui/` ou `shared/` ; les chunks mixtes sont envoyés intacts, avec les
     sources du dépôt canonisées en chemins relatifs à la racine
     (`ui/app/...`, `shared/...`) ;
   - l'envoi utilise le protocole Sentry standard quand
     `SENTRY_URL` + `SENTRY_AUTH_TOKEN` + `SENTRY_ORG` + `SENTRY_PROJECT` sont
     présents (release = `SENTRY_RELEASE` ou `NEXT_PUBLIC_VERSION`) ; un
     récepteur générique est aussi supporté via `UI_SOURCEMAP_RECEIVER_URL` ;
     - sans aucune configuration d'envoi, aucun upload n'est tenté ;
   - enfin, `ui/.next/static` est nettoyé : suppression de toutes les `.map` et
     retrait des directives `sourceMappingURL` des `.js`/`.css`.
   - un rapport est écrit dans `ui/.next/sourcemap-report.json`.
3. `ui/server.js` lance la production (`node ui/server` depuis la racine du
   dépôt) et sert les mêmes URL `/_next/static/...` ; les `.map` sont alors en 404.

Les tests unitaires vitest (`common/sourcemaps/sourcemapCore.test.ts`) couvrent
la classification, le piège des fichiers homonymes dépôt/dépendance, le
déplacement d'un segment entre deux chunks, le nettoyage et la construction des
requêtes d'upload. Les tests existants de `common/sentryOptions.test.ts` restent
verts.

## Régression terminale

```bash
yarn workspace ui test:sourcemaps:terminal
# ou
bash ui/tests/sourcemaps/terminal-regression.sh
```

Le script :

- démarre un récepteur local (`receiver.mjs`) qui implémente l'endpoint
  multipart Sentry `/api/0/projects/:org/:project/releases/:release/files/` ;
- lance `yarn build` avec `SENTRY_URL` pointant sur ce récepteur ;
- démarre `node ui/server` et exécute `verify-terminal.mjs` (décodeur VLQ
  intégré, zéro dépendance) qui vérifie :
  - l'absence de `.map` et de `sourceMappingURL` dans `ui/.next/static` et dans
    les réponses HTTP ;
  - la réception d'exactement une carte par chunk éligible, et d'aucune carte
    pour les chunks purement tiers/runtime (`framework-*`, `webpack-*`,
    chunks DSFR…) ;
  - la résolution exacte des deux ancres :
    - entrée `/suivi-des-indicateurs` :
      `ui/app/_components/statistiques/views/VueEnsembleView.tsx:62:16` ;
    - chunk carte France :
      `ui/app/_components/statistiques/ui/FranceMapSVG.tsx:3:16` ;
  - les URL publiques des scripts et le 404 des `.map` via le serveur lancé ;
- relance enfin `yarn build` avec tous les réglages d'upload vides et vérifie
  que le second récepteur ne reçoit aucune requête tout en livrant un site
  propre dans le même périmètre public.

Les journaux et artefacts sont conservés dans un répertoire
`/tmp/mna-sourcemap-regression.XXXXXX` affiché en début et fin de script.
