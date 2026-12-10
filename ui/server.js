/**
 * Lanceur de la production UI pour la vérification terminale et l'exécution
 * locale : `node ui/server` depuis la racine du dépôt (ou `node server.js`
 * depuis `ui/`).
 *
 * Il démarre Next en mode production contre la sortie de `yarn build`
 * (`ui/.next`) et sert donc les mêmes URL qu'en production :
 *   - la page `/suivi-des-indicateurs` ;
 *   - les scripts et styles `/_next/static/...` ;
 *   - le chunk de carte France chargé à la demande.
 *
 * Le contenu public a été nettoyé par `scripts/sourcemaps/postbuild.ts` :
 * aucun `.map` ni directive `sourceMappingURL` n'est servi.
 *
 * En conteneur Docker, l'image utilise le serveur standalone généré par Next
 * à `ui/.next/standalone/ui/server.js` (copié à `/app/ui/server.js`) ; ce
 * fichier-ci offre le même point d'entrée `node ui/server` sur une arborescence
 * de dépôt construit en local.
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiDir = path.dirname(fileURLToPath(import.meta.url));

process.env.NODE_ENV = process.env.NODE_ENV || "production";
process.env.NEXT_TELEMETRY_DISABLED = process.env.NEXT_TELEMETRY_DISABLED || "1";

const port = Number.parseInt(process.env.PORT || "3000", 10);
const hostname = process.env.HOSTNAME || "0.0.0.0";

const { default: next } = await import("next");

const app = next({ dir: uiDir, dev: false, hostname, port });
const handle = app.getRequestHandler();

await app.prepare();

const server = http.createServer((request, response) => {
  handle(request, response);
});

server.on("error", (error) => {
  console.error("[ui/server] erreur du serveur:", error);
  process.exit(1);
});

server.listen(port, hostname, () => {
  console.log(`[ui/server] production prête sur http://${hostname}:${port} (dir=${uiDir})`);
});

const shutdown = (signal) => {
  console.log(`[ui/server] signal ${signal} arrêt du serveur`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
