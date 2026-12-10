#!/usr/bin/env node
/**
 * Vérification terminale de la régression source maps (zéro dépendance externe :
 * le décodage VLQ des mappings est implémenté ici).
 *
 * Mode complet (récepteur configuré pendant le build) :
 *   node verify-terminal.mjs --receiver http://127.0.0.1:PORT \
 *     [--static ui/.next/static] [--report ui/.next/sourcemap-report.json] \
 *     [--base-url http://127.0.0.1:PORT2]
 *
 * Mode build sans réglage d'envoi :
 *   node verify-terminal.mjs --expect-empty --receiver http://127.0.0.1:PORT \
 *     --static ui/.next/static
 *
 * Les ancres vérifiées sont des positions réelles et stables du code :
 *   - entrée de la page /suivi-des-indicateurs :
 *     ui/app/_components/statistiques/views/VueEnsembleView.tsx:62:16 (VueEnsembleView)
 *   - chunk de la carte France chargée à la demande :
 *     ui/app/_components/statistiques/ui/FranceMapSVG.tsx:3:16 (FranceMapSVG)
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");

function parseArgs(argv) {
  const args = { expectEmpty: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--receiver") args.receiver = argv[++i];
    else if (token === "--out") args.out = path.resolve(argv[++i]);
    else if (token === "--static") args.staticDir = path.resolve(argv[++i]);
    else if (token === "--report") args.report = path.resolve(argv[++i]);
    else if (token === "--base-url") args.baseUrl = argv[++i].replace(/\/+$/, "");
    else if (token === "--expect-empty") args.expectEmpty = true;
  }
  args.staticDir ??= path.join(repoRoot, "ui", ".next", "static");
  args.report ??= path.join(repoRoot, "ui", ".next", "sourcemap-report.json");
  return args;
}

const failures = [];
let checks = 0;

function check(condition, label, detail) {
  checks += 1;
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ""}`);
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function exists(target) {
  try {
    statSync(target);
    return true;
  } catch {
    return false;
  }
}

function walkFiles(directory) {
  if (!exists(directory)) return [];
  const out = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(absolute));
    else out.push(absolute);
  }
  return out;
}

function checkPublicTreeClean(staticDir) {
  console.log("\n[1] Périmètre public livré (ui/.next/static)");
  const files = walkFiles(staticDir);
  const maps = files.filter((file) => file.endsWith(".map"));
  check(
    maps.length === 0,
    "aucun fichier .map dans l'arbre public",
    `${maps.length} trouvé(s): ${maps.slice(0, 3).join(", ")}`
  );

  const offending = [];
  for (const file of files) {
    if (!/\.(js|mjs|cjs|css)$/.test(file)) continue;
    const content = readFileSync(file, "utf8");
    if (/sourceMappingURL/.test(content)) {
      const match = content.match(/sourceMappingURL[^\r\n*]*/)?.[0] ?? "";
      offending.push(`${path.relative(staticDir, file)} (${match.slice(0, 80)})`);
    }
  }
  check(
    offending.length === 0,
    "aucune directive sourceMappingURL (ni adresse ni carte inline) dans les scripts/styles",
    offending.join(" ; ")
  );
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);
  return response.json();
}

/* ------------------------------------------------------------------ */
/* Décodage VLQ des mappings source map (format v3)                   */
/* ------------------------------------------------------------------ */
const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_INDEX = new Map([...BASE64_CHARS].map((char, index) => [char, index]));

function decodeVlqSegment(segment, start) {
  let position = start;
  let value = 0;
  let shift = 0;
  let continuation = true;
  while (continuation) {
    const digit = BASE64_INDEX.get(segment[position++]);
    if (digit === undefined) throw new Error(`VLQ invalide à la position ${position}`);
    continuation = (digit & 32) !== 0;
    value += (digit & 31) << shift;
    shift += 5;
  }
  const negative = (value & 1) === 1;
  return { value: (value >> 1) * (negative ? -1 : 1), next: position };
}

/**
 * Décode les mappings en entrées déjà résolues vers les chaînes `sources`
 * (qui sont les chemins canoniques relatifs au dépôt dans les cartes reçues).
 * Les lignes sont renvoyées en base 1 et les colonnes en base 0 (convention
 * des consommateurs de source maps).
 */
function decodeMappings(map) {
  const mappings = [];
  let generatedLineZeroBased = 0;
  let sourceIndex = 0;
  let originalLineZeroBased = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  for (const line of String(map.mappings ?? "").split(";")) {
    let generatedColumn = 0;
    if (line) {
      for (const segment of line.split(",")) {
        if (!segment) continue;
        const fields = [];
        let cursor = 0;
        while (cursor < segment.length) {
          const decoded = decodeVlqSegment(segment, cursor);
          fields.push(decoded.value);
          cursor = decoded.next;
        }
        let field = 0;
        generatedColumn += fields[field++];

        const entry = {
          generatedLine: generatedLineZeroBased + 1,
          generatedColumn,
          source: null,
          originalLine: null,
          originalColumn: null,
          name: null,
        };

        if (fields.length >= 4) {
          sourceIndex += fields[field++];
          originalLineZeroBased += fields[field++];
          originalColumn += fields[field++];
          entry.source = map.sources?.[sourceIndex] ?? null;
          entry.originalLine = originalLineZeroBased + 1;
          entry.originalColumn = originalColumn;
          if (fields.length >= 5) {
            nameIndex += fields[field++];
            entry.name = map.names?.[nameIndex] ?? null;
          }
        }
        mappings.push(entry);
      }
    }
    generatedLineZeroBased += 1;
  }
  return mappings;
}

