import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { packHostedWeb } from "@nimiplatform/app-tools/web/release";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const webDir = path.join(repoRoot, "apps", "web");
const outDir = path.join(webDir, "dist-web");

const archiveEnv = process.env.NIMI_WEB_ARCHIVE?.trim() || "";
const archivePath = archiveEnv ? path.resolve(repoRoot, archiveEnv) : "";

const requireFromRoot = createRequire(path.join(repoRoot, "package.json"));
const requireFromWeb = createRequire(path.join(webDir, "package.json"));

function resolvePackageBin(requireFn, pkgName, binName) {
  const pkgJsonPath = requireFn.resolve(`${pkgName}/package.json`);
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const rel =
    typeof pkgJson.bin === "string" ? pkgJson.bin : pkgJson.bin?.[binName];
  if (!rel) {
    throw new Error(
      `Unable to resolve "${binName}" CLI entry from ${pkgName}/package.json.`,
    );
  }
  return path.resolve(path.dirname(pkgJsonPath), rel);
}

const tscEntry = resolvePackageBin(requireFromRoot, "typescript", "tsc");
const viteEntry = resolvePackageBin(requireFromWeb, "vite", "vite");

const tscResult = spawnSync(
  process.execPath,
  [tscEntry, "-b", "--pretty", "false"],
  {
    cwd: repoRoot,
    env: process.env,
    stdio: "inherit",
  },
);

if (tscResult.error) {
  throw tscResult.error;
}
if (tscResult.status !== 0) {
  process.exit(tscResult.status ?? 1);
}

// Defer archive packing until after Vite's build and SPA hygiene cleanup.
const buildEnv = {
  ...process.env,
  NODE_ENV: "production",
  NIMI_APP_CARRIER: "web",
};
delete buildEnv.NIMI_WEB_ARCHIVE;

const buildResult = spawnSync(
  process.execPath,
  [viteEntry, "build", webDir, "--mode", "web-release"],
  {
    cwd: repoRoot,
    env: buildEnv,
    stdio: "inherit",
  },
);

if (buildResult.error) {
  throw buildResult.error;
}
if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1);
}

// Defense-in-depth cleanup for files incompatible with Hosted Web SPA hosting.
for (const excludedPath of [
  "404.html",
  "service-worker.js",
  "sw.js",
  "__nimi",
  "_headers",
]) {
  const fullPath = path.join(outDir, excludedPath);
  if (existsSync(fullPath)) {
    rmSync(fullPath, { recursive: true, force: true });
  }
}

const indexHtmlPath = path.join(outDir, "index.html");
const manifestPath = path.join(outDir, "nimi-web-bundle.json");
if (!existsSync(indexHtmlPath)) {
  throw new Error(`Hosted Web release build missing index.html in ${outDir}`);
}
if (!existsSync(manifestPath)) {
  throw new Error(
    `Hosted Web release build missing nimi-web-bundle.json in ${outDir}`,
  );
}

const bundleManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const bundleVersion = bundleManifest.version;
if (typeof bundleVersion !== "string" || !bundleVersion.trim()) {
  throw new Error("nimi-web-bundle.json is missing a valid version.");
}

const releaseAssetsDir = path.join(outDir, "_releases", bundleVersion, "assets");
const requiredPaths = [
  `_releases/${bundleVersion}/assets`,
  `_releases/${bundleVersion}/app-icon.png`,
  "fonts/noto-serif-sc/index.css",
];

for (const rel of requiredPaths) {
  if (!existsSync(path.join(outDir, rel))) {
    throw new Error(
      `Hosted Web release build missing required runtime asset "${rel}" in ${outDir}`,
    );
  }
}

const releaseAssets = readdirSync(releaseAssetsDir);
if (!releaseAssets.some((file) => file.endsWith(".wasm"))) {
  throw new Error(
    `Hosted Web release build missing SQLite WASM asset under _releases/${bundleVersion}/assets`,
  );
}
if (!releaseAssets.some((file) => /kernel-worker.*\.js$/u.test(file))) {
  throw new Error(
    `Hosted Web release build missing kernel-worker bundle under _releases/${bundleVersion}/assets`,
  );
}

if (archivePath) {
  mkdirSync(path.dirname(archivePath), { recursive: true });
  await packHostedWeb(outDir, archivePath, { root: repoRoot });
}
