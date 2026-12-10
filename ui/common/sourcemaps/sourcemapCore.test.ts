import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  canonicalizeMap,
  classifySource,
  defaultRepoRoot,
  planArtifacts,
  resolveUploadConfig,
  sanitizeStaticDir,
  sentryFilesEndpoint,
  stripSourceMappingUrl,
  uploadPlan,
  type MapArtifact,
  type SourceMapV3,
} from "./sourcemapCore";

const repoRoot = defaultRepoRoot();
const uiDir = path.join(repoRoot, "ui");
const mapDir = path.join(uiDir, ".next", "static", "chunks");

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mna-sourcemap-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("classifySource", () => {
  it("reconnaît une source ui via le préfixe webpack://_N_E", () => {
    const result = classifySource("webpack://_N_E/./app/_components/statistiques/ui/FranceMapSVG.tsx", {
      repoRoot,
      mapDir,
    });
    expect(result.kind).toBe("repo-ui");
    expect(result.repoRelativePath).toBe("ui/app/_components/statistiques/ui/FranceMapSVG.tsx");
  });

  it("reconnaît une source shared qui remonte de ui/../shared", () => {
    const result = classifySource("webpack://_N_E/../shared/observability/sentryPolicy.ts", {
      repoRoot,
      mapDir,
    });
    expect(result.kind).toBe("repo-shared");
    expect(result.repoRelativePath).toBe("shared/observability/sentryPolicy.ts");
  });

  it("classe une dépendance node_modules comme dépendance, pas comme source dépôt", () => {
    const result = classifySource("webpack://_N_E/../node_modules/react/index.js", { repoRoot, mapDir });
    expect(result.kind).toBe("dependency");
    expect(result.repoRelativePath).toBeUndefined();
  });

  it("distingue deux fichiers同名同内容 selon leur position réelle", () => {
    // Un fichier du dépôt et une dépendance portant le même nom.
    const inRepo = classifySource("webpack://_N_E/./common/utils/stringUtils.ts", { repoRoot, mapDir });
    const inDependency = classifySource("webpack://_N_E/../node_modules/identical-dup/stringUtils.ts", {
      repoRoot,
      mapDir,
    });

    expect(inRepo.kind).toBe("repo-ui");
    expect(inRepo.repoRelativePath).toBe("ui/common/utils/stringUtils.ts");
    expect(inDependency.kind).toBe("dependency");
    expect(inDependency.repoRelativePath).toBeUndefined();
    // Même contenu éventuel : la décision reste sur le chemin, pas le nom.
    expect(path.basename(inRepo.absolutePath ?? "")).toBe(path.basename(inDependency.absolutePath ?? ""));
  });

  it("traite la forme « ignored|chemin absolu node_modules » des modules Next", () => {
    const result = classifySource(
      "webpack://_N_E/ignored|/workspace/node_modules/next/dist/lib|private-next-instrumentation-client",
      { repoRoot, mapDir }
    );
    expect(result.kind).toBe("dependency");
  });

  it("classe le runtime webpack et les modules internes Next comme non dépôt", () => {
    expect(classifySource("webpack://_N_E/webpack/runtime/load script", { repoRoot, mapDir }).kind).toBe("runtime");
    expect(classifySource("webpack://_N_E/?4b48", { repoRoot, mapDir }).kind).toBe("runtime");
    const nextInternal = classifySource("webpack://_N_E/../../src/client/webpack.ts", { repoRoot, mapDir });
    expect(["runtime", "other"]).toContain(nextInternal.kind);
    expect(nextInternal.kind).not.toBe("repo-ui");
    expect(nextInternal.kind).not.toBe("repo-shared");
  });

  it("reconnaît un chemin absolu direct vers shared", () => {
    const result = classifySource(`${path.join(repoRoot, "shared", "utils", "phone.ts")}`, { repoRoot, mapDir });
    expect(result.kind).toBe("repo-shared");
    expect(result.repoRelativePath).toBe("shared/utils/phone.ts");
  });

  it("avec vérification d'existence, refuse une source chaînée de dépendance au chemin fantôme ui/src", () => {
    // Cas réel : @codegouvfr/react-dsfr publie Tabs.js + Tabs.js.map dont la
    // source d'origine est src/Tabs.tsx ; la carte finale la ré-étiquette
    // webpack://_N_E/src/Tabs.tsx, qui n'existe PAS dans ui/.
    const phantom = classifySource("webpack://_N_E/src/Tabs.tsx", {
      repoRoot,
      mapDir,
      verifyExistence: true,
    });
    expect(phantom.kind).toBe("other");
    expect(phantom.repoRelativePath).toBeUndefined();

    // Une vraie source du dépôt existe bien sur disque et reste reconnue.
    const real = classifySource("webpack://_N_E/./app/_components/statistiques/ui/FranceMapSVG.tsx", {
      repoRoot,
      mapDir,
      verifyExistence: true,
    });
    expect(real.kind).toBe("repo-ui");
    expect(real.repoRelativePath).toBe("ui/app/_components/statistiques/ui/FranceMapSVG.tsx");
  });
});

