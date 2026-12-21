import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

export default defineConfig({
  root: "apps/pwa",
  plugins: [preact()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
