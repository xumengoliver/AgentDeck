import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    // Arduino/CMake object files come and go under firmware build dirs; watching
    // them makes the dev server crash with EBUSY while a firmware preview builds.
    // Editors on Windows also write through `.NAME.tmpdir` folders during atomic
    // saves; chokidar may hit EBUSY there and kill the watcher, so skip them.
    watch: { ignored: ["**/src-tauri/**", "**/firmware/**/build/**", "**/.*.tmpdir/**"] },
    proxy: {
      "/agentdeck-api": {
        target: "http://127.0.0.1:47823",
        changeOrigin: false,
        rewrite: (path) => path.replace(/^\/agentdeck-api/, "")
      }
    }
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "es2022",
    minify: "esbuild",
    sourcemap: false
  }
});
