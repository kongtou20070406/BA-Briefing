// BATrace 社区接口适配器（https://bot.batrace.top/api/*）。
// 遵循 BAX 验证过的请求规范：清晰 Client 头、内存 TTL 缓存、并发去重、429 退避、拦截非 JSON 人机校验页。
// 注：bot.batrace.top 目前不返回 Access-Control-Allow-Origin，本地开发自动走 Vite 代理 /__batrace，
// GitHub Pages 部署时可通过 setBatraceProxyUrl() 配置自有反向代理（模板见 workers/batrace-proxy.js）。

export interface BatracePlayerSearchHit {
  id: number;
  name: string;
  steam_id?: string | null;
  level?: number | null;
  rating?: number | null;
  rank?: number | null;
}

export interface BatraceUnitRow {
  id: number;
  hud_name?: string;
  name: string;
  country_id?: number;
  cost?: number;
  type?: number;
  category_type?: number;
  role?: number;
  stealth?: number;
  infantry_slots?: number;
  default_max_hp?: number;
  thumbnail_file_name?: string | null;
  portrait_file_name?: string | null;
}

export interface BatraceSpecializationRow {
  id: number;
  name: string;
  uiName?: string;
  countryId?: number;
  icon?: string;
}

export interface BatraceTraceResult {
  traceCount: number;
}