describe("canonicalizeMap", () => {
  it("remplace uniquement les sources du dépôt par des chemins relatifs", () => {
    const map: SourceMapV3 = {
      version: 3,
      mappings: "AAAA",
      sources: [
        "webpack://_N_E/./common/sentryOptions.ts",
        "webpack://_N_E/../node_modules/react/index.js",
        "webpack://_N_E/webpack/runtime/global",
      ],
    };
    const classified = map.sources.map((raw) => classifySource(raw, { repoRoot, mapDir }));
    const canonical = canonicalizeMap(map, classified);

    expect(canonical.sources).toEqual([
      "ui/common/sentryOptions.ts",
      "webpack://_N_E/../node_modules/react/index.js",
      "webpack://_N_E/webpack/runtime/global",
    ]);
  });
});

describe("stripSourceMappingUrl", () => {
  it("retire la directive de fin de script JS", () => {
    const js = "const x=1;\n//# sourceMappingURL=6221.abc.js.map\n";
    expect(stripSourceMappingUrl(js, "js")).toBe("const x=1;\n\n");
    expect(stripSourceMappingUrl("const x=1;//# sourceMappingURL=data:application/json;base64,AAAA", "js")).toBe(
      "const x=1;"
    );
  });

  it("retire la directive de fin de style CSS", () => {
    const css = ".a{color:red}\n/*# sourceMappingURL=0036.css.map */\n";
    expect(stripSourceMappingUrl(css, "css")).toBe(".a{color:red}\n\n");
  });

  it("ne touche pas au code sans directive", () => {
    expect(stripSourceMappingUrl("const x=1;", "js")).toBe("const x=1;");
    expect(stripSourceMappingUrl(".a{color:red}", "css")).toBe(".a{color:red}");
  });
});

