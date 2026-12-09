import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist/client",
    emptyOutDir: true
  },
  server: {
    port: 5178,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4410",
        changeOrigin: false
      },
      "/v1": {
        target: "http://127.0.0.1:4410",
        changeOrigin: false
      }
    }
  }
});
