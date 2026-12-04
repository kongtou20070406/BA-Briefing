// 战术复盘面板：直接消费 BriefingBundle v1、提供点击直飞镜头的关键事件流、
// 战局兵力/战损走势图、一键导出 LLM 摘要与单玩家视角（POV）训练样本，以及 BATrace 社区查人。

import { analyzeScene, formatBriefingMarkdown } from "./analysis/analyzer";
import { exportPlayerPovEpisode, ReplayAgentToolkit } from "./analysis/agent-tools";
import type { BriefingBundle, TacticalEvent, TacticalEventType } from "./analysis/schema";
import type { VisibilityTerrain } from "./analysis/visibility";
import {
  BatraceClient,
  BatraceError,
  extractSpecNameMap,
  extractUnitStealthMap,
  getSavedBatraceProxy,
  setSavedBatraceProxy,
} from "./integrations/batrace";
import { clock, type ReplayScene, type ReplayViewer } from "./replay";

type FilterKind = "all" | TacticalEventType;

const FILTERS: { id: FilterKind; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "engagement_cluster", label: "团战" },
  { id: "high_value_kill", label: "高价" },
  { id: "zone_capture", label: "占点" },
  { id: "supply_explosion", label: "补给" },
];

const TYPE_LABEL: Record<TacticalEventType, string> = {
  engagement_cluster: "团战",
  high_value_kill: "击毁",
  zone_capture: "占点",
  supply_explosion: "补给",
  building_barrage: "拆楼",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function downloadText(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

export interface ReviewPanelHandle {
  update(scene: ReplayScene | null): void;
  getBundle(): BriefingBundle | null;
  createToolkit(): ReplayAgentToolkit | null;
}

export function mountReviewPanel(
  host: HTMLElement,
  viewer: ReplayViewer,
  hooks: { onJump?: () => void } = {},
): ReviewPanelHandle {
  const bridge = viewer.bridge();
  const batrace = new BatraceClient();
  let specNames = new Map<number, string>();
  let stealthMap = new Map<number, number>();
  let currentScene: ReplayScene | null = null;
  let bundle: BriefingBundle | null = null;
  let filter: FilterKind = "all";

  const root = el("div", "rvp");
  const summaryBox = el("div", "rvp-block");
  const chartBox = el("div", "rvp-block");
  const eventsBox = el("div", "rvp-block");
  const playersBox = el("div", "rvp-block");
  const exportBox = el("div", "rvp-block");
  const batraceBox = el("details", "rvp-batrace");
  root.append(summaryBox, chartBox, eventsBox, playersBox, exportBox, batraceBox);
  host.replaceChildren(root);

  function terrainAdapter(): VisibilityTerrain {
    const snap = viewer.surfaceSnapshot();
    return {
      height: (x, z) => (snap ? snap.height(x, z) : 0),
    };
  }

  function jumpToEvent(ev: TacticalEvent) {
    bridge.jumpTo({
      t: Math.max(0, ev.t - 1.5),
      ...(ev.position ? { x: ev.position[0], z: ev.position[1], span: 980 } : {}),
      pause: false,
    });
    hooks.onJump?.();
  }

  function renderSummary(b: BriefingBundle) {
    const { teams, meta } = b;
    const totalSpawn = Math.max(1, teams.alpha.spawnedCost + teams.bravo.spawnedCost);
    const alphaShare = Math.round((teams.alpha.spawnedCost / totalSpawn) * 100);
    const alphaKd = teams.alpha.lostCost > 0 ? (teams.alpha.killedCost / teams.alpha.lostCost).toFixed(2) : "—";
    const bravoKd = teams.bravo.lostCost > 0 ? (teams.bravo.killedCost / teams.bravo.lostCost).toFixed(2) : "—";

    const head = el("div", "rvp-head");
    head.append(
      el("h3", "", `${meta.mapName} · ${clock(meta.duration)}`),
      el("span", "rvp-pill", meta.winner ? `${meta.winner.toUpperCase()} 胜` : "胜负未知"),
    );

    const grid = el("div", "rvp-teams");
    const makeCard = (name: string, side: "alpha" | "bravo", kd: string) => {
      const t = teams[side];
      const card = el("div", `rvp-team rvp-team-${side}`);
      card.append(
        el("strong", "", name),
        el("span", "", `出兵 ${t.spawnedCost} · 损失 ${t.lostCost}`),
        el("span", "rvp-sub", `战损比 ${kd} · 终局 ${t.endZones} 点`),
      );
      return card;
    };
    grid.append(makeCard("ALPHA", "alpha", alphaKd), makeCard("BRAVO", "bravo", bravoKd));

    const bar = el("div", "rvp-ratio");
    bar.title = `出兵分占比：Alpha ${alphaShare}% / Bravo ${100 - alphaShare}%`;
    const fill = el("i");
    fill.style.width = `${alphaShare}%`;
    bar.append(fill);

    const tags = el("div", "rvp-meta-tags");
    tags.append(
      el("span", "", `客户端 ${meta.clientVersion}`),
      el("span", "", `关键事件 ${b.events.length}`),
      el("span", "", meta.hasReportExtras ? "含战报明细" : "基础场景"),
    );

    summaryBox.replaceChildren(head, grid, bar, tags);
  }

  function renderChart(b: BriefingBundle) {
    const title = el("div", "rvp-section-title");
    title.append(el("h3", "", "在场兵力走势"), el("span", "", "点击跳至对应时刻"));
    const slices = b.slices;
    if (!slices.length) { chartBox.replaceChildren(title); return; }

    const W = 320, H = 96, padX = 6, padY = 8;
    const maxCost = Math.max(100, ...slices.flatMap(s => [s.alphaAliveCost, s.bravoAliveCost]));
    const maxDeaths = Math.max(1, ...slices.map(s => s.deathsCount));
    const xAt = (i: number) => padX + (slices.length === 1 ? 0.5 : i / (slices.length - 1)) * (W - padX * 2);
    const yAt = (v: number) => H - padY - (v / maxCost) * (H - padY * 2 - 10);

    const alphaPts = slices.map((s, i) => `${xAt(i).toFixed(1)},${yAt(s.alphaAliveCost).toFixed(1)}`).join(" ");
    const bravoPts = slices.map((s, i) => `${xAt(i).toFixed(1)},${yAt(s.bravoAliveCost).toFixed(1)}`).join(" ");
    const barW = Math.max(2, (W - padX * 2) / slices.length - 1);
    const barsSvg = slices.map((s, i) => {
      const h = (s.deathsCount / maxDeaths) * 24;
      const x = xAt(i) - barW / 2;
      return `<rect x="${x.toFixed(1)}" y="${(H - padY - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" fill="rgba(255,196,120,0.28)" />`;
    }).join("");

    const wrap = el("div", "rvp-chart-wrap");
    wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="rvp-chart" role="img" aria-label="双方在场兵力价值与战损热度走势">
      <line x1="${padX}" y1="${H - padY}" x2="${W - padX}" y2="${H - padY}" stroke="rgba(255,255,255,0.12)" />
      ${barsSvg}
      <polyline fill="none" stroke="#5ea8ff" stroke-width="2" points="${alphaPts}" />
      <polyline fill="none" stroke="#ff5c5c" stroke-width="2" points="${bravoPts}" />
    </svg>`;
    const svg = wrap.querySelector("svg")!;
    svg.addEventListener("click", e => {
      const r = svg.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
      bridge.jumpTo({ t: frac * b.meta.duration, pause: false });
      hooks.onJump?.();
    });

    const legend = el("div", "rvp-chart-legend");
    legend.innerHTML = `<span class="c-a"><i></i>Alpha 在场价值</span><span class="c-b"><i></i>Bravo 在场价值</span><span class="c-d"><i></i>击毁热度</span>`;
    chartBox.replaceChildren(title, wrap, legend);
  }

  function renderEvents(b: BriefingBundle) {
    const title = el("div", "rvp-section-title");
    title.append(el("h3", "", "关键事件流"), el("span", "", "点击直飞现场"));

    const bar = el("div", "rvp-filters");
    for (const f of FILTERS) {
      const btn = el("button", "rvp-chip", f.label);
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(filter === f.id));
      btn.onclick = () => { filter = f.id; renderEvents(b); };
      bar.append(btn);
    }

    const list = el("div", "rvp-events");
    const items = b.events.filter(e => filter === "all" || e.type === filter);
    if (!items.length) {
      list.append(el("p", "rvp-empty", "当前筛选下暂无事件。"));
    } else {
      const shown = items.slice(0, 60);
      for (const ev of shown) {
        const btn = el("button", `rvp-event imp-${ev.importance}`);
        btn.type = "button";
        const meta = el("div", "rvp-event-meta");
        meta.append(
          el("time", "", clock(ev.t)),
          el("span", `rvp-tag tag-${ev.type}`, TYPE_LABEL[ev.type]),
        );
        if (ev.zoneName) meta.append(el("span", "rvp-zone-tag", ev.zoneName));
        const desc = el("p", "", ev.summary);
        btn.append(meta, desc);
        btn.onclick = () => jumpToEvent(ev);
        list.append(btn);
      }
    }
    eventsBox.replaceChildren(title, bar, list);
  }

  function renderPlayers(b: BriefingBundle) {
    const details = el("details", "rvp-players");
    const sum = el("summary", "", `玩家战损明细（${b.players.length} 人）`);
    const tableWrap = el("div", "rvp-table-wrap");
    const table = el("table", "rvp-table");
    table.innerHTML = `<thead><tr><th>玩家</th><th>出兵</th><th>击毁</th><th>损失</th><th>K/D</th></tr></thead>`;
    const tbody = el("tbody");
    for (const p of b.players) {
      const tr = el("tr", `team-${p.team}`);
      const nameTd = el("td");
      nameTd.append(el("strong", "", p.name));
      if (p.specs.length) nameTd.append(el("small", "", p.specNames.join(" + ")));
      const kd = p.kdCostRatio == null ? "—" : p.kdCostRatio.toFixed(2);
      tr.append(nameTd, el("td", "num", String(p.spawnedCost)), el("td", "num", String(p.killedCost)), el("td", "num", String(p.lostCost)), el("td", "num", kd));
      tbody.append(tr);
    }
    table.append(tbody);
    tableWrap.append(table);
    details.append(sum, tableWrap);
    playersBox.replaceChildren(details);
  }

  function renderExport(b: BriefingBundle) {
    const title = el("div", "rvp-section-title");
    title.append(el("h3", "", "AI / 复盘数据接口"), el("span", "", `Schema v${b.schemaVersion}`));

    const status = el("p", "rvp-note", "已预留 BriefingBundle 与单玩家战争迷雾视角（POV）样本导出，可直接喂给大模型复盘或离线学习。");
    const actions = el("div", "rvp-actions");

    const copyMd = el("button", "rvp-btn primary", "复制战报摘要 (MD)");
    copyMd.type = "button";
    copyMd.onclick = async () => {
      const md = formatBriefingMarkdown(b);
      try {
        await navigator.clipboard.writeText(md);
        status.textContent = `已复制 Markdown 摘要（${md.length} 字符，约 ${Math.round(md.length / 2.2)} tokens），可直接粘贴给 LLM。`;
      } catch {
        downloadText(`BA-Briefing-${b.meta.matchId}-summary.md`, md, "text/markdown;charset=utf-8");
        status.textContent = "剪贴板不可用，已改为下载 Markdown 文件。";
      }
    };

    const dlBundle = el("button", "rvp-btn", "导出 Bundle JSON");
    dlBundle.type = "button";
    dlBundle.onclick = () => {
      downloadText(`BA-Briefing-${b.meta.matchId}-bundle.json`, JSON.stringify(b, null, 2), "application/json");
      status.textContent = `已导出 BriefingBundle v${b.schemaVersion}（${b.events.length} 事件 / ${b.slices.length} 时间桶）。`;
    };
    actions.append(copyMd, dlBundle);

    const povRow = el("div", "rvp-pov-row");
    const playerSel = el("select");
    playerSel.setAttribute("aria-label", "选择要模拟视角的玩家");
    for (const p of b.players) {
      playerSel.add(new Option(`${p.team.toUpperCase()} · ${p.name}`, String(p.id)));
    }
    const dlPov = el("button", "rvp-btn", "导出玩家视角 POV");
    dlPov.type = "button";
    dlPov.onclick = () => {
      if (!currentScene) return;
      const pid = Number(playerSel.value);
      const episode = exportPlayerPovEpisode(currentScene, terrainAdapter(), pid, {
        stepSec: 15,
        catalog: stealthMap.size ? { stealth: stealthMap } : undefined,
      });
      downloadText(`BA-Briefing-${b.meta.matchId}-pov-${pid}.json`, JSON.stringify(episode), "application/json");
      status.textContent = `已导出 ${episode.playerName} 的战争迷雾视角样本（${episode.frames.length} 帧，步长 ${episode.stepSec}s，未点亮敌军已过滤）。`;
    };
    povRow.append(playerSel, dlPov);

    exportBox.replaceChildren(title, actions, povRow, status);
  }

  function buildBatraceSection() {
    const sum = el("summary", "", "BATrace 社区查人与目录");
    const body = el("div", "rvp-batrace-body");

    const modeBadge = el("p", "rvp-note");
    const refreshMode = () => {
      const info = batrace.baseInfo;
      modeBadge.textContent = info.viaProxy
        ? `当前连接：代理模式（${info.url}）`
        : "当前为直连模式：GitHub Pages 浏览器直连可能被 CORS 拦截，可在下方填自建 Worker 代理（模板见 workers/batrace-proxy.js）。";
    };
    refreshMode();

    const searchRow = el("form", "rvp-search-row");
    const input = el("input");
    input.type = "search";
    input.placeholder = "昵称 / 游戏 ID / Steam64";
    const searchBtn = el("button", "rvp-btn", "查玩家");
    searchBtn.type = "submit";
    searchRow.append(input, searchBtn);

    const syncCatalogBtn = el("button", "rvp-btn", "同步专精与隐蔽目录");
    syncCatalogBtn.type = "button";

    const feedback = el("p", "rvp-note");
    const results = el("div", "rvp-search-results");

    searchRow.onsubmit = async e => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q) return;
      searchBtn.disabled = true;
      feedback.textContent = "正在查询 BATrace…";
      results.replaceChildren();
      try {
        const hits = await batrace.searchPlayers(q, 10);
        feedback.textContent = hits.length ? `找到 ${hits.length} 名玩家` : "没有匹配的玩家。";
        for (const h of hits) {
          const row = el("div", "rvp-hit");
          const info = el("div");
          info.append(
            el("strong", "", h.name || `#${h.id}`),
            el("span", "", `ID ${h.id} · Lv.${h.level ?? "—"} · ELO ${h.rating != null ? Math.round(h.rating) : "—"}`),
          );
          const traceBtn = el("button", "rvp-mini-btn", "查标记");
          traceBtn.type = "button";
          traceBtn.onclick = async () => {
            traceBtn.disabled = true;
            try {
              const tr = await batrace.getPlayerTrace(h.id);
              traceBtn.textContent = `标记 ${tr.traceCount}`;
            } catch (err) {
              traceBtn.textContent = "失败";
              feedback.textContent = (err as Error).message;
            }
          };
          row.append(info, traceBtn);
          results.append(row);
        }
      } catch (err) {
        feedback.textContent = err instanceof BatraceError ? err.message : `查询失败：${(err as Error).message}`;
      } finally {
        searchBtn.disabled = false;
      }
    };

    syncCatalogBtn.onclick = async () => {
      syncCatalogBtn.disabled = true;
      feedback.textContent = "正在从 BATrace 拉取专精与单位隐蔽表…";
      try {
        const [units, specs] = await Promise.all([
          batrace.getUnitsCatalog().catch(() => []),
          batrace.getSpecializationsCatalog().catch(() => []),
        ]);
        if (units.length) stealthMap = extractUnitStealthMap(units);
        if (specs.length) specNames = extractSpecNameMap(specs);
        feedback.textContent = `已同步 ${specNames.size} 项专精名称、${stealthMap.size} 条单位隐蔽参数。`;
        if (currentScene) renderAll(currentScene);
      } catch (err) {
        feedback.textContent = (err as Error).message;
      } finally {
        syncCatalogBtn.disabled = false;
      }
    };

    const proxyRow = el("div", "rvp-proxy-row");
    const proxyInput = el("input");
    proxyInput.type = "url";
    proxyInput.placeholder = "可选：https://your-worker.workers.dev/batrace";
    proxyInput.value = getSavedBatraceProxy();
    const saveProxy = el("button", "rvp-mini-btn", "保存代理");
    saveProxy.type = "button";
    saveProxy.onclick = () => {
      setSavedBatraceProxy(proxyInput.value);
      refreshMode();
      feedback.textContent = proxyInput.value.trim() ? "已保存自定义 BATrace 代理。" : "已清除自定义代理。";
    };
    proxyRow.append(proxyInput, saveProxy);

    body.append(modeBadge, searchRow, syncCatalogBtn, feedback, results, proxyRow);
    batraceBox.replaceChildren(sum, body);
  }

  function renderAll(scene: ReplayScene | null) {
    currentScene = scene;
    if (!scene) {
      bundle = null;
      summaryBox.replaceChildren(el("p", "rvp-empty", "载入一场对局后，这里将生成战损走势、关键事件流与 LLM/POV 导出接口。"));
      chartBox.replaceChildren();
      eventsBox.replaceChildren();
      playersBox.replaceChildren();
      exportBox.replaceChildren();
      return;
    }
    bundle = analyzeScene(scene, { specNames });
    renderSummary(bundle);
    renderChart(bundle);
    renderEvents(bundle);
    renderPlayers(bundle);
    renderExport(bundle);
  }

  buildBatraceSection();
  renderAll(null);

  return {
    update: renderAll,
    getBundle: () => bundle,
    createToolkit: () => (currentScene
      ? new ReplayAgentToolkit(currentScene, terrainAdapter(), {
        bridge,
        specNames,
        catalog: stealthMap.size ? { stealth: stealthMap } : undefined,
      })
      : null),
  };
}
