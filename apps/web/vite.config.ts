import path from "node:path";
import { fileURLToPath } from "node:url";

import { nimiAppVitePlugin } from "@nimiplatform/app-tools/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webDir, "../..");

export default defineConfig(({ mode }) => {
  const isWebCarrier =
    mode === "web" ||
    mode === "web-release" ||
    process.env.NIMI_APP_CARRIER === "web";
  const outDir = path.resolve(
    repoRoot,
    isWebCarrier ? "apps/web/dist-web" : "apps/web/dist",
  );
  return {
    plugins: [
      nimiAppVitePlugin({
        root: repoRoot,
        ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: "web" } } : {}),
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
    },
    build: {
      outDir,
      emptyOutDir: true,
    },
  };
});
