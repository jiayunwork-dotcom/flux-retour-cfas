import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Pipeline de livraison des source maps du build UI.
 *
 * Le build Next produit des cartes à côté des scripts et styles publics dans
 * `ui/.next/static`. Ce module :
 *  - classe chaque source d'une carte entre code du dépôt (`ui/` ou `shared/`),
 *    dépendance (`node_modules`) et code du bundleur / runtime ;
 *  - ne retient que les cartes contenant au moins une source du dépôt ;
 *  - canonise les chemins de sources du dépôt en chemins relatifs à la racine
 *    du dépôt (`ui/...`, `shared/...`) pour l'envoi au récepteur Sentry ;
 *  - nettoie la arborescence publique (suppression des `.map` et des directives
 *    `sourceMappingURL`) après l'envoi.
 *
 * Aucune de ces fonctions ne dépend de Next ou de Sentry : elles sont testées
 * par vitest et appelées par `scripts/sourcemaps/postbuild.ts`.
 */

export type SourceKind = "repo-ui" | "repo-shared" | "dependency" | "runtime" | "other";

export interface ClassifiedSource {
  /** Chaîne telle qu'écrite dans `sources` de la carte. */
  raw: string;
  kind: SourceKind;
  /** Chemin POSIX relatif à la racine du dépôt pour une source `ui/` ou `shared/`. */
  repoRelativePath?: string;
  /** Chemin absolu résolu (après canonicalisation des liens symboliques si possible). */
  absolutePath?: string;
}

export interface SourceMapV3 {
  version: number;
  sources: string[];
  sourcesContent?: (string | null)[];
  names?: (string | null)[];
  mappings: string;
  file?: string;
  sourceRoot?: string;
  [key: string]: unknown;
}

export interface MapArtifact {
  /** Chemin absolu du fichier `.map` sur disque (avant nettoyage). */
  mapPath: string;
  /** Chemin absolu du script / style associé (`x.js.map` -> `x.js`). */
  assetPath: string;
  /** Chemin de la carte relatif à `static`, en POSIX. */
  mapRelativePath: string;
  /** URL publique de la carte (`/_next/static/...`). */
  mapPublicUrl: string;
  /** URL publique du script / style associé. */
  assetPublicUrl: string;
  map: SourceMapV3;
  sources: ClassifiedSource[];
  /** La carte doit-elle être envoyée : contient une source `ui/` ou `shared/`. */
  eligible: boolean;
  /** Carte dont les sources du dépôt sont canonisées en chemins relatifs. */
  canonicalMap: SourceMapV3;
}

export interface SanitizeResult {
  strippedComments: { path: string; kind: "js" | "css" }[];
  deletedMaps: string[];
}

export type UploadTransport = "sentry" | "generic" | "none";

export interface UploadConfig {
  transport: UploadTransport;
  release: string;
  /** Mode Sentry standard. */
  sentryUrl?: string;
  authToken?: string;
  org?: string;
  project?: string;
  /** Mode récepteur générique (tests terminaux / récepteur local). */
  genericUrl?: string;
}

export interface UploadResult {
  artifact: string;
  transport: UploadTransport;
  status: number;
  endpoint: string;
  bytes: number;
}

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

/** Racine du dépôt par défaut : ce fichier est `<repo>/ui/common/sourcemaps/`. */
export function defaultRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..");
}

export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Résout le vrai chemin d'une source quand le fichier existe (notamment les
 * workspace symlink `node_modules/shared` -> `../shared`), sinon conserve le
 * chemin normalisé sans disque.
 */
function resolveRealPath(candidate: string): string {
  try {
    if (existsSync(candidate)) {
      return realpathSync(candidate);
    }
  } catch {
    // On retombe sur le chemin lexical.
  }
  return path.normalize(candidate);
}

interface ResolvedSource {
  candidate: string;
  /** La source est un module virtuel du runtime webpack / du bundleur. */
  virtualRuntime: boolean;
  /** Base de résolution des chemins relatifs. `ui` = racine Next (`_N_E`). */
  base: "ui" | "map";
}

/**
 * Découpe une chaîne `sources` de carte webpack/Next en un chemin résoluble.
 * Le préfixe `webpack://_N_E/` désigne le répertoire `ui/` (le `dir` passé à
 * Next) ; les sources `../shared/...` remontent donc bien à `<repo>/shared`.
 */
