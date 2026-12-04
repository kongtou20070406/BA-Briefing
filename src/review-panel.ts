// 战术复盘面板：直接消费 BriefingBundle v1，提供自备 Token/API 的多步 AI 战局助手与回放辅助操控、
// 战局兵力/战损走势图、点击直飞镜头的关键事件流、折叠式离线数据导出（含阵营共享视野 POV），以及 BATrace 社区查人。

import { analyzeScene, formatBriefingMarkdown } from "./analysis/analyzer";
import { exportPlayerPovEpisode, exportTeamPovEpisode, ReplayAgentToolkit } from "./analysis/agent-tools";
import type { BriefingBundle, ReplayJumpTarget, TacticalEvent, TacticalEventType, TeamSide } from "./analysis/schema";
import { detectVisionAnomalies, type VisibilityTerrain } from "./analysis/visibility";
import {
  BatraceClient,
  BatraceError,
  extractSpecNameMap,
  extractUnitStealthMap,
  getSavedBatraceProxy,
  setSavedBatraceProxy,
} from "./integrations/batrace";
import {
  clearLlmConfig,
  DEFAULT_LLM_CONFIG,
  LLM_PROVIDER_PRESETS,
  loadLlmConfig,
  normalizeBaseUrl,
  OpenAIAgentProvider,
  saveLlmConfig,
  type OpenAIAgentConfig,
} from "./llm/openai-agent";
import type { AgentPerspective, AssistantMessage } from "./llm/types";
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

const TOOL_LABEL: Record<string, string> = {
  get_match_overview: "总览战报",
  query_events: "检索事件",
  inspect_time_slice: "查看时刻切片",
  trace_unit: "追踪单位",
  check_visibility: "核验视野",
  focus_camera: "飞跃镜头",
  set_playback: "控制播放",
  select_unit: "选中单位",
  set_display: "调整视图",
};

const QUICK_PROMPTS: { label: string; prompt: string }[] = [
  {
    label: "复盘关键转折点",
    prompt: "请分析本局最关键的 3 个转折点与战损原因，引用 [mm:ss @ x,z] 锚点，并把镜头定位到最关键的一次交战。",
  },
  {
    label: "定位最惨烈团战",
    prompt: "请找出双方战损最高的一次团战，帮我把 3D 镜头直接跳转过去并暂停，简要说明双方兵力投入与胜负原因。",
  },
  {
    label: "卫星+透视全景",
    prompt: "请帮我切换到卫星地形主题、透视投影、开启真实兵牌，并缩放到目标区全景。",
  },
  {
    label: "评估前5分钟开局",
    prompt: "请严格按当前选定视角（若为阵营战争迷雾则只基于己方共享视野）评估前 5 分钟的开局部署与抢点得失，给出关键时间锚点。",
  },
];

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

/** 安全渲染 AI 回复正文：仅使用文本节点，并把 [mm:ss] / [mm:ss @ x,z] 转为可点击飞镜头的按钮。 */
function renderRichReply(container: HTMLElement, text: string, onAnchor: (target: ReplayJumpTarget) => void) {
  container.replaceChildren();
  const re = /\[(\d{1,2}):(\d{2})(?:\s*@\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?))?\]/g;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) container.append(document.createElement("br"));
    let last = 0;
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) container.append(document.createTextNode(line.slice(last, m.index)));
      const t = Number(m[1]) * 60 + Number(m[2]);
      const target: ReplayJumpTarget = m[3] !== undefined && m[4] !== undefined
        ? { t, x: Number(m[3]), z: Number(m[4]), span: 980, pause: false }
        : { t, pause: false };
      const btn = el("button", "rvp-anchor-btn", m[0]);
      btn.type = "button";
      btn.title = "点击跳转 3D 镜头至此时间/位置";
      btn.onclick = () => onAnchor(target);
      container.append(btn);
      last = m.index + m[0].length;
    }
    if (last < line.length) container.append(document.createTextNode(line.slice(last)));
  });
}

function summarizeToolArgs(args: Record<string, unknown>): string {
  const pairs = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .slice(0, 3)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  return pairs.join(", ");
}

export interface ReviewPanelHandle {
  update(scene: ReplayScene | null): void;
  syncState(): void;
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
  let currentMatchId: number | null = null;
  let bundle: BriefingBundle | null = null;
  let filter: FilterKind = "all";

