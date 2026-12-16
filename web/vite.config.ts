import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@cc-remote/shared": path.resolve(__dirname, "../shared/src/index.ts"),
    },
  },
  server: {
    port: 5173,
    host: true,
    // dev：5173 vite -> 7777 daemon 跨端口取 /api/opc 数据
    proxy: {
      "/api/opc": {
        target: "http://127.0.0.1:7777",
        changeOrigin: false,
      },
    },
  },
  // 生产构建：把 console.log/.info/.debug 当 pure call → 未使用 → minifier 删掉。
  // 保留 console.warn / .error 用于线上诊断。
  esbuild:
    mode === "production"
      ? { pure: ["console.log", "console.debug", "console.info"] }
      : {},
}));
