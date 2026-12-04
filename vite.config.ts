import { defineConfig, type Plugin } from "vitest/config";

function batraceDevProxy(): Plugin {
  return {
    name: "batrace-dev-proxy",
    configureServer(server) {
      server.middlewares.use("/__batrace", async (req, res) => {
        if (req.method !== "GET") { res.statusCode = 405; res.end("Method Not Allowed"); return; }
        try {
          const upstream = await fetch(`https://bot.batrace.top/api${req.url ?? "/"}`, {
            headers: {
              Accept: "application/json",
              "X-Client": "BA-Briefing",
              "User-Agent": "BA-Briefing/0.1 (+vite-dev)",
            },
            signal: AbortSignal.timeout(12_000),
          });
          res.statusCode = upstream.status;
          res.setHeader("Content-Type", upstream.headers.get("content-type") ?? "application/json");
          const retry = upstream.headers.get("retry-after");
          if (retry) res.setHeader("Retry-After", retry);
          res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch (err) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: (err as Error).message }));
        }
      });
    },
  };
}

// 部署在 GitHub Pages 的项目子路径下（/BA-Briefing/），资源一律用相对路径
export default defineConfig({
  base: "./",
  plugins: [batraceDevProxy()],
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