export interface BatraceClientOptions {
  /** 自定义代理基址，例如 `https://your-worker.workers.dev/batrace` 或开发期 `/__batrace`。 */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const PROXY_STORAGE_KEY = "ba-briefing.batraceProxy";
const DEFAULT_TTL = {
  search: 60_000,
  player: 60_000,
  trace: 60_000,
  matches: 120_000,
  catalog: 24 * 60 * 60_000,
};

export function getSavedBatraceProxy(): string {
  try {
    return localStorage.getItem(PROXY_STORAGE_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function setSavedBatraceProxy(url: string) {
  const clean = url.trim().replace(/\/+$/, "");
  try {
    if (clean) localStorage.setItem(PROXY_STORAGE_KEY, clean);
    else localStorage.removeItem(PROXY_STORAGE_KEY);
  } catch { /* 忽略隐私模式存储受限 */ }
}

/** 自动解析 BATrace 接口基址：优先显式配置 -> localStorage 代理 -> Vite 本地开发代理 -> 直连地址（可能受 CORS 限制）。 */
export function resolveBatraceBaseUrl(explicit?: string): { url: string; viaProxy: boolean } {
  if (explicit?.trim()) return { url: explicit.trim().replace(/\/+$/, ""), viaProxy: true };
  const saved = getSavedBatraceProxy();
  if (saved) return { url: saved, viaProxy: true };
  const isDev = typeof import.meta !== "undefined" && Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  if (isDev) return { url: "/__batrace", viaProxy: true };
  return { url: "https://bot.batrace.top/api", viaProxy: false };
}

export class BatraceError extends Error {
  constructor(
    message: string,
    readonly kind: "network" | "cors" | "rate_limit" | "not_found" | "blocked" | "parse",
    readonly status?: number,
    readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = "BatraceError";
  }
}

export class BatraceClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly explicitBase?: string;
  private cache = new Map<string, { expires: number; value: unknown }>();
  private inflight = new Map<string, Promise<unknown>>();
  private cooldownUntil = 0;

  constructor(options: BatraceClientOptions = {}) {
    this.explicitBase = options.baseUrl;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.now = options.now ?? (() => Date.now());
  }

  get baseInfo() {
    return resolveBatraceBaseUrl(this.explicitBase);
  }

  private async requestJson<T>(path: string, ttlMs: number): Promise<T> {
    const { url: base, viaProxy } = this.baseInfo;
    const fullUrl = `${base}${path.startsWith("/") ? path : `/${path}`}`;
    const t = this.now();
    const cached = this.cache.get(fullUrl);
    if (cached && cached.expires > t) return cached.value as T;

    if (t < this.cooldownUntil) {
      const wait = Math.ceil((this.cooldownUntil - t) / 1000);
      throw new BatraceError(`BATrace 限流冷却中，请 ${wait} 秒后重试`, "rate_limit", 429, wait);
    }

    const pending = this.inflight.get(fullUrl);
    if (pending) return pending as Promise<T>;

    const promise = (async () => {
      let resp: Response;
      try {
        resp = await this.fetchImpl(fullUrl, {
          method: "GET",
          headers: {
            Accept: "application/json",
            "X-Client": "BA-Briefing",
          },
        });
      } catch (err) {
        if (!viaProxy) {
          throw new BatraceError(
            "浏览器直连 BATrace 被跨域策略（CORS）拦截；请在设置中填写代理地址，或在本地开发模式下使用。",
            "cors",
          );
        }
        throw new BatraceError(`无法连接 BATrace：${(err as Error).message}`, "network");
      }

      if (resp.status === 429) {
        const rawRetry = Number(resp.headers.get("Retry-After") ?? "30");
        const retrySec = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.max(30, Math.round(rawRetry)) : 30;
        this.cooldownUntil = this.now() + retrySec * 1000;
        throw new BatraceError(`BATrace 触发限流（429），已退避 ${retrySec} 秒`, "rate_limit", 429, retrySec);
      }
      if (resp.status === 404) {
        throw new BatraceError("BATrace 未收录该资源（404）", "not_found", 404);
      }
      if (resp.status === 401 || resp.status === 403) {
        throw new BatraceError(`BATrace 拒绝访问（${resp.status}）`, "blocked", resp.status);
      }
      if (!resp.ok) {
        throw new BatraceError(`BATrace 服务异常（HTTP ${resp.status}）`, "network", resp.status);
      }

      const ct = (resp.headers.get("Content-Type") ?? "").toLowerCase();
      const text = await resp.text();
      if (!ct.includes("json") && text.trimStart().startsWith("<")) {
        throw new BatraceError("BATrace 返回了非 JSON 页面（可能触发校验）", "blocked", resp.status);
      }
      let parsed: T;
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        throw new BatraceError("BATrace 返回内容无法解析为 JSON", "parse", resp.status);
      }
      this.cache.set(fullUrl, { expires: this.now() + ttlMs, value: parsed });
      return parsed;
    })();

    this.inflight.set(fullUrl, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(fullUrl);
    }
  }

  async searchPlayers(query: string, limit = 20): Promise<BatracePlayerSearchHit[]> {
    const q = query.trim();
    if (!q) return [];
    const data = await this.requestJson<{ players?: BatracePlayerSearchHit[] }>(
      `/players/search?q=${encodeURIComponent(q)}&limit=${Math.min(50, Math.max(1, limit))}`,
      DEFAULT_TTL.search,
    );
    return Array.isArray(data.players) ? data.players : [];
  }

  async getPlayerInfo(stbId: number): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(`/players/info?stbid=${encodeURIComponent(String(stbId))}`, DEFAULT_TTL.player);
  }

  async getPlayerTrace(stbId: number): Promise<BatraceTraceResult> {
    const data = await this.requestJson<{ traceCount?: number }>(`/players/${encodeURIComponent(String(stbId))}/trace`, DEFAULT_TTL.trace);
    return { traceCount: typeof data.traceCount === "number" && data.traceCount >= 0 ? data.traceCount : 0 };
  }

  async getPlayerMatches(stbId: number, offset = 0, limit = 20): Promise<unknown> {
    return this.requestJson(`/players/matches?stbid=${encodeURIComponent(String(stbId))}&offset=${offset}&limit=${limit}`, DEFAULT_TTL.matches);
  }

  async getMatchReport(matchId: number): Promise<unknown> {
    return this.requestJson(`/match?matchid=${encodeURIComponent(String(matchId))}`, DEFAULT_TTL.catalog);
  }

  async getUnitsCatalog(): Promise<BatraceUnitRow[]> {
    const data = await this.requestJson<{ units?: BatraceUnitRow[] } | BatraceUnitRow[]>("/units", DEFAULT_TTL.catalog);
    return Array.isArray(data) ? data : Array.isArray(data.units) ? data.units : [];
  }

  async getSpecializationsCatalog(): Promise<BatraceSpecializationRow[]> {
    const data = await this.requestJson<{ specializations?: BatraceSpecializationRow[] } | BatraceSpecializationRow[]>(
      "/dek/specializations",
      DEFAULT_TTL.catalog,
    );
    return Array.isArray(data) ? data : Array.isArray(data.specializations) ? data.specializations : [];
  }
}

export function extractUnitStealthMap(units: readonly BatraceUnitRow[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const u of units) {
    if (typeof u.id === "number" && typeof u.stealth === "number" && u.stealth > 0) {
      // 游戏原始表里 stealth <= 1 为被发现距离乘数（如侦察 0.4 = 2.5 倍隐蔽），统一换算为除数倍率
      const divisor = u.stealth < 1 ? Math.round((1 / u.stealth) * 100) / 100 : u.stealth;
      map.set(u.id, divisor);
    }
  }
  return map;
}

export function extractSpecNameMap(specs: readonly BatraceSpecializationRow[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const s of specs) {
    if (typeof s.id === "number" && s.name) map.set(s.id, s.name);
  }
  return map;
}