function resolveSourceString(raw: string): ResolvedSource {
  const value = raw.trim();

  // Forme observée pour les modules internes de Next :
  // "webpack://_N_E/ignored|/workspace/node_modules/next/dist/lib|..."
  if (value.includes("|")) {
    const absoluteSegment = value
      .split("|")
      .map((segment) => segment.trim())
      .find((segment) => path.isAbsolute(segment));
    if (absoluteSegment) {
      return { candidate: absoluteSegment, virtualRuntime: false, base: "map" };
    }
  }

  if (value.startsWith("webpack://_N_E/")) {
    return { candidate: value.slice("webpack://_N_E/".length), virtualRuntime: false, base: "ui" };
  }
  if (value.startsWith("webpack://_N_E")) {
    const rest = value.slice("webpack://_N_E".length).replace(/^\/+/, "");
    return { candidate: rest, virtualRuntime: rest === "" || rest.startsWith("?"), base: "ui" };
  }
  if (value.startsWith("webpack://")) {
    const rest = value.slice("webpack://".length);
    if (rest.startsWith("_N_E/")) {
      return { candidate: rest.slice("_N_E/".length), virtualRuntime: false, base: "ui" };
    }
    return {
      candidate: rest.replace(/^\/\//, ""),
      virtualRuntime: rest.startsWith("webpack/"),
      base: "map",
    };
  }
  if (value.startsWith("file://")) {
    try {
      return { candidate: fileURLToPath(value), virtualRuntime: false, base: "map" };
    } catch {
      return { candidate: value, virtualRuntime: true, base: "map" };
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    // `data:` ou autre schéma : pas une source fichier du dépôt.
    return { candidate: value, virtualRuntime: true, base: "map" };
  }
  return { candidate: value, virtualRuntime: false, base: "map" };
}

function stripQueryAndHash(candidate: string): string {
  return candidate.split(/[?#]/, 1)[0] ?? candidate;
}

/**
 * Classifie une source de carte. La décision repose sur le chemin absolu
 * résolu (jamais sur le seul nom de fichier) : un fichier du dépôt et un
 * fichier de dépendance portant le même nom, voire le même contenu, restent
 * distincts.
 *
 * `verifyExistence` active une garde supplémentaire utile en production : les
 * cartes des dépendances peuvent contenir des sources chaînées (issues de leur
 * propre `.map`) dont le préfixe `node_modules` a disparu, par exemple
 * `webpack://_N_E/src/Tabs.tsx` pour `@codegouvfr/react-dsfr`. Un tel chemin
 * lexicalement sous `ui/` mais absent du dépôt n'est PAS une source du dépôt.
 */
export function classifySource(
  raw: string,
  options: { repoRoot: string; uiDir?: string; mapDir: string; verifyExistence?: boolean }
): ClassifiedSource {
  const repoRoot = path.resolve(options.repoRoot);
  const uiDir = path.resolve(options.uiDir ?? path.join(repoRoot, "ui"));
  const mapDir = path.resolve(options.mapDir);
  const verifyExistence = options.verifyExistence ?? false;

  const resolved = resolveSourceString(raw);
  const withoutQuery = stripQueryAndHash(resolved.candidate);

  if (resolved.virtualRuntime || withoutQuery === "") {
    return { raw, kind: "runtime" };
  }

  // Modules runtime webpack (`webpack/bootstrap`, `webpack/runtime/...`).
  if (withoutQuery.startsWith("webpack/")) {
    return { raw, kind: "runtime" };
  }

  const baseDir = resolved.base === "ui" ? uiDir : mapDir;
  const absoluteCandidate = path.isAbsolute(withoutQuery) ? withoutQuery : path.resolve(baseDir, withoutQuery);

  const absolutePath = resolveRealPath(absoluteCandidate);
  const segments = absolutePath.split(path.sep);

  // Toute source située dans un arbre `node_modules` est une dépendance, même
  // si elle a le même nom qu'un fichier du dépôt.
  if (segments.includes("node_modules")) {
    return { raw, kind: "dependency", absolutePath };
  }

  const sharedDir = path.join(repoRoot, "shared");
  if (isInside(absolutePath, sharedDir)) {
    if (verifyExistence && !existsSync(absolutePath)) {
      return { raw, kind: "other", absolutePath };
    }
    return {
      raw,
      kind: "repo-shared",
      absolutePath,
      repoRelativePath: toPosix(path.relative(repoRoot, absolutePath)),
    };
  }

  const uiRoot = path.join(repoRoot, "ui");
  if (isInside(absolutePath, uiRoot)) {
    if (verifyExistence && !existsSync(absolutePath)) {
      // Source chaînée d'une dépendance (ex. `@codegouvfr/react-dsfr/src/*`)
      // ou chemin généré : ne doit pas être reconnue comme source du dépôt.
      return { raw, kind: "other", absolutePath };
    }
    return {
      raw,
      kind: "repo-ui",
      absolutePath,
      repoRelativePath: toPosix(path.relative(repoRoot, absolutePath)),
    };
  }

  return { raw, kind: "other", absolutePath };
}

/** Remplace les sources du dépôt par leur chemin relatif canonique. */
export function canonicalizeMap(map: SourceMapV3, sources: ClassifiedSource[]): SourceMapV3 {
  const canonicalSources = map.sources.map((raw, index) => {
    const classified = sources[index];
    if (classified?.kind === "repo-ui" || classified?.kind === "repo-shared") {
      return classified.repoRelativePath ?? raw;
    }
    return raw;
  });
  return { ...map, sources: canonicalSources };
}

export function walkFiles(directory: string, predicate?: (file: string) => boolean): string[] {
  if (!existsSync(directory)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(absolute, predicate));
    } else if (!predicate || predicate(absolute)) {
      results.push(absolute);
    }
  }
  return results.sort();
}

/**
 * Analyse toutes les cartes sous `staticDir` et construit le plan de livraison.
 * Une carte est éligible dès qu'au moins une source pointe vers `ui/` ou
 * `shared/` : les chunks mixtes (code du dépôt + tiers) sont conservés intacts
 * (seules les chaînes de sources sont canonisées).
 */
export function planArtifacts(
  staticDir: string,
  repoRoot: string,
  options: { verifyExistence?: boolean } = {}
): MapArtifact[] {
  const resolvedStatic = path.resolve(staticDir);
  const uiDir = path.join(repoRoot, "ui");
  const mapFiles = walkFiles(resolvedStatic, (file) => file.endsWith(".map"));

  return mapFiles.map((mapPath) => {
    const map = JSON.parse(readFileSync(mapPath, "utf8")) as SourceMapV3;
    if (map.version !== 3 || !Array.isArray(map.sources)) {
      throw new Error(`Carte source invalide (version/sources) : ${mapPath}`);
    }

    const mapRelativePath = toPosix(path.relative(resolvedStatic, mapPath));
    const assetPath = mapPath.slice(0, -".map".length);
    const assetRelativePath = toPosix(path.relative(resolvedStatic, assetPath));
    const mapDir = path.dirname(mapPath);

    const sources = map.sources.map((raw) =>
      classifySource(raw, { repoRoot, uiDir, mapDir, verifyExistence: options.verifyExistence })
    );
    const eligible = sources.some((source) => source.kind === "repo-ui" || source.kind === "repo-shared");
    const canonicalMap = canonicalizeMap(map, sources);

    return {
      mapPath,
      assetPath,
      mapRelativePath,
      mapPublicUrl: `/_next/static/${mapRelativePath}`,
      assetPublicUrl: `/_next/static/${assetRelativePath}`,
      map,
      sources,
      eligible,
      canonicalMap,
    };
  });
}

// La directive est normalement sur sa propre ligne (webpack l'ajoute après un
// \n), mais on accepte aussi une directive accolée au code sur la même ligne.
const JS_SOURCE_MAPPING_DIRECTIVE = /[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*/g;
const CSS_SOURCE_MAPPING_DIRECTIVE = /\/\*[#@][ \t]*sourceMappingURL=[^*]*\*\/[ \t]*/g;

export function stripSourceMappingUrl(content: string, kind: "js" | "css"): string {
  const regex = kind === "js" ? JS_SOURCE_MAPPING_DIRECTIVE : CSS_SOURCE_MAPPING_DIRECTIVE;
  return content.replace(regex, "");
}

/**
 * Retire toutes les directives `sourceMappingURL` des scripts/styles publics
 * puis supprime les fichiers `.map` du arbre statique. À appeler APRÈS l'envoi.
 */
export function sanitizeStaticDir(staticDir: string): SanitizeResult {
  const resolvedStatic = path.resolve(staticDir);
  const result: SanitizeResult = { strippedComments: [], deletedMaps: [] };

  for (const file of walkFiles(resolvedStatic)) {
    if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) {
      const original = readFileSync(file, "utf8");
      const cleaned = stripSourceMappingUrl(original, "js");
      if (cleaned !== original) {
        writeFileSync(file, cleaned);
        result.strippedComments.push({ path: file, kind: "js" });
      }
    } else if (file.endsWith(".css")) {
      const original = readFileSync(file, "utf8");
      const cleaned = stripSourceMappingUrl(original, "css");
      if (cleaned !== original) {
        writeFileSync(file, cleaned);
        result.strippedComments.push({ path: file, kind: "css" });
      }
    } else if (file.endsWith(".map")) {
      unlinkSync(file);
      result.deletedMaps.push(file);
    }
  }

  return result;
}

/**
 * Résout la configuration d'envoi à partir de l'environnement.
 * - `SENTRY_URL` + jeton + org + project : protocole Sentry standard (pointé
 *   vers un récepteur local via `SENTRY_URL`).
 * - `UI_SOURCEMAP_RECEIVER_URL` : récepteur générique utilisé par la
 *   régression terminale.
 * - aucune configuration : aucun envoi (la livraison nettoyée reste identique).
 */
export function resolveUploadConfig(env: Record<string, string | undefined>): UploadConfig {
  const release = env.SENTRY_RELEASE || env.NEXT_PUBLIC_VERSION || "0.0.0-unversioned";

  if (env.SENTRY_URL && env.SENTRY_AUTH_TOKEN && env.SENTRY_ORG && env.SENTRY_PROJECT) {
    return {
      transport: "sentry",
      release,
      sentryUrl: env.SENTRY_URL.replace(/\/+$/, ""),
      authToken: env.SENTRY_AUTH_TOKEN,
      org: env.SENTRY_ORG,
      project: env.SENTRY_PROJECT,
    };
  }

  if (env.UI_SOURCEMAP_RECEIVER_URL) {
    return { transport: "generic", release, genericUrl: env.UI_SOURCEMAP_RECEIVER_URL };
  }

  return { transport: "none", release };
}

export function sentryFilesEndpoint(config: UploadConfig): string {
  if (!config.sentryUrl || !config.org || !config.project) {
    throw new Error("Configuration Sentry incomplète");
  }
  const org = encodeURIComponent(config.org);
  const project = encodeURIComponent(config.project);
  const release = encodeURIComponent(config.release);
  return `${config.sentryUrl}/api/0/projects/${org}/${project}/releases/${release}/files/`;
}

async function uploadSentry(
  artifact: MapArtifact,
  config: UploadConfig,
  fetchImpl: typeof fetch
): Promise<UploadResult> {
  const endpoint = sentryFilesEndpoint(config);
  const filename = path.basename(artifact.mapRelativePath);
  const body = JSON.stringify(artifact.canonicalMap);
  const form = new FormData();
  form.append("file", new Blob([body], { type: "application/json" }), filename);

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.authToken}` },
    body: form,
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Upload Sentry refusé pour ${filename} : ${response.status} ${detail.slice(0, 500)}`);
  }

  return {
    artifact: artifact.mapPublicUrl,
    transport: "sentry",
    status: response.status,
    endpoint,
    bytes: Buffer.byteLength(body),
  };
}

