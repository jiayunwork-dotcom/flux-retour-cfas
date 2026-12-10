/**
 * Étape post-build du UI, intégrée au script `build` de `ui/package.json`
 * (`yarn prebuild && next build && node --experimental-strip-types
 * scripts/sourcemaps/postbuild.ts`).
 *
 * Ordre strict :
 *   1. planifie les cartes de `ui/.next/static` (avant toute suppression) ;
 *   2. envoie uniquement les cartes dont une source correspond à `ui/` ou
 *      `shared/` vers le récepteur configuré (Sentry standard ou récepteur
 *      générique local) ;
 *   3. nettoie l'arbre public : suppression des `.map` et des directives
 *      `sourceMappingURL` dans les scripts et styles livrés.
 *
 * Sans configuration d'envoi, seule l'étape de nettoyage s'exécute : le site
 * est livré dans le même périmètre public propre, et aucun upload n'est tenté.
 *
 * Les flags `--repo-root`, `--static-dir`, `--report`, `--skip-upload`,
 * `--skip-sanitize` sont réservés aux vérifications terminales et aux diagnostics.
 */
/* L'import relatif conserve l'extension .ts exigée par le strip-types Node. */
/* eslint-disable import/extensions */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  defaultRepoRoot,
  planArtifacts,
  resolveUploadConfig,
  sanitizeStaticDir,
  uploadPlan,
  type MapArtifact,
  type UploadConfig,
  type UploadResult,
} from "../../common/sourcemaps/sourcemapCore.ts";

interface CliArgs {
  repoRoot: string;
  staticDir: string;
  reportPath: string;
  skipUpload: boolean;
  skipSanitize: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const repoRoot = defaultRepoRoot();
  const args: CliArgs = {
    repoRoot,
    staticDir: path.join(repoRoot, "ui", ".next", "static"),
    reportPath: path.join(repoRoot, "ui", ".next", "sourcemap-report.json"),
    skipUpload: false,
    skipSanitize: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const next = () => {
      index += 1;
      const value = argv[index];
      if (value === undefined) throw new Error(`Argument ${token} attend une valeur`);
      return value;
    };
    switch (token) {
      case "--repo-root":
        args.repoRoot = path.resolve(next());
        break;
      case "--static-dir":
        args.staticDir = path.resolve(next());
        break;
      case "--report":
        args.reportPath = path.resolve(next());
        break;
      case "--skip-upload":
        args.skipUpload = true;
        break;
      case "--skip-sanitize":
        args.skipSanitize = true;
        break;
      case "--help":
      case "-h":
        console.log(
          [
            "postbuild.ts [--repo-root DIR] [--static-dir DIR] [--report FILE]",
            "              [--skip-upload] [--skip-sanitize]",
          ].join("\n")
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Argument inconnu : ${token}`);
    }
  }

  return args;
}

function summarizeArtifact(artifact: MapArtifact): Record<string, unknown> {
  const repoSources = artifact.sources
    .filter((source) => source.kind === "repo-ui" || source.kind === "repo-shared")
    .map((source) => source.repoRelativePath as string);
  const kinds = artifact.sources.reduce<Record<string, number>>((acc, source) => {
    acc[source.kind] = (acc[source.kind] ?? 0) + 1;
    return acc;
  }, {});

  return {
    mapPublicUrl: artifact.mapPublicUrl,
    assetPublicUrl: artifact.assetPublicUrl,
    eligible: artifact.eligible,
    sourceCount: artifact.sources.length,
    sourceKinds: kinds,
    repoSources: [...new Set(repoSources)].sort(),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config: UploadConfig = args.skipUpload
    ? {
        transport: "none",
        release: process.env.SENTRY_RELEASE || process.env.NEXT_PUBLIC_VERSION || "0.0.0-unversioned",
      }
    : resolveUploadConfig(process.env);

  console.log(`[sourcemaps] racine dépôt : ${args.repoRoot}`);
  console.log(`[sourcemaps] arbre public : ${args.staticDir}`);
  console.log(`[sourcemaps] transport d'envoi : ${config.transport} (release=${config.release})`);

  const artifacts = planArtifacts(args.staticDir, args.repoRoot, { verifyExistence: true });
  const eligible = artifacts.filter((artifact) => artifact.eligible);
  const skipped = artifacts.length - eligible.length;

  console.log(
    `[sourcemaps] ${artifacts.length} cartes analysées, ${eligible.length} éligibles (code ui/shared), ${skipped} ignorées (tiers/runtime)`
  );

  for (const artifact of artifacts) {
    if (artifact.eligible) {
      const repoFiles = [
        ...new Set(
          artifact.sources
            .filter((source) => source.kind === "repo-ui" || source.kind === "repo-shared")
            .map((source) => source.repoRelativePath ?? source.raw)
        ),
      ].slice(0, 4);
      console.log(
        `[sourcemaps]   ✓ ${artifact.mapRelativePath} <- ${repoFiles.join(", ")}${repoFiles.length === 4 ? " …" : ""}`
      );
    } else {
      const only = artifact.sources.slice(0, 2).map((source) => source.raw);
      console.log(`[sourcemaps]   ✗ ${artifact.mapRelativePath} ignorée (${only.join(" | ")})`);
    }
  }

  let uploadResults: UploadResult[] = [];
  if (config.transport !== "none") {
    uploadResults = await uploadPlan(artifacts, config, { log: (message) => console.log(message) });
    console.log(`[sourcemaps] ${uploadResults.length} cartes envoyées au récepteur (${config.transport})`);
  } else {
    console.log("[sourcemaps] aucune configuration d'envoi : aucun upload");
  }

  let sanitize: ReturnType<typeof sanitizeStaticDir> | { skipped: true } | null = null;
  if (args.skipSanitize) {
    console.log("[sourcemaps] nettoyage public ignoré (--skip-sanitize)");
    sanitize = { skipped: true };
  } else {
    sanitize = sanitizeStaticDir(args.staticDir);
    console.log(
      `[sourcemaps] arbre public nettoyé : ${sanitize.deletedMaps.length} .map supprimées, ${sanitize.strippedComments.length} directives sourceMappingURL retirées`
    );
  }

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    repoRoot: args.repoRoot,
    staticDir: args.staticDir,
    upload: {
      transport: config.transport,
      release: config.release,
      endpoint: config.sentryUrl ?? config.genericUrl ?? null,
      results: uploadResults,
    },
    counts: { maps: artifacts.length, eligible: eligible.length, skipped },
    artifacts: artifacts.map(summarizeArtifact),
    sanitize,
  };

  mkdirSync(path.dirname(args.reportPath), { recursive: true });
  writeFileSync(args.reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`[sourcemaps] rapport écrit : ${args.reportPath}`);
}

main().catch((error: unknown) => {
  console.error("[sourcemaps] échec de l'étape post-build :", error);
  process.exit(1);
});
