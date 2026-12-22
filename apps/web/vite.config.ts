import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { nimiAppVitePlugin } from "@nimiplatform/app-tools/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webDir, "../..");

function readRootPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim()
      ? pkg.version.trim()
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export default defineConfig(({ mode }) => {
  const isWebRelease = mode === "web-release";
  const isWebCarrier =
    mode === "web" ||
    isWebRelease ||
    process.env.NIMI_APP_CARRIER === "web";
  const outDir = path.resolve(
    repoRoot,
    isWebCarrier ? "apps/web/dist-web" : "apps/web/dist",
  );
  const releaseVersion =
    process.env.NIMI_WEB_VERSION?.trim() || readRootPackageVersion();
  const assetPrefix = isWebRelease
    ? `_releases/${releaseVersion}/assets`
    : "assets";
  const pluginEnv: Record<string, string> = {};
  if (isWebCarrier) {
    pluginEnv.NIMI_APP_CARRIER = "web";
  }
  if (process.env.NIMI_WEB_ARCHIVE?.trim()) {
    pluginEnv.NIMI_WEB_ARCHIVE = path.resolve(
      repoRoot,
      process.env.NIMI_WEB_ARCHIVE.trim(),
    );
  }
  return {
    plugins: [
      nimiAppVitePlugin({
        root: repoRoot,
        ...(isWebRelease ? { release: true } : {}),
        ...(Object.keys(pluginEnv).length > 0 ? { env: pluginEnv } : {}),
      }),
      react(),
    ],
    define: {
      "import.meta.env.VITE_NIMI_MODE": JSON.stringify("1"),
    },
    // sqlite-wasm 依赖 import.meta.url 相对定位 wasm 资产，esbuild 预打包会破坏它。
    optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
    worker: {
      format: "es",
      ...(isWebRelease
        ? {
            rollupOptions: {
              output: {
                entryFileNames: `${assetPrefix}/[name]-[hash].js`,
                chunkFileNames: `${assetPrefix}/[name]-[hash].js`,
                assetFileNames: `${assetPrefix}/[name]-[hash][extname]`,
              },
            },
          }
        : {}),
    },
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: false,
    },
  };
});