async function uploadGeneric(
  artifact: MapArtifact,
  config: UploadConfig,
  fetchImpl: typeof fetch
): Promise<UploadResult> {
  if (!config.genericUrl) throw new Error("URL du récepteur générique absente");
  const body = JSON.stringify(artifact.canonicalMap);

  const response = await fetchImpl(config.genericUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-sourcemap-release": config.release,
      "x-sourcemap-map": artifact.mapPublicUrl,
      "x-sourcemap-asset": artifact.assetPublicUrl,
    },
    body,
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Upload récepteur refusé pour ${artifact.mapPublicUrl} : ${response.status} ${detail.slice(0, 500)}`
    );
  }

  return {
    artifact: artifact.mapPublicUrl,
    transport: "generic",
    status: response.status,
    endpoint: config.genericUrl,
    bytes: Buffer.byteLength(body),
  };
}

/** Envoie les cartes éligibles, une par chunk public réellement construit. */
export async function uploadPlan(
  artifacts: MapArtifact[],
  config: UploadConfig,
  options: { fetchImpl?: typeof fetch; log?: (message: string) => void } = {}
): Promise<UploadResult[]> {
  if (config.transport === "none") return [];
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? (() => {});
  const eligible = artifacts.filter((artifact) => artifact.eligible);
  const results: UploadResult[] = [];

  for (const artifact of eligible) {
    const result =
      config.transport === "sentry"
        ? await uploadSentry(artifact, config, fetchImpl)
        : await uploadGeneric(artifact, config, fetchImpl);
    results.push(result);
    log(`[sourcemaps] envoyé ${artifact.mapPublicUrl} -> ${config.transport} (${result.bytes} o)`);
  }

  return results;
}

/** Utile aux tests / diagnostics : taille d'un fichier sans duplication. */
export function fileSize(file: string): number {
  return statSync(file).size;
}
