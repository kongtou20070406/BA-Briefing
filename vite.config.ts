import { defineConfig } from "vitest/config";

// 部署在 GitHub Pages 的项目子路径下（/BA-Briefing/），资源一律用相对路径
export default defineConfig({
  base: "./",
  server: {
    proxy: {
      "/__batrace": {
        target: "https://bot.batrace.top",
        changeOrigin: true,
        rewrite: p => p.replace(/^\/__batrace/, "/api"),
        headers: {
          "X-Client": "BA-Briefing",
          "User-Agent": "BA-Briefing/0.1 (+vite-dev)",
        },
      },
    },
  },
  build: {
    target: "es2022",
    // three.js 本身约 700 KB（压缩后约 180 KB），拆不开
    chunkSizeWarningLimit: 800,
  },
  worker: { format: "es" },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