describe("planArtifacts + sanitizeStaticDir (fixtures)", () => {
  function writeChunk(staticDir: string, relativeJs: string, map: SourceMapV3, jsContent = "/* chunk */\n"): void {
    const jsPath = path.join(staticDir, relativeJs);
    mkdirSync(path.dirname(jsPath), { recursive: true });
    writeFileSync(jsPath, jsContent);
    writeFileSync(`${jsPath}.map`, `${JSON.stringify(map)}\n`);
  }

  it("sélectionne les chunks mixtes contenant du code ui/shared et ignore les chunks tiers/runtime", () => {
    const root = makeTmpDir();
    const staticDir = path.join(root, "ui", ".next", "static");

    // Chunk de la page stats : code ui + shared + tiers mélangés.
    writeChunk(staticDir, "chunks/app/suivi-des-indicateurs/page-hash.js", {
      version: 3,
      mappings: "AAAA",
      sources: [
        "webpack://_N_E/./app/suivi-des-indicateurs/page.tsx",
        "webpack://_N_E/./app/_components/statistiques/views/VueEnsembleView.tsx",
        "webpack://_N_E/../shared/observability/sentryPolicy.ts",
        "webpack://_N_E/../node_modules/react/index.js",
      ],
      sourcesContent: ["page", "view", "policy", "react"],
    });

    // Chunk de la carte France : un seul module ui.
    writeChunk(staticDir, "chunks/6221-map-hash.js", {
      version: 3,
      mappings: "BBBB",
      sources: ["webpack://_N_E/./app/_components/statistiques/ui/FranceMapSVG.tsx"],
      sourcesContent: ["map"],
    });

    // Chunk purement tiers.
    writeChunk(staticDir, "chunks/framework-hash.js", {
      version: 3,
      mappings: "CCCC",
      sources: ["webpack://_N_E/../node_modules/react-dom/cjs/react-dom.production.min.js"],
    });

    // Chunk purement runtime bundler.
    writeChunk(staticDir, "chunks/webpack-hash.js", {
      version: 3,
      mappings: "DDDD",
      sources: ["webpack://_N_E/webpack/runtime/load script", "webpack://_N_E/webpack/bootstrap"],
    });

    const artifacts = planArtifacts(staticDir, root);
    const byName = Object.fromEntries(artifacts.map((artifact) => [path.basename(artifact.mapPath), artifact]));

    expect(artifacts).toHaveLength(4);
    expect(byName["page-hash.js.map"].eligible).toBe(true);
    expect(byName["6221-map-hash.js.map"].eligible).toBe(true);
    expect(byName["framework-hash.js.map"].eligible).toBe(false);
    expect(byName["webpack-hash.js.map"].eligible).toBe(false);

    const page = byName["page-hash.js.map"];
    expect(page.canonicalMap.sources).toContain("ui/app/_components/statistiques/views/VueEnsembleView.tsx");
    expect(page.canonicalMap.sources).toContain("shared/observability/sentryPolicy.ts");
    // La source tierce reste identifiée comme dépendance et non canonisée.
    expect(page.canonicalMap.sources).toContain("webpack://_N_E/../node_modules/react/index.js");
    expect(page.assetPublicUrl).toBe("/_next/static/chunks/app/suivi-des-indicateurs/page-hash.js");
  });

  it("avec vérification d'existence, un chunk DSFR aux sources chaînées src/* n'est pas éligible", () => {
    const root = makeTmpDir();
    const staticDir = path.join(root, "ui", ".next", "static");
    // La vraie source du dépôt existe.
    mkdirSync(path.join(root, "ui", "common"), { recursive: true });
    writeFileSync(path.join(root, "ui", "common", "realSegment.ts"), "export const real = 1;\n");

    // Chunk mixte : une vraie source ui + une source DSFR chaînée fantôme.
    writeChunk(staticDir, "chunks/mixed-hash.js", {
      version: 3,
      mappings: "A",
      sources: [
        "webpack://_N_E/./common/realSegment.ts",
        "webpack://_N_E/src/Tabs.tsx",
        "webpack://_N_E/../node_modules/@codegouvfr/react-dsfr/Button.js",
      ],
    });
    // Chunk purement tiers : uniquement des sources chaînées src/* et node_modules.
    writeChunk(staticDir, "chunks/dsfr-hash.js", {
      version: 3,
      mappings: "B",
      sources: [
        "webpack://_N_E/src/Tabs.tsx",
        "webpack://_N_E/src/Accordion.tsx",
        "webpack://_N_E/../node_modules/@codegouvfr/react-dsfr/Tabs.js",
      ],
    });

    const artifacts = planArtifacts(staticDir, root, { verifyExistence: true });
    const byName = Object.fromEntries(artifacts.map((artifact) => [path.basename(artifact.mapPath), artifact]));

    expect(byName["mixed-hash.js.map"]?.eligible).toBe(true);
    expect(byName["dsfr-hash.js.map"]?.eligible).toBe(false);

    // La carte mixte canonise la vraie source mais laisse la source fantôme
    // tiers telle quelle (jamais de faux chemin ui/src/...).
    const mixed = byName["mixed-hash.js.map"];
    expect(mixed?.canonicalMap.sources).toContain("ui/common/realSegment.ts");
    expect(mixed?.canonicalMap.sources).toContain("webpack://_N_E/src/Tabs.tsx");
    expect(mixed?.canonicalMap.sources).not.toContain("ui/src/Tabs.tsx");
  });

  it("quand le même segment de code passe dans un autre chunk, chaque carte reste attachée à son fichier public", async () => {
    const root = makeTmpDir();
    const staticDir = path.join(root, "ui", ".next", "static");
    const movedSegment = "ui/common/sourcemaps/movedSegment.ts";

    // Première publication : le segment vit dans le chunk d'entrée.
    writeChunk(staticDir, "chunks/entry-old-hash.js", {
      version: 3,
      mappings: "AAAA",
      sources: ["webpack://_N_E/./common/sourcemaps/movedSegment.ts"],
    });
    // Nouvelle publication : le même segment est déplacé dans un chunk à la demande.
    writeChunk(staticDir, "chunks/lazy-new-hash.js", {
      version: 3,
      mappings: "BBBB",
      sources: ["webpack://_N_E/./common/sourcemaps/movedSegment.ts"],
    });

    const artifacts = planArtifacts(staticDir, root);
    const captured: { url: string; body: string; artifact: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      captured.push({ url, body: String(init?.body ?? ""), artifact: String(init?.headers) });
      return new Response(JSON.stringify({ id: "ok" }), { status: 201 });
    }) as unknown as typeof fetch;

    const config = resolveUploadConfig({ UI_SOURCEMAP_RECEIVER_URL: "http://127.0.0.1:9/ingest" });
    const results = await uploadPlan(artifacts, config, { fetchImpl });

    expect(results).toHaveLength(2);
    expect(captured).toHaveLength(2);
    // Chaque envoi porte la carte du chunk effectivement public, pas une carte
    // globale ou un cache par module.
    const bodies = captured.map((call) => JSON.parse(call.body) as SourceMapV3);
    expect(bodies[0]?.sources).toEqual([movedSegment]);
    expect(bodies[1]?.sources).toEqual([movedSegment]);
    expect(artifacts[0]?.assetPublicUrl).toBe("/_next/static/chunks/entry-old-hash.js");
    expect(artifacts[1]?.assetPublicUrl).toBe("/_next/static/chunks/lazy-new-hash.js");
    expect(results.map((result) => result.artifact)).toEqual([
      "/_next/static/chunks/entry-old-hash.js.map",
      "/_next/static/chunks/lazy-new-hash.js.map",
    ]);
  });

  it("nettoie les directives et supprime les cartes du arbre public", () => {
    const root = makeTmpDir();
    const staticDir = path.join(root, "ui", ".next", "static");
    writeChunk(staticDir, "chunks/app/page-hash.js", { version: 3, mappings: "A", sources: ["x.ts"] }, "code();\n");
    // Ajoute la directive au script et au style.
    const jsPath = path.join(staticDir, "chunks/app/page-hash.js");
    writeFileSync(jsPath, "code();\n//# sourceMappingURL=page-hash.js.map\n");
    const cssPath = path.join(staticDir, "css/app-hash.css");
    mkdirSync(path.dirname(cssPath), { recursive: true });
    writeFileSync(cssPath, ".a{}\n/*# sourceMappingURL=app-hash.css.map */\n");
    writeFileSync(`${cssPath}.map`, "{}\n");

    const result = sanitizeStaticDir(staticDir);

    expect(result.deletedMaps).toHaveLength(2);
    expect(result.strippedComments.map((entry) => entry.kind).sort()).toEqual(["css", "js"]);
    expect(readFileSync(jsPath, "utf8")).not.toContain("sourceMappingURL");
    expect(readFileSync(cssPath, "utf8")).not.toContain("sourceMappingURL");
    expect(() => readFileSync(`${jsPath}.map`)).toThrow();
    expect(() => readFileSync(`${cssPath}.map`)).toThrow();
  });
});

