#!/usr/bin/env bash
#
# Régression terminale de la livraison des source maps UI (Flux Retour).
#
# Scénario couvert, exactement celui de la demande :
#   1. Un récepteur Sentry local écoute.
#   2. On lance `yarn build` du UI avec les réglages d'upload pointant sur ce
#      récepteur (SENTRY_URL=...). Le post-build filtre les cartes contenant du
#      code ui/shared, les envoie (protocole Sentry multipart) puis nettoie
#      `ui/.next/static` (plus de .map, plus de sourceMappingURL).
#   3. On démarre `node ui/server` et on vérifie via HTTP que la page
#      /suivi-des-indicateurs, les scripts/styles et le chunk carte sont servis
#      aux URLs d'origine, que les .map sont en 404 et que les scripts ne
#      contiennent aucune directive de mapping.
#   4. Le vérificateur résout, depuis le matériel reçu, les positions exactes
#      d'un ancrage de l'entrée stats et d'un ancrage du chunk carte
#      (fichier dépôt relatif + ligne + colonne), et vérifie qu'aucun chunk
#      purement tiers/runtime n'a été uploadé.
#   5. On relance `yarn build` avec réglages d'upload vides : le site est livré
#      proprement dans le même périmètre public et le second récepteur ne
#      reçoit aucun upload.
#
# Usage : bash ui/tests/sourcemaps/terminal-regression.sh
# Durée : deux builds Next (chacun < 1000 s dans l'environnement de référence).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UI_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
REPO_ROOT="$(cd "${UI_DIR}/.." && pwd)"
YARN_CJS="${REPO_ROOT}/.yarn/releases/yarn-3.6.1.cjs"
NODE_BIN="${NODE:-node}"

# Build Next lourd (nombreuses routes) : plafond de tas explicite, comme en CI.
export NODE_OPTIONS="--max_old_space_size=6144 ${NODE_OPTIONS:-}"

WORK_DIR="$(mktemp -d /tmp/mna-sourcemap-regression.XXXXXX)"
echo "[terminal-regression] travail : ${WORK_DIR}"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "${pid}" 2>/dev/null; then kill "${pid}" 2>/dev/null || true; fi
  done
  wait 2>/dev/null || true
  echo "[terminal-regression] logs conservés dans ${WORK_DIR}"
}
trap cleanup EXIT

free_port() {
  "${NODE_BIN}" -e 'const net=require("node:net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>process.stdout.write(String(p)));});'
}

wait_ready_line() {
  local log_file="$1" needle="$2" tries="${3:-100}"
  for _ in $(seq 1 "${tries}"); do
    if grep -q "${needle}" "${log_file}" 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  echo "[terminal-regression] attente dépassée pour '${needle}' dans ${log_file}" >&2
  tail -40 "${log_file}" >&2 || true
  return 1
}

run_ui_build() {
  local log_file="$1"; shift
  echo "[terminal-regression] lancement du build UI (log : ${log_file})"
  # `yarn workspace ui build` exécute la script build du package ui :
  # prebuild (react-dsfr icons) -> next build -> postbuild sourcemaps.
  timeout 1000 env "$@" "${NODE_BIN}" "${YARN_CJS}" workspace ui build >"${log_file}" 2>&1
  echo "[terminal-regression] build terminé (0)"
}

start_receiver() {
  local port="$1" out_dir="$2" log_file="$3"
  "${NODE_BIN}" "${SCRIPT_DIR}/receiver.mjs" --port "${port}" --out "${out_dir}" >"${log_file}" 2>&1 &
  PIDS+=("$!")
  wait_ready_line "${log_file}" "RECEIVER_READY"
  cat "${log_file}"
}

###############################################################################
# Phase 1 : build avec upload vers le récepteur local
###############################################################################
R1_PORT="$(free_port)"
R1_OUT="${WORK_DIR}/received1"
R1_LOG="${WORK_DIR}/receiver1.log"
echo "[terminal-regression] récepteur 1 sur le port ${R1_PORT}"
start_receiver "${R1_PORT}" "${R1_OUT}" "${R1_LOG}"

