import { defineConfig } from "vite";

// Relative base so the built site works from any static host path,
// including GitHub Pages project sites (/<repo>/).
export default defineConfig({
  base: "./",
  build: {
    outDir: "dist",
    target: "es2020",
  },
});