/** Résout une position générée via la dernière mapping précédant la colonne. */
function resolveOriginalAt(mappings, generatedLine, generatedColumn) {
  let best = null;
  for (const mapping of mappings) {
    if (mapping.generatedLine > generatedLine) break;
    if (mapping.generatedLine === generatedLine && mapping.generatedColumn <= generatedColumn) {
      best = mapping;
    }
  }
  return best;
}

function loadReceivedMap(record) {
  if (!record.savedPath || !exists(record.savedPath)) return null;
  try {
    return { map: JSON.parse(readFileSync(record.savedPath, "utf8")), mapPath: record.savedPath };
  } catch {
    return null;
  }
}

const ANCHORS = [
  {
    label: "entrée /suivi-des-indicateurs (VueEnsembleView)",
    repoFile: "ui/app/_components/statistiques/views/VueEnsembleView.tsx",
    line: 62,
    column: 16,
    name: "VueEnsembleView",
    reportKey: "suivi-des-indicateurs/page-",
  },
  {
    label: "chunk carte France à la demande (FranceMapSVG)",
    repoFile: "ui/app/_components/statistiques/ui/FranceMapSVG.tsx",
    line: 3,
    column: 16,
    name: "FranceMapSVG",
    reportKey: "6221.",
  },
];

async function verifyPosition(receivedMaps, anchor, baseUrl, reportArtifacts) {
  console.log(`\n[position] ${anchor.label}`);
  const hit = receivedMaps.find((entry) => entry.map.sources?.includes(anchor.repoFile));
  check(Boolean(hit), `la carte reçue contient la source dépôt ${anchor.repoFile}`);
  if (!hit) return;

  const mappings = decodeMappings(hit.map);
  const exact = mappings.find(
    (mapping) =>
      mapping.source === anchor.repoFile &&
      mapping.originalLine === anchor.line &&
      mapping.originalColumn === anchor.column &&
      (!anchor.name || mapping.name === anchor.name)
  );
  check(
    Boolean(exact),
    `position exacte enregistrée ${anchor.repoFile}:${anchor.line}:${anchor.column} (${anchor.name})`,
    exact ? `generated ${exact.generatedLine}:${exact.generatedColumn}` : "aucun mapping correspondant"
  );

  if (exact) {
    const resolved = resolveOriginalAt(mappings, exact.generatedLine, exact.generatedColumn);
    check(
      resolved?.source === anchor.repoFile &&
        resolved.originalLine === anchor.line &&
        resolved.originalColumn === anchor.column,
      "la résolution depuis la carte reçue redonne le fichier, la ligne et la colonne du dépôt",
      `reçu=${resolved?.source}:${resolved?.originalLine}:${resolved?.originalColumn}`
    );
    console.log(
      `    -> generated ${exact.generatedLine}:${exact.generatedColumn} => ${exact.source}:${exact.originalLine}:${exact.originalColumn}${exact.name ? ` (${exact.name})` : ""}`
    );
  }

  const sourceIndex = hit.map.sources.indexOf(anchor.repoFile);
  const sourceContent = hit.map.sourcesContent?.[sourceIndex];
  check(
    typeof sourceContent === "string" && sourceContent.split("\n")[anchor.line - 1]?.includes(anchor.name),
    `sourcesContent de la carte correspond bien au code réel (ligne ${anchor.line})`
  );

  if (baseUrl) {
    const reportArtifact = reportArtifacts.find(
      (artifact) => artifact.repoSources?.includes(anchor.repoFile) && artifact.mapPublicUrl?.includes(anchor.reportKey)
    );
    const assetUrl = reportArtifact?.assetPublicUrl;
    const mapUrl = reportArtifact?.mapPublicUrl ?? `/_next/static/${hit.map.file ?? ""}`;
    if (assetUrl) {
      const response = await fetch(`${baseUrl}${assetUrl}`);
      const body = await response.text();
      check(response.status === 200, `script public servi ${assetUrl} -> 200 (${response.status})`);
      check(!/sourceMappingURL/.test(body), `le script servi ne contient pas de mapping ${assetUrl}`);
      if (exact && exact.generatedLine === 1) {
        const lineLength = body.split("\n")[0]?.length ?? 0;
        check(
          exact.generatedColumn < lineLength,
          `la colonne générée ${exact.generatedColumn} existe bien dans le script public livré (${lineLength} caractères sur la ligne 1)`
        );
      }
    }
    const mapResponse = await fetch(`${baseUrl}${mapUrl}`);
    check(
      mapResponse.status === 404,
      `la carte n'est plus exposée publiquement ${mapUrl} -> 404 (${mapResponse.status})`
    );
  }
}