describe("resolveUploadConfig", () => {
  it("sans réglage renvoie none (livraison sans upload)", () => {
    expect(resolveUploadConfig({})).toEqual({ transport: "none", release: "0.0.0-unversioned" });
  });

  it("utilise le protocole Sentry standard quand les réglages sont complets", () => {
    const config = resolveUploadConfig({
      SENTRY_URL: "http://127.0.0.1:18080/",
      SENTRY_AUTH_TOKEN: "tok",
      SENTRY_ORG: "mission-apprentissage",
      SENTRY_PROJECT: "tdb-nextjs",
      NEXT_PUBLIC_VERSION: "1.2.3",
    });
    expect(config.transport).toBe("sentry");
    expect(config.release).toBe("1.2.3");
    expect(sentryFilesEndpoint(config)).toBe(
      "http://127.0.0.1:18080/api/0/projects/mission-apprentissage/tdb-nextjs/releases/1.2.3/files/"
    );
  });

  it("se rabat sur le récepteur générique via UI_SOURCEMAP_RECEIVER_URL", () => {
    const config = resolveUploadConfig({ UI_SOURCEMAP_RECEIVER_URL: "http://127.0.0.1:9/ingest" });
    expect(config.transport).toBe("generic");
    expect(config.genericUrl).toBe("http://127.0.0.1:9/ingest");
  });

  it("un réglage Sentry partiel ne déclenche aucun upload Sentry", () => {
    const config = resolveUploadConfig({ SENTRY_URL: "http://127.0.0.1:1", SENTRY_AUTH_TOKEN: "tok" });
    expect(config.transport).toBe("none");
  });
});