  // AI 战局助手状态
  let llmConfig: OpenAIAgentConfig = loadLlmConfig();
  let chatHistory: AssistantMessage[] = [];
  let activeAbort: AbortController | null = null;
  let selectedPerspectiveValue = "omniscient";
  let allowAiControl = true;
  let syncVisionUi: (() => void) | null = null;

  const root = el("div", "rvp");
  const summaryBox = el("div", "rvp-block");
  const visionBox = el("div", "rvp-block rvp-vision");
  const aiBox = el("div", "rvp-block rvp-ai");
  const chartBox = el("div", "rvp-block");
  const eventsBox = el("div", "rvp-block");
  const playersBox = el("div", "rvp-block");
  const exportFold = el("details", "rvp-fold");
  const batraceBox = el("details", "rvp-batrace");
  root.append(summaryBox, visionBox, aiBox, chartBox, eventsBox, playersBox, exportFold, batraceBox);
  host.replaceChildren(root);

  function terrainAdapter(): VisibilityTerrain {
    const snap = viewer.surfaceSnapshot();
    return {
      height: (x, z) => (snap ? snap.rawHeight(x, z) : 0),
      occluderHeight: (x, z) => (snap ? snap.occluderHeight(x, z) : -Infinity),
      forestAt: (x, z) => (snap ? snap.forestAt(x, z) : 0),
      inBuilding: (x, y, z) => (snap ? snap.inBuilding(x, y, z) : false),
    };
  }

  function makeToolkit(): ReplayAgentToolkit | null {
    if (!currentScene) return null;
    return new ReplayAgentToolkit(currentScene, terrainAdapter(), {
      bridge,
      specNames,
      catalog: stealthMap.size ? { stealth: stealthMap } : undefined,
    });
  }

  function jumpToTarget(target: ReplayJumpTarget) {
    bridge.jumpTo(target);
    hooks.onJump?.();
  }

  function jumpToEvent(ev: TacticalEvent) {
    jumpToTarget({
      t: Math.max(0, ev.t - 1.5),
      ...(ev.position ? { x: ev.position[0], z: ev.position[1], span: 980 } : {}),
      pause: false,
    });
  }