function finish() {
  console.log(`\n${checks - failures.length}/${checks} vérifications réussies`);
  if (failures.length > 0) {
    console.error(`\nVERIFY_FAILED (${failures.length} échec(s)):\n - ${failures.join("\n - ")}`);
    process.exit(1);
  }
  console.log("VERIFY_OK");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  checkPublicTreeClean(args.staticDir);

  if (args.expectEmpty) {
    console.log("\n[empty] réglages d'envoi vides : aucun upload attendu");
    if (!args.receiver) throw new Error("--receiver requis avec --expect-empty");
    const state = await fetchJson(`${args.receiver}/received`);
    check(state.count === 0, "le récepteur n'a reçu aucune carte", `count=${state.count}`);
    const state2 = await fetchJson(`${args.receiver}/state`);
    check(
      (state2.postRequests ?? 0) === 0,
      "aucune requête POST vers le récepteur",
      `postRequests=${state2.postRequests}`
    );
    finish();
    return;
  }

  if (!args.receiver) throw new Error("--receiver requis (ou --expect-empty)");

  console.log("\n[2] Matériel reçu par le récepteur local");
  const received = await fetchJson(`${args.receiver}/received`);
  console.log(`  récepteur : ${received.count} artefact(s)`);
  check(received.count > 0, "le récepteur a reçu au moins une carte");

  const receivedMaps = [];
  for (const record of received.artifacts ?? []) {
    const loaded = loadReceivedMap(record);
    if (loaded) receivedMaps.push({ ...loaded, record });
  }
  check(receivedMaps.length === received.count, "toutes les cartes reçues sont lisibles (JSON v3)");

  for (const entry of receivedMaps) {
    const hasRepoSource = (entry.map.sources ?? []).some(
      (source) => typeof source === "string" && (source.startsWith("ui/") || source.startsWith("shared/"))
    );
    check(hasRepoSource, `carte envoyée ${entry.record.filename ?? entry.record.mapUrl} contient une source ui/shared`);
  }

  let report = null;
  if (exists(args.report)) {
    report = JSON.parse(readFileSync(args.report, "utf8"));
    console.log(
      `\n[3] Rapport de build : ${report.counts?.eligible} cartes éligibles / ${report.counts?.maps} analysées`
    );
    check(
      report.counts?.eligible === received.count,
      "le nombre de cartes reçues correspond exactement aux chunks éligibles du build",
      `report=${report.counts?.eligible} received=${received.count}`
    );

    const eligibleBasenames = new Set(
      (report.artifacts ?? []).filter((a) => a.eligible).map((a) => path.basename(a.mapPublicUrl))
    );
    const receivedBasenames = new Set(
      (received.artifacts ?? []).map((r) => path.basename(r.filename ?? r.mapUrl ?? ""))
    );
    const missing = [...eligibleBasenames].filter((name) => !receivedBasenames.has(name));
    check(
      missing.length === 0,
      "chaque chunk éligible a bien été envoyé (nom de carte correspondant)",
      missing.join(", ")
    );

    // Les chunks purement tiers/runtime ne doivent jamais être envoyés.
    const vendorNames = (report.artifacts ?? [])
      .filter((a) => !a.eligible)
      .map((a) => path.basename(a.mapPublicUrl))
      .filter(
        (name) =>
          /^(framework-|webpack-|polyfills-)/.test(name) ||
          name.includes("react-dsfr") ||
          name.startsWith("1672-") ||
          name.startsWith("428-")
      );
    const leaked = vendorNames.filter((name) => receivedBasenames.has(name));
    check(
      leaked.length === 0,
      "aucune carte de chunk purement tiers/runtime (framework/webpack/DSFR) n'a été uploadée",
      leaked.join(", ")
    );
  }

  // Le chunk d'entrée global Sentry contient aussi les sources de sentryOptions.
  const sentryEntry = receivedMaps.find((entry) => entry.map.sources?.includes("ui/common/sentryOptions.ts"));
  check(Boolean(sentryEntry), "le chunk d'entrée Sentry (main-app) avec ui/common/sentryOptions.ts a été reçu");
  const sharedPolicy = receivedMaps.find((entry) =>
    entry.map.sources?.includes("shared/observability/sentryPolicy.ts")
  );
  check(Boolean(sharedPolicy), "une source shared (observability/sentryPolicy.ts) est présente dans une carte reçue");

  console.log("\n[4] Résolution exacte des positions (fichier / ligne / colonne)");
  for (const anchor of ANCHORS) {
    await verifyPosition(receivedMaps, anchor, args.baseUrl, report?.artifacts ?? []);
  }

  finish();
}

main().catch((error) => {
  console.error("VERIFY_ERROR", error);
  process.exit(1);
});

export { decodeMappings, resolveOriginalAt };