describe("uploadPlan (transport Sentry multipart)", () => {
  it("POST la carte canonisée au endpoint de fichiers Sentry avec le jeton", async () => {
    const artifact = {
      mapRelativePath: "chunks/6221-map.js.map",
      mapPublicUrl: "/_next/static/chunks/6221-map.js.map",
      canonicalMap: { version: 3, sources: ["ui/app/Map.tsx"], mappings: "A" },
      eligible: true,
    } as unknown as MapArtifact;

    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 201 });
    }) as unknown as typeof fetch;

    const config = resolveUploadConfig({
      SENTRY_URL: "http://receiver.example",
      SENTRY_AUTH_TOKEN: "secret",
      SENTRY_ORG: "org",
      SENTRY_PROJECT: "proj",
      SENTRY_RELEASE: "rel-1",
    });

    const results = await uploadPlan([artifact], config, { fetchImpl });
    expect(results).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://receiver.example/api/0/projects/org/proj/releases/rel-1/files/");
    expect(calls[0]?.init?.headers).toMatchObject({ Authorization: "Bearer secret" });
    expect(calls[0]?.init?.body).toBeInstanceOf(FormData);
    const form = calls[0]?.init?.body as FormData;
    const file = form.get("file") as File;
    expect(file.name).toBe("6221-map.js.map");
    const sent = JSON.parse(await file.text()) as SourceMapV3;
    expect(sent.sources).toEqual(["ui/app/Map.tsx"]);
  });

  it("ne lève pas d'erreur et n'envoie rien en mode none", async () => {
    const fetchImpl = (async () => new Response("{}")) as unknown as typeof fetch;
    const results = await uploadPlan([{} as MapArtifact], resolveUploadConfig({}), { fetchImpl });
    expect(results).toEqual([]);
  });
});