  function parsePerspective(val: string, b: BriefingBundle): AgentPerspective {
    if (val === "team:alpha") return { team: "alpha" };
    if (val === "team:bravo") return { team: "bravo" };
    if (val.startsWith("player:")) {
      const pid = Number(val.slice("player:".length));
      const p = b.players.find(item => item.id === pid);
      if (p) return { team: p.team, playerId: p.id };
    }
    return "omniscient";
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

  function renderVisionAudit(b: BriefingBundle) {
    const head = el("div", "rvp-section-title");
    head.append(el("h3", "", "阵营视野叠加 · 反外挂核查"), el("span", "", "3D 地形/林地通视"));

    const modeBar = el("div", "rvp-filters");
    const modes: { id: "off" | "alpha" | "bravo" | "both"; label: string }[] = [
      { id: "off", label: "关闭迷雾" },
      { id: "alpha", label: "Alpha 视野" },
      { id: "bravo", label: "Bravo 视野" },
      { id: "both", label: "双方对照" },
    ];
    const currentMode = bridge.getContext().visionOverlay ?? "off";
    const modeButtons: HTMLButtonElement[] = [];
    const syncModeButtons = (active: string) => {
      for (const btn of modeButtons) btn.setAttribute("aria-pressed", String(btn.dataset.mode === active));
    };
    let camSelectEl: HTMLSelectElement | null = null;
    syncVisionUi = () => {
      const ctx = bridge.getContext();
      syncModeButtons(ctx.visionOverlay ?? "off");
      if (camSelectEl) camSelectEl.value = ctx.trackCameraPlayerId != null ? String(ctx.trackCameraPlayerId) : "";
    };
    for (const m of modes) {
      const btn = el("button", "rvp-chip", m.label);
      btn.type = "button";
      btn.dataset.mode = m.id;
      btn.setAttribute("aria-pressed", String(currentMode === m.id));
      btn.onclick = () => {
        bridge.setDisplay?.({ visionOverlay: m.id });
        syncModeButtons(m.id);
      };
      modeButtons.push(btn);
      modeBar.append(btn);
    }

    const extraRows: HTMLElement[] = [head, modeBar];

    // 若实录回放（.replay.zip）包含 PlayerCamera，提供实录游戏内玩家视角落点追踪
    if (currentScene?.cameras.length) {
      const camRow = el("div", "rvp-pov-row");
      const camSel = el("select");
      camSel.setAttribute("aria-label", "追踪某位玩家的游戏内实录镜头位置");
      camSel.add(new Option("不显示实录玩家镜头（PlayerCamera）", ""));
      for (const cam of currentScene.cameras) {
        const p = b.players.find(item => item.id === cam.player);
        camSel.add(new Option(p ? `${p.team.toUpperCase()} · ${p.name} 实录镜头` : `玩家 #${cam.player} 实录镜头`, String(cam.player)));
      }
      const curTracked = bridge.getContext().trackCameraPlayerId;
      camSel.value = curTracked != null ? String(curTracked) : "";
      camSel.onchange = () => {
        const pid = camSel.value ? Number(camSel.value) : null;
        bridge.setDisplay?.({ trackCameraPlayerId: pid });
      };
      camSelectEl = camSel;
      camRow.append(camSel);
      extraRows.push(camRow);
    }

    const scanFold = el("details", "rvp-fold");
    const scanSum = el("summary", "", "盲射 / 视野外异常打击扫描");
    const scanBody = el("div", "rvp-fold-body");
    const scanBtn = el("button", "rvp-btn", "扫描本局视野外异常打击");
    scanBtn.type = "button";
    const scanNote = el("p", "rvp-note", "检出针对估算迷雾中未点亮目标的远程锁定或高精度盲炮，点击条目直飞现场并开启射手阵营视野核查。");
    const scanList = el("div", "rvp-events");

    scanBtn.onclick = () => {
      if (!currentScene) return;
      scanBtn.disabled = true;
      scanBtn.textContent = "正在结合地形与林地扫描…";
      const report = detectVisionAnomalies(currentScene, terrainAdapter(), {
        catalog: stealthMap.size ? { stealth: stealthMap } : undefined,
      });
      scanBtn.disabled = false;
      scanBtn.textContent = `重新扫描（检出 ${report.anomalies.length} 条候选）`;
      scanList.replaceChildren();

      if (!report.anomalies.length) {
        scanNote.textContent = `已扫描 ${report.scannedEvents} 次非轻武器交战，未检出显著的无视野远程打击异常。${report.disclaimer}`;
        return;
      }
      const summaryLine = report.byPlayer
        .slice(0, 4)
        .map(p => `${p.playerName}(高疑 ${p.highCount}/共 ${p.totalCount})`)
        .join(" · ");
      scanNote.textContent = `统计：${summaryLine}。${report.disclaimer}`;

      for (const a of report.anomalies.slice(0, 30)) {
        const btn = el("button", `rvp-event imp-${a.confidence === "high" ? 3 : 2}`);
        btn.type = "button";
        const meta = el("div", "rvp-event-meta");
        meta.append(
          el("time", "", clock(a.t)),
          el("span", "rvp-tag", a.confidence === "high" ? "高疑盲射" : "中疑盲射"),
          el("span", "rvp-zone-tag", `${a.shooterTeam.toUpperCase()} · ${a.shooterPlayerName}`),
        );
        btn.append(meta, el("p", "", a.summary));
        btn.onclick = () => {
          bridge.setDisplay?.({
            visionOverlay: a.shooterTeam,
            trackCameraPlayerId: currentScene?.cameras.some(c => c.player === a.shooterPlayerId) ? a.shooterPlayerId : null,
          });
          syncModeButtons(a.shooterTeam);
          jumpToTarget({ t: Math.max(0, a.t - 1), x: a.targetPos[0], z: a.targetPos[1], span: 1200, pause: true });
        };
        scanList.append(btn);
      }
    };

    scanBody.append(scanBtn, scanNote, scanList);
    scanFold.append(scanSum, scanBody);
    extraRows.push(scanFold);
    visionBox.replaceChildren(...extraRows);
  }

  function renderAiSection(b: BriefingBundle) {
    const provider = () => new OpenAIAgentProvider(llmConfig);
    const head = el("div", "rvp-head");
    const statusPill = el("span", "rvp-pill");
    const syncPill = () => {
      const ready = provider().isConfigured();
      statusPill.textContent = ready ? `已就绪 · ${llmConfig.model}` : "待配置 Token / API";
      statusPill.classList.toggle("is-ready", ready);
    };
    syncPill();
    head.append(el("h3", "", "AI 战局助手 · 辅助操控"), statusPill);

    // 1. 自备 API 配置折叠区（未配置时默认展开，保存后自动收起）
    const cfgFold = el("details", "rvp-ai-cfg");
    cfgFold.open = !provider().isConfigured();
    const cfgSummary = el("summary", "", "接口配置（自备 OpenAI 兼容 Token / API）");
    const cfgBody = el("div", "rvp-ai-cfg-body");

    const presetBar = el("div", "rvp-ai-presets");
    const urlInput = el("input");
    urlInput.type = "url";
    urlInput.placeholder = "https://api.deepseek.com/v1";
    urlInput.value = llmConfig.baseUrl;
    urlInput.setAttribute("aria-label", "API Base URL");

    const keyWrap = el("div", "rvp-key-wrap");
    const keyInput = el("input");
    keyInput.type = "password";
    keyInput.placeholder = "sk-...（本地 Ollama 可留空）";
    keyInput.value = llmConfig.apiKey;
    keyInput.autocomplete = "off";
    keyInput.spellcheck = false;
    keyInput.setAttribute("aria-label", "API Token");
    const toggleKey = el("button", "rvp-mini-btn", "显");
    toggleKey.type = "button";
    toggleKey.title = "显示或隐藏 Token";
    toggleKey.onclick = () => {
      const show = keyInput.type === "password";
      keyInput.type = show ? "text" : "password";
      toggleKey.textContent = show ? "隐" : "显";
    };
    keyWrap.append(keyInput, toggleKey);

    const modelInput = el("input");
    modelInput.type = "text";
    modelInput.placeholder = "模型名，如 deepseek-chat / gpt-4o-mini";
    modelInput.value = llmConfig.model;
    modelInput.setAttribute("aria-label", "模型名称");

    for (const preset of LLM_PROVIDER_PRESETS) {
      const chip = el("button", "rvp-chip", preset.label);
      chip.type = "button";
      chip.onclick = () => {
        urlInput.value = preset.baseUrl;
        modelInput.value = preset.defaultModel;
        cfgNote.textContent = preset.requiresKey
          ? `已填入 ${preset.label} 预设，请补全 API Token 后点击保存。`
          : `已填入 ${preset.label} 本地预设（无需 Token），可直接测试连接。`;
      };
      presetBar.append(chip);
    }

    const cfgRow = (label: string, control: HTMLElement) => {
      const row = el("label", "rvp-ai-field");
      row.append(el("span", "", label), control);
      return row;
    };

    const cfgActions = el("div", "rvp-ai-cfg-actions");
    const saveBtn = el("button", "rvp-btn primary", "保存配置");
    saveBtn.type = "button";
    const testBtn = el("button", "rvp-btn", "测试连接");
    testBtn.type = "button";
    const clearBtn = el("button", "rvp-mini-btn", "清除");
    clearBtn.type = "button";
    cfgActions.append(saveBtn, testBtn, clearBtn);

    const cfgNote = el("p", "rvp-note", "Token 仅保存于当前浏览器 localStorage，直接请求你填写的接口，不经本项目服务器。");

    const readConfigInputs = (): OpenAIAgentConfig => ({
      baseUrl: normalizeBaseUrl(urlInput.value),
      apiKey: keyInput.value.trim(),
      model: modelInput.value.trim(),
      maxSteps: llmConfig.maxSteps,
    });

    saveBtn.onclick = () => {
      llmConfig = readConfigInputs();
      saveLlmConfig(llmConfig);
      syncPill();
      if (provider().isConfigured()) {
        cfgNote.textContent = `已保存本地配置（${llmConfig.model}），可直接提问或下达回放操作指令。`;
        cfgFold.open = false;
      } else {
        cfgNote.textContent = "配置已暂存，但尚缺 Base URL、Model 或 API Token。";
      }
    };

    testBtn.onclick = async () => {
      llmConfig = readConfigInputs();
      saveLlmConfig(llmConfig);
      syncPill();
      testBtn.disabled = true;
      cfgNote.textContent = "正在验证接口连通性与鉴权…";
      const res = await provider().testConnection();
      cfgNote.textContent = res.message;
      testBtn.disabled = false;
    };

    clearBtn.onclick = () => {
      clearLlmConfig();
      llmConfig = { ...DEFAULT_LLM_CONFIG };
      urlInput.value = llmConfig.baseUrl;
      keyInput.value = "";
      modelInput.value = llmConfig.model;
      syncPill();
      cfgNote.textContent = "已清除本机保存的 API 配置与 Token。";
    };

    cfgBody.append(
      presetBar,
      cfgRow("Base URL", urlInput),
      cfgRow("API Token", keyWrap),
      cfgRow("Model", modelInput),
      cfgActions,
      cfgNote,
    );
    cfgFold.append(cfgSummary, cfgBody);

    // 2. 视野模式（上帝视角 / Alpha 阵营共享视野 / Bravo 阵营共享视野 / 阵营内单玩家聚焦）+ AI 操控开关
    const bar = el("div", "rvp-ai-bar");
    const perspSel = el("select");
    perspSel.setAttribute("aria-label", "AI 观察视角与战争迷雾模式");
    perspSel.add(new Option("上帝复盘视角（全图数据）", "omniscient"));
    perspSel.add(new Option("Alpha 阵营视野（队友共享 FoW）", "team:alpha"));
    perspSel.add(new Option("Bravo 阵营视野（队友共享 FoW）", "team:bravo"));
    const playerGroup = document.createElement("optgroup");
    playerGroup.label = "阵营共享视野 · 聚焦单玩家指挥";
    for (const p of b.players) {
      playerGroup.append(new Option(`${p.team.toUpperCase()} 共享视野 · ${p.name}`, `player:${p.id}`));
    }
    perspSel.append(playerGroup);
    if ([...perspSel.options].some(o => o.value === selectedPerspectiveValue)) {
      perspSel.value = selectedPerspectiveValue;
    } else {
      selectedPerspectiveValue = "omniscient";
      perspSel.value = "omniscient";
    }
    perspSel.onchange = () => { selectedPerspectiveValue = perspSel.value; };

    const ctrlLabel = el("label", "rvp-ai-toggle");
    const ctrlBox = el("input");
    ctrlBox.type = "checkbox";
    ctrlBox.checked = allowAiControl;
    ctrlBox.onchange = () => { allowAiControl = ctrlBox.checked; };
    ctrlLabel.append(ctrlBox, "允许 AI 操控镜头/播放/图层");
    bar.append(perspSel, ctrlLabel);

    // 3. 快捷提问与辅助操控指令芯片
    const quickBar = el("div", "rvp-ai-prompts");
    const chatLog = el("div", "rvp-ai-chat");
    const renderEmptyChat = () => {
      if (chatLog.childElementCount) return;
      chatLog.append(el("p", "rvp-empty", "可直接询问战局转折、视野盲区，或直接发操作指令（如“切到卫星透视视角”、“定位并跟拍最贵防空”）。"));
    };
    renderEmptyChat();

    const form = el("form", "rvp-ai-form");
    const textarea = el("textarea");
    textarea.rows = 2;
    textarea.placeholder = "输入复盘问题或辅助操作指令（Enter 发送，Shift+Enter 换行）";
    textarea.setAttribute("aria-label", "向 AI 战局助手提问或下达操作指令");

    const formActions = el("div", "rvp-ai-form-actions");
    const sendBtn = el("button", "rvp-btn primary", "发送");
    sendBtn.type = "submit";
    const clearChatBtn = el("button", "rvp-mini-btn", "清空");
    clearChatBtn.type = "button";
    clearChatBtn.onclick = () => {
      if (activeAbort) { activeAbort.abort(); activeAbort = null; }
      chatHistory = [];
      chatLog.replaceChildren();
      renderEmptyChat();
    };
    formActions.append(sendBtn, clearChatBtn);
    form.append(textarea, formActions);

    const runPrompt = async (question: string) => {
      const q = question.trim();
      if (!q || !bundle) return;
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
        return;
      }
      // 读取最新输入框中的配置（防止用户填完忘点保存）
      const draft = readConfigInputs();
      if (draft.baseUrl && draft.model) {
        llmConfig = draft;
      }
      const p = provider();
      if (!p.isConfigured()) {
        cfgFold.open = true;
        cfgNote.textContent = "请先填写有效的 API Token 与 Model（本地 Ollama 可留空 Token）。";
        return;
      }

      if (chatLog.querySelector(".rvp-empty")) chatLog.replaceChildren();
      const userMsg = el("div", "rvp-msg role-user", q);
      const botMsg = el("div", "rvp-msg role-assistant");
      const statusEl = el("div", "rvp-ai-status", "准备中…");
      const toolLog = el("div", "rvp-tool-log");
      const bodyEl = el("div", "rvp-msg-body");
      botMsg.append(statusEl, toolLog, bodyEl);
      chatLog.append(userMsg, botMsg);
      chatLog.scrollTop = chatLog.scrollHeight;

      const controller = new AbortController();
      activeAbort = controller;
      sendBtn.textContent = "中止";
      textarea.disabled = true;

      const perspective = parsePerspective(selectedPerspectiveValue, b);
      const toolkit = makeToolkit() ?? undefined;
      let finalAnswer = "";

      try {
        for await (const chunk of p.ask({
          bundle: b,
          question: q,
          history: chatHistory,
          toolkit,
          loop: { perspective, allowControl: allowAiControl, maxSteps: llmConfig.maxSteps },
          signal: controller.signal,
        })) {
          if (chunk.status) statusEl.textContent = chunk.status;
          if (chunk.toolCall) {
            const label = TOOL_LABEL[chunk.toolCall.name] ?? chunk.toolCall.name;
            const summary = summarizeToolArgs(chunk.toolCall.arguments);
            const chip = el("span", "rvp-tool-chip running", summary ? `${label}(${summary})` : label);
            chip.dataset.callId = chunk.toolCall.id;
            toolLog.append(chip);
          }
          if (chunk.toolResult) {
            const chip = toolLog.querySelector<HTMLElement>(`[data-call-id="${CSS.escape(chunk.toolResult.callId)}"]`);
            if (chip) {
              chip.classList.remove("running");
              const out = chunk.toolResult.output as { ok?: boolean; error?: string; skipped?: boolean } | null;
              const failed = Boolean(out && (out.error || out.ok === false));
              chip.classList.add(failed ? "warn" : "ok");
            }
          }
          if (chunk.text) {
            finalAnswer = chunk.text;
            renderRichReply(bodyEl, finalAnswer, jumpToTarget);
          }
          chatLog.scrollTop = chatLog.scrollHeight;
        }
        statusEl.remove();
        if (finalAnswer) {
          chatHistory.push({ role: "user", content: q }, { role: "assistant", content: finalAnswer });
          if (chatHistory.length > 16) chatHistory = chatHistory.slice(-16);
        }
      } catch (err) {
        statusEl.remove();
        bodyEl.replaceChildren(el("p", "rvp-ai-err", (err as Error).message));
      } finally {
        if (activeAbort === controller) activeAbort = null;
        sendBtn.textContent = "发送";
        textarea.disabled = false;
        textarea.focus();
        chatLog.scrollTop = chatLog.scrollHeight;
      }
    };

    for (const item of QUICK_PROMPTS) {
      const chip = el("button", "rvp-chip", item.label);
      chip.type = "button";
      chip.onclick = () => void runPrompt(item.prompt);
      quickBar.append(chip);
    }

    form.onsubmit = e => {
      e.preventDefault();
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
        return;
      }
      const q = textarea.value;
      if (!q.trim()) return;
      textarea.value = "";
      void runPrompt(q);
    };
    textarea.onkeydown = e => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    };

    aiBox.replaceChildren(head, cfgFold, bar, quickBar, chatLog, form);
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
      jumpToTarget({ t: frac * b.meta.duration, pause: false });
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

  function renderExportFold(b: BriefingBundle) {
    const sum = el("summary", "", `离线数据导出（MD / Bundle v${b.schemaVersion} / 阵营 POV）`);
    const body = el("div", "rvp-fold-body");
    const status = el("p", "rvp-note", "供离线训练、脚本复盘或粘贴到外部对话工具使用。");
    const actions = el("div", "rvp-actions");

    const copyMd = el("button", "rvp-btn", "复制战报摘要 (MD)");
    copyMd.type = "button";
    copyMd.onclick = async () => {
      const md = formatBriefingMarkdown(b);
      try {
        await navigator.clipboard.writeText(md);
        status.textContent = `已复制 Markdown 摘要（${md.length} 字符）。`;
      } catch {
        downloadText(`BA-Briefing-${b.meta.matchId}-summary.md`, md, "text/markdown;charset=utf-8");
        status.textContent = "剪贴板不可用，已改为下载 Markdown 文件。";
      }
    };

    const dlBundle = el("button", "rvp-btn", "导出 Bundle JSON");
    dlBundle.type = "button";
    dlBundle.onclick = () => {
      downloadText(`BA-Briefing-${b.meta.matchId}-bundle.json`, JSON.stringify(b, null, 2), "application/json");
      status.textContent = `已导出 BriefingBundle v${b.schemaVersion}。`;
    };
    actions.append(copyMd, dlBundle);

    const povRow = el("div", "rvp-pov-row");
    const povSel = el("select");
    povSel.setAttribute("aria-label", "选择要导出的战争迷雾 POV 视角");
    povSel.add(new Option("Alpha 阵营共享视野 POV", "team:alpha"));
    povSel.add(new Option("Bravo 阵营共享视野 POV", "team:bravo"));
    for (const p of b.players) {
      povSel.add(new Option(`${p.team.toUpperCase()} 共享视野 · ${p.name}`, `player:${p.id}`));
    }
    const dlPov = el("button", "rvp-btn", "导出 POV 样本");
    dlPov.type = "button";
    dlPov.onclick = () => {
      if (!currentScene) return;
      const val = povSel.value;
      const catalog = stealthMap.size ? { stealth: stealthMap } : undefined;
      if (val.startsWith("team:")) {
        const team = val.slice(5) as TeamSide;
        const ep = exportTeamPovEpisode(currentScene, terrainAdapter(), team, { stepSec: 15, catalog });
        downloadText(`BA-Briefing-${b.meta.matchId}-team-pov-${team}.json`, JSON.stringify(ep), "application/json");
        status.textContent = `已导出 ${team.toUpperCase()} 阵营共享视野样本（${ep.frames.length} 帧，队友共享视野，未点亮敌军已剔除）。`;
      } else {
        const pid = Number(val.slice("player:".length));
        const ep = exportPlayerPovEpisode(currentScene, terrainAdapter(), pid, { stepSec: 15, catalog });
        downloadText(`BA-Briefing-${b.meta.matchId}-player-pov-${pid}.json`, JSON.stringify(ep), "application/json");
        status.textContent = `已导出 ${ep.playerName} 阵营共享视野 + 动作增量样本（${ep.frames.length} 帧）。`;
      }
    };
    povRow.append(povSel, dlPov);

    body.append(actions, povRow, status);
    exportFold.replaceChildren(sum, body);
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
      currentMatchId = null;
      chatHistory = [];
      bundle = null;
      summaryBox.replaceChildren(el("p", "rvp-empty", "载入一场对局后，这里将生成战局总览、阵营视野叠加、自接 Token/API 的 AI 复盘与操控助手，以及关键事件流。"));
      visionBox.replaceChildren();
      aiBox.replaceChildren();
      chartBox.replaceChildren();
      eventsBox.replaceChildren();
      playersBox.replaceChildren();
      exportFold.replaceChildren();
      return;
    }
    if (scene.match !== currentMatchId) {
      currentMatchId = scene.match;
      chatHistory = [];
      selectedPerspectiveValue = "omniscient";
    }
    bundle = analyzeScene(scene, { specNames });
    renderSummary(bundle);
    renderVisionAudit(bundle);
    renderAiSection(bundle);
    renderChart(bundle);
    renderEvents(bundle);
    renderPlayers(bundle);
    renderExportFold(bundle);
  }

  buildBatraceSection();
  renderAll(null);

  return {
    update: renderAll,
    syncState: () => syncVisionUi?.(),
    getBundle: () => bundle,
    createToolkit: makeToolkit,
  };
}
