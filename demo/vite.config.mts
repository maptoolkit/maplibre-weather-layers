import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // the worker of MapLibre lies next to its module, which a pre-bundled copy would not find
  optimizeDeps: { exclude: ["maplibre-gl"] },
  server: { port: 8797, strictPort: true },
});
