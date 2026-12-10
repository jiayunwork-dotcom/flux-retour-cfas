#!/usr/bin/env node
/**
 * Récepteur local de source maps pour la régression terminale de Flux Retour.
 *
 * Il implémente le protocole de dépôt Sentry utilisé par le pipeline UI :
 *   POST /api/0/projects/:org/:project/releases/:release/files/  (multipart, champ `file`)
 * ainsi qu'un point générique :
 *   POST /ingest-map  (carte JSON brute, en-têtes x-sourcemap-*)
 *
 * Les artefacts reçus sont écrits sous `--out` et leur métadonnées sont
 * exposées sur `GET /received` (et `GET /state`). Le serveur imprime
 * `RECEIVER_READY url=... port=...` dès qu'il écoute.
 *
 * Aucune dépendance externe : Node 22+ (Fetch/FormData globaux).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  const args = { port: 0, out: path.join(path.dirname(fileURLToPath(import.meta.url)), ".received") };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--port") args.port = Number(argv[++i] ?? "0");
    else if (token === "--out") args.out = path.resolve(argv[++i] ?? args.out);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
mkdirSync(args.out, { recursive: true });
const manifestPath = path.join(args.out, "manifest.json");

/** @type {Array<Record<string, unknown>>} */
const artifacts = [];
let postRequests = 0;

function persistManifest() {
  writeFileSync(manifestPath, `${JSON.stringify({ receivedAt: new Date().toISOString(), artifacts }, null, 2)}\n`);
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function safeName(name) {
  return path.basename(String(name || "artifact.map")).replace(/[^A-Za-z0-9._-]/g, "_");
}

async function handleSentryUpload(request, response, urlPath) {
  const match = urlPath.match(/^\/api\/0\/projects\/([^/]+)\/([^/]+)\/releases\/([^/]+)\/files\/?$/);
  if (!match) {
    sendJson(response, 404, { error: "unknown sentry endpoint" });
    return;
  }
  const [, org, project, release] = match.map((segment) => decodeURIComponent(segment));
  const body = await readBody(request);

  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (["content-length", "host", "connection", "transfer-encoding"].includes(key)) continue;
    if (typeof value === "string") headers.set(key, value);
  }

  let form;
  try {
    const webRequest = new Request(`http://127.0.0.1${urlPath}`, { method: "POST", headers, body });
    form = await webRequest.formData();
  } catch (error) {
    sendJson(response, 400, { error: `multipart invalide : ${String(error)}` });
    return;
  }

  const saved = [];
  for (const [field, value] of form.entries()) {
    if (!(value instanceof File)) continue;
    const bytes = Buffer.from(await value.arrayBuffer());
    const filename = safeName(value.name || `${field}.map`);
    const directory = path.join(args.out, "sentry", org, project, release);
    mkdirSync(directory, { recursive: true });
    const savedPath = path.join(directory, filename);
    writeFileSync(savedPath, bytes);

    let sourceCount = 0;
    let repoSources = [];
    try {
      const map = JSON.parse(bytes.toString("utf8"));
      sourceCount = Array.isArray(map.sources) ? map.sources.length : 0;
      repoSources = (map.sources ?? []).filter(
        (source) => typeof source === "string" && (source.startsWith("ui/") || source.startsWith("shared/"))
      );
    } catch {
      // Ce n'est pas une carte JSON : on conserve l'artefact brut.
    }

    const record = {
      id: `${Date.now()}-${artifacts.length + 1}`,
      transport: "sentry",
      receivedAt: new Date().toISOString(),
      org,
      project,
      release,
      field,
      filename,
      contentType: value.type || "application/octet-stream",
      bytes: bytes.length,
      sourceCount,
      repoSources,
      savedPath,
    };
    artifacts.push(record);
    saved.push(record);
    console.log(
      `RECEIVER_MAP sentry ${org}/${project}/${release} ${filename} (${bytes.length} o, ${repoSources.length} sources dépôt)`
    );
  }

  postRequests += 1;
  persistManifest();
  sendJson(response, 201, { id: saved[0]?.id ?? null, artifacts: saved });
}

async function handleGenericIngest(request, response) {
  const body = await readBody(request);
  postRequests += 1;

  const artifactHeader = request.headers["x-sourcemap-artifact"] ?? "unknown";
  const mapHeader = request.headers["x-sourcemap-map"] ?? "unknown";
  const release = request.headers["x-sourcemap-release"] ?? "unknown";
  const contentType = request.headers["content-type"] ?? "";

  let map = null;
  if (contentType.includes("application/json")) {
    try {
      map = JSON.parse(body.toString("utf8"));
    } catch {
      map = null;
    }
  }

  const filename = safeName(mapHeader.split("/").pop() || `generic-${artifacts.length + 1}.map`);
  const directory = path.join(args.out, "generic", String(release).replace(/[^A-Za-z0-9._-]/g, "_"));
  mkdirSync(directory, { recursive: true });
  const savedPath = path.join(directory, filename);
  writeFileSync(savedPath, body);

  const repoSources =
    map && Array.isArray(map.sources)
      ? map.sources.filter(
          (source) => typeof source === "string" && (source.startsWith("ui/") || source.startsWith("shared/"))
        )
      : [];

  const record = {
    id: `${Date.now()}-${artifacts.length + 1}`,
    transport: "generic",
    receivedAt: new Date().toISOString(),
    release,
    artifact: artifactHeader,
    mapUrl: mapHeader,
    filename,
    contentType,
    bytes: body.length,
    sourceCount: map?.sources?.length ?? 0,
    repoSources,
    savedPath,
  };
  artifacts.push(record);
  persistManifest();
  console.log(`RECEIVER_MAP generic ${filename} (${body.length} o, ${repoSources.length} sources dépôt)`);
  sendJson(response, 201, { id: record.id });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const urlPath = url.pathname;
  console.log(`RECEIVER_REQ ${request.method} ${urlPath}`);

  try {
    if (request.method === "GET" && urlPath === "/healthz") {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "GET" && urlPath === "/received") {
      sendJson(response, 200, { count: artifacts.length, artifacts });
      return;
    }
    if (request.method === "GET" && urlPath === "/state") {
      sendJson(response, 200, { artifacts: artifacts.length, postRequests });
      return;
    }
    if (request.method === "POST" && urlPath === "/ingest-map") {
      await handleGenericIngest(request, response);
      return;
    }
    if (request.method === "POST" && urlPath.startsWith("/api/0/projects/")) {
      await handleSentryUpload(request, response, urlPath);
      return;
    }
    sendJson(response, 404, { error: "not found", path: urlPath });
  } catch (error) {
    console.error("RECEIVER_ERROR", error);
    if (!response.headersSent) sendJson(response, 500, { error: String(error) });
  }
});

server.listen(args.port, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : args.port;
  const url = `http://127.0.0.1:${port}`;
  console.log(`RECEIVER_READY url=${url} port=${port} out=${args.out}`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
