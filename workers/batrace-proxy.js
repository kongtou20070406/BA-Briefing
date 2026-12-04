// 可选：部署到 Cloudflare Workers 的只读反向代理，解决 GitHub Pages 浏览器访问 BATrace 时的 CORS 限制。
// 仅转发白名单 GET 路径，不缓存隐私凭据，并附带清晰 X-Client 标识。

const ALLOWED_PREFIXES = [
  "/players/search",
  "/players/info",
  "/players/matches",
  "/players/",
  "/match",
  "/units",
  "/dek/specializations",
];

export default {
  async fetch(request) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Accept, X-Client",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: cors });

    const url = new URL(request.url);
    const apiPath = url.pathname.replace(/^\/batrace(?=\/|$)/, "") || "/";
    if (!ALLOWED_PREFIXES.some(p => apiPath.startsWith(p))) {
      return new Response("Not Allowed", { status: 403, headers: cors });
    }

    const upstream = await fetch(`https://bot.batrace.top/api${apiPath}${url.search}`, {
      headers: {
        Accept: "application/json",
        "X-Client": "BA-Briefing",
        "User-Agent": "BA-Briefing/0.1 (+cf-worker-proxy)",
      },
    });
    const headers = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
