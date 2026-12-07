import { defineConfig } from "vite";

export default defineConfig({
  optimizeDeps: { exclude: ["@jitl/quickjs-wasmfile-release-sync"] },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: true,
    proxy: { "/api": { target: `http://127.0.0.1:${process.env.PORT ?? 4173}`, changeOrigin: false } },
  },
  worker: { format: "es" },
});