BUILD1_LOG="${WORK_DIR}/build-configured.log"
run_ui_build "${BUILD1_LOG}" \
  "NEXT_PUBLIC_ENV=local" \
  "NEXT_PUBLIC_VERSION=terminal-regression" \
  "NEXT_PUBLIC_API_PORT=5000" \
  "NEXT_TELEMETRY_DISABLED=1" \
  "SENTRY_URL=http://127.0.0.1:${R1_PORT}" \
  "SENTRY_AUTH_TOKEN=local-regression-token" \
  "SENTRY_ORG=mission-apprentissage" \
  "SENTRY_PROJECT=tdb-nextjs" \
  "SENTRY_RELEASE=terminal-regression"

# Démarre la production finale avec la commande exigée `node ui/server`
# (résolution de ui/server.js depuis la racine du dépôt).
SERVER_PORT="$(free_port)"
SERVER_LOG="${WORK_DIR}/server.log"
echo "[terminal-regression] démarrage de node ui/server sur le port ${SERVER_PORT}"
(
  cd "${REPO_ROOT}"
  exec env PORT="${SERVER_PORT}" HOSTNAME=127.0.0.1 "${NODE_BIN}" ui/server
) >"${SERVER_LOG}" 2>&1 &
PIDS+=("$!")
wait_ready_line "${SERVER_LOG}" "production prête" 200
# La ligne de prêt est journalisée dans le callback listen ; on laisse une
# marge pour les premiers requêtes HTTP.
sleep 1

# Vérification complète : arbre public propre, réception, positions exactes,
# exclusion des chunks tiers, et fumée HTTP contre le serveur lancé.
"${NODE_BIN}" "${SCRIPT_DIR}/verify-terminal.mjs" \
  --receiver "http://127.0.0.1:${R1_PORT}" \
  --out "${R1_OUT}" \
  --static "${UI_DIR}/.next/static" \
  --report "${UI_DIR}/.next/sourcemap-report.json" \
  --base-url "http://127.0.0.1:${SERVER_PORT}"

# Arrête le serveur et le récepteur 1 avant la phase 2.
for pid in "${PIDS[@]:-}"; do kill "${pid}" 2>/dev/null || true; done
PIDS=()

###############################################################################
# Phase 2 : réglages d'upload vides -> livraison propre, aucun upload
###############################################################################
R2_PORT="$(free_port)"
R2_OUT="${WORK_DIR}/received2"
R2_LOG="${WORK_DIR}/receiver2.log"
echo "[terminal-regression] récepteur 2 (phase vide) sur le port ${R2_PORT}"
start_receiver "${R2_PORT}" "${R2_OUT}" "${R2_LOG}"

BUILD2_LOG="${WORK_DIR}/build-empty.log"
# Toutes les variables d'upload sont explicitement absentes.
run_ui_build "${BUILD2_LOG}" \
  -u SENTRY_URL \
  -u SENTRY_AUTH_TOKEN \
  -u SENTRY_ORG \
  -u SENTRY_PROJECT \
  -u SENTRY_RELEASE \
  -u NEXT_PUBLIC_SENTRY_DSN \
  -u UI_SOURCEMAP_RECEIVER_URL \
  "NEXT_PUBLIC_ENV=local" \
  "NEXT_PUBLIC_VERSION=0.0.0-local" \
  "NEXT_PUBLIC_API_PORT=5000" \
  "NEXT_TELEMETRY_DISABLED=1"

"${NODE_BIN}" "${SCRIPT_DIR}/verify-terminal.mjs" \
  --expect-empty \
  --receiver "http://127.0.0.1:${R2_PORT}" \
  --out "${R2_OUT}" \
  --static "${UI_DIR}/.next/static"

echo ""
echo "======================================================================"
echo "TERMINAL_REGRESSION_OK"
echo "Logs et artefacts : ${WORK_DIR}"
echo "======================================================================"
