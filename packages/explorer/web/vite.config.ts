import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = dirname(fileURLToPath(import.meta.url));

// The build lands in plugin/dist/explorer/, which `codeplumb map` serves. Root `pnpm build` runs tsup first
// (its clean: true wipes plugin/dist) and this build second, so the explorer output survives.
export default defineConfig({
  root: here,
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": resolve(here, "src") } },
  worker: { format: "es" },
  build: {
    outDir: resolve(here, "../../../plugin/dist/explorer"),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1700, // the lazy 3D chunk (three.js) is ~1.5 MB; the main bundle stays small
  },
});
