// 独立回放查看器：右侧栏导入游戏的回放压缩包，在 Web Worker 里整理成场景后交给 ReplayViewer 播放。

import "./style.css";

import { importReplay } from "./import";
import { unitSpecById } from "./import/unit-specs";
import { mountReviewPanel } from "./review-panel";
import { componentNames, damageNames, stressNames } from "./replay/unit-status";
import { sampleTrack } from "./replay/scene";
import { teamPalette } from "./replay/player-palette";
import { mountLegendEditor } from "./legend-editor";
import { clock, replayThemes, ReplayViewer, type SceneFile } from "./replay";
import unitAtlasUrl from "./replay/unit-label-assets/units.webp";
import unitAtlasIndex from "./replay/unit-label-assets/units.json";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const EMPTY = "把游戏的回放文件（ru_fight_<比赛编号>.replay.zip）拖进页面，或在右侧选择。\n文件只在浏览器里解析，不会上传。";
const THEME_KEY = "ba-replay.theme";

let applyThemeById: ((id: string) => void) | null = null;
const initialTheme = replayThemes.find(t => t.id === localStorage.getItem(THEME_KEY)) ?? replayThemes[0];
const viewer = new ReplayViewer($("viewer"), {
  maps: `${import.meta.env.BASE_URL}maps/`,
  theme: initialTheme,
  palette: teamPalette(initialTheme),
  optionsHost: $("replay-options"),
  trailFilePrefix: "BA-Briefing",
  emptyText: EMPTY,
  globalKeys: true,
  onThemeRequest: id => applyThemeById?.(id),
});

const previewParams = new URLSearchParams(location.search);
const labelPreview = previewParams.has("unit-labels");
const soundPreview = previewParams.has("audio-preview")
  ? import("./audio-preview").then(module => module.mountAudioPreview(viewer))
  : null;
if (soundPreview) document.querySelector<HTMLAnchorElement>(".showcase")!.search = "?showcase=10007718&audio-preview";

// ---------------------------------------------------------------- 自适应抽屉与面板分页

const panelToggle = $<HTMLButtonElement>("panel-toggle");
const panelClose = $<HTMLButtonElement>("panel-close");
const panelBackdrop = $("panel-backdrop");
const tabButtons = [...document.querySelectorAll<HTMLButtonElement>(".panel-tabs [data-tab]")];
const tabPanes = [...document.querySelectorAll<HTMLElement>(".tab-pane[data-pane]")];
const isDrawerLayout = () => window.matchMedia("(max-width: 900px), (max-height: 500px) and (max-width: 960px)").matches;
let activeTab = soundPreview ? "import" : labelPreview ? "unit" : "review";

function setTab(tab: string) {
  activeTab = tab;
  for (const btn of tabButtons) btn.setAttribute("aria-selected", String(btn.dataset.tab === tab));
  for (const pane of tabPanes) pane.hidden = pane.dataset.pane !== tab;
  syncUnitMini();
}
for (const btn of tabButtons) btn.onclick = () => setTab(btn.dataset.tab!);

function setDrawer(open: boolean) {
  const show = open && isDrawerLayout();
  document.body.classList.toggle("panel-open", show);
  panelBackdrop.hidden = !show;
  panelToggle.setAttribute("aria-expanded", String(show));
  panelToggle.textContent = show ? "收起面板" : "复盘面板";
}
panelToggle.onclick = () => setDrawer(!document.body.classList.contains("panel-open"));
panelClose.onclick = () => setDrawer(false);
panelBackdrop.onclick = () => setDrawer(false);
window.addEventListener("resize", () => { if (!isDrawerLayout()) setDrawer(false); });
window.addEventListener("keydown", e => {
  if (e.key === "Escape" && document.body.classList.contains("panel-open")) {
    e.preventDefault();
    setDrawer(false);
  }
});

const reviewPanel = mountReviewPanel($("review-host"), viewer, {
  onJump: () => { if (isDrawerLayout()) setDrawer(false); },
});

// 暴露给未来浏览器插件 / 外部 Agent Loop 的只读调试与控制桥接
(window as unknown as Record<string, unknown>).__BA_BRIEFING__ = {
  viewer,
  bridge: viewer.bridge(),
  getBundle: () => reviewPanel.getBundle(),
  createToolkit: () => reviewPanel.createToolkit(),
};

// ---------------------------------------------------------------- 主题

const themeSelect = $<HTMLSelectElement>("theme");
const useColors = mountLegendEditor(viewer, initialTheme, sync);
for (const t of replayThemes) themeSelect.add(new Option(t.label, t.id));
themeSelect.value = localStorage.getItem(THEME_KEY) ?? replayThemes[0].id;
applyThemeById = (id: string) => {
  const theme = replayThemes.find(t => t.id === id);
  if (!theme) return;
  themeSelect.value = theme.id;
  useColors(theme);
  void gallery?.then(g => g.setTheme(theme));
  localStorage.setItem(THEME_KEY, theme.id);
};
themeSelect.onchange = () => applyThemeById?.(themeSelect.value);

// ---------------------------------------------------------------- 单位模型图鉴

// 顶栏「单位模型」打开，盖在回放上；地址带 ?models 时直接打开。打开时暂停回放，关上后接着播
const modelsButton = $<HTMLButtonElement>("models-open");
let gallery: Promise<import("./unit-gallery").UnitGallery> | null = null;
let galleryOpen = false;
let resumeAfterGallery = false;

function galleryUrl(on: boolean) {
  const params = new URLSearchParams(location.search);
  if (on) params.set("models", ""); else params.delete("models");
  const search = params.toString().replace(/(^|&)models=(?=&|$)/, "$1models");
  history.replaceState(null, "", `${location.pathname}${search ? `?${search}` : ""}${location.hash}`);
}

async function setGallery(on: boolean) {
  if (on === galleryOpen) return;
  galleryOpen = on;
  modelsButton.setAttribute("aria-pressed", String(on));
  document.body.classList.toggle("models-open", on);
  galleryUrl(on);
  if (on) {
    resumeAfterGallery = viewer.isPlaying;
    if (resumeAfterGallery) viewer.setPlaying(false);
    window.scrollTo({ top: 0 });
  } else {
    if (resumeAfterGallery) viewer.setPlaying(true);
    if (document.activeElement?.closest("#unit-gallery")) modelsButton.focus();
    if (!gallery) return;
  }
  try {
    gallery ??= import("./unit-gallery").then(module =>
      module.mountUnitGallery(document.body, replayThemes.find(t => t.id === themeSelect.value) ?? initialTheme, () => void setGallery(false)));
    (await gallery).show(galleryOpen);
  } catch {
    gallery = null;
    if (galleryOpen) void setGallery(false);
    showStatus("单位模型加载失败，请重试。", true);
  }
}

modelsButton.onclick = () => void setGallery(!galleryOpen);
// 图鉴打开时，回放的空格、方向键和 F1 不生效；Esc 关上图鉴
window.addEventListener("keydown", e => {
  if (!galleryOpen) return;
  if (e.key === "Escape") { e.preventDefault(); void setGallery(false); return; }
  if (e.code === "Space" || e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "F1") {
    e.stopPropagation();
    if (e.key === "F1") e.preventDefault();
  }
}, true);

// ---------------------------------------------------------------- 导入

const fileInput = $<HTMLInputElement>("file");
const importStatus = $("import-status");
let busy = false;
let loadingShowcase = false;

function showStatus(text: string, error = false) {
  importStatus.textContent = text;
  importStatus.classList.toggle("error", error);
  importStatus.setAttribute("role", error ? "alert" : "status");
}

const legacyShowcase = previewParams.get("showcase") === "10007718"
  || previewParams.has("audio-preview")
  || previewParams.has("unit-labels")
  || previewParams.has("supply-preview")
  || previewParams.has("terrain-preview");
const showcaseId = legacyShowcase ? "10007718" : "10039467";
const showcaseLabel = legacyShowcase ? "Central Village 展示对局" : "Klaipeda 展示对局";
const showcaseDownload = new AbortController();

async function openShowcase() {
  const { signal } = showcaseDownload;
  showStatus(`正在载入 ${showcaseLabel}…`);
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}showcase/${showcaseId}.json`, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const scene: SceneFile = await response.json();
    if (!signal.aborted) await open(scene);
  } catch (error) {
    if (!signal.aborted) showStatus(`载入展示对局失败：${(error as Error).message}`, true);
  }
}

async function open(source: File | SceneFile) {
  if (busy) return;
  const importing = source instanceof File;
  if (importing) {
    void setGallery(false);
    showcaseDownload.abort();
    if (loadingShowcase) viewer.clear(EMPTY);
    busy = true;
    $("drop").classList.add("busy");
    fileInput.disabled = true;
  } else {
    loadingShowcase = true;
  }
  const label = importing ? source.name : showcaseLabel;
  showStatus(`正在载入 ${label}…`);
  try {
    const { scene, ms } = importing ? await importReplay(source) : { scene: source, ms: undefined };
    await viewer.load(scene, null);
    useColors(replayThemes.find(t => t.id === themeSelect.value) ?? initialTheme);
    if (!importing) {
      const preview = await soundPreview;
      if (showcaseDownload.signal.aborted) return;
      if (preview) preview.cueShowcase();
      else if (previewParams.has("supply-preview") && scene.supplies?.length) {
        // 两辆 Antey 旁的补给堆在 03:58.84 开始持续消耗库存。
        const blast = previewParams.get("supply-preview") === "explosion" ? scene.supplyExplosions?.[0] : undefined;
        const point = blast ?? scene.supplies.find(p => p.id === 187535);
        if (point) {
          viewer.seek(blast ? blast.t - 1 : 237);
          viewer.setSpeed(1);
          viewer.stage.focus.set(point.x, viewer.surfaceSnapshot()!.height(point.x, point.z), point.z);
          viewer.stage.span = 450;
          viewer.stage.invalidate();
        }
      } else if (labelPreview) {
        // Central Village 的铠甲在此时有三项实录损伤。
        const unit = viewer.scene?.byId.get(187571);
        viewer.seek(1397);
        viewer.setLayer("unitLabels", true);
        if (unit && sampleTrack(unit.track, viewer.time, viewer.stage.focus)) {
          viewer.stage.span = 850;
          viewer.select(unit.id);
        }
      } else if (previewParams.has("terrain-preview") && scene.buildingDestructions?.length) {
        // Central Village: the first destruction volley hits the apartments beside Foxtrot.
        viewer.seek(scene.buildingDestructions[0][0] - 2);
        viewer.setSpeed(1);
        viewer.stage.focus.set(4400, 104, -4355);
        viewer.stage.span = 240;
        viewer.stage.invalidate();
      } else {
        viewer.seek(legacyShowcase ? 30 * 60 + 30 : 20 * 60 + 20);
        viewer.frameObjectives();
      }
    }
    showMatch(scene, label, ms);
    reviewPanel.update(viewer.scene);
    if (!importing && labelPreview && !soundPreview) setTab("unit");
    showStatus(`已载入 ${label}`);
  } catch (error) {
    if (importing || !showcaseDownload.signal.aborted) showStatus(`${label}：${(error as Error).message}`, true);
  } finally {
    if (importing) {
      busy = false;
      $("drop").classList.remove("busy");
      fileInput.disabled = false;
      fileInput.value = "";
    } else {
      loadingShowcase = false;
    }
  }
}

fileInput.onchange = () => {
  const file = fileInput.files?.[0];
  if (file) void open(file);
};

// 整页都能拖放；只在拖的是文件时显示提示
const overlay = $("drop-overlay");
let depth = 0;
const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;
window.addEventListener("dragenter", e => { if (hasFiles(e)) { depth++; overlay.hidden = false; } });
window.addEventListener("dragleave", e => { if (hasFiles(e) && --depth <= 0) { depth = 0; overlay.hidden = true; } });
window.addEventListener("dragover", e => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = "copy"; } });
window.addEventListener("drop", e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  depth = 0;
  overlay.hidden = true;
  const file = e.dataTransfer?.files[0];
  if (file) void open(file);
});

// ---------------------------------------------------------------- 对局信息

const teamName = (team: string | null) => (team === "alpha" ? "Alpha" : team === "bravo" ? "Bravo" : "—");

function showMatch(scene: SceneFile, fileName: string, ms?: number) {
  const rows: [string, string][] = [
    ["地图", scene.mapName || scene.map || "未知"],
    ["比赛编号", String(scene.match)],
    ["时长", clock(scene.duration)],
    ["胜方", teamName(scene.winner)],
    ["单位", String(scene.units.length)],
    ["客户端", scene.client || "—"],
  ];
  if (ms !== undefined) rows.push(["解析", `${ms} ms`]);
  const info = $("match-info");
  info.replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = k;
    dd.textContent = v;
    return [dt, dd];
  }));
  info.title = fileName;

  $("match-card").hidden = false;
  sync();
}

// ---------------------------------------------------------------- 选中单位与真实兵牌剪影

const unitIcons: Record<number, number[]> = unitAtlasIndex;
let unitAtlasImage: HTMLImageElement | null = null;
const unitSilhouette = $<HTMLCanvasElement>("unit-silhouette");
const unitMini = $<HTMLButtonElement>("unit-mini");
unitMini.onclick = () => {
  setTab("unit");
  if (isDrawerLayout()) setDrawer(true);
};

function drawUnitSilhouette(unitId: number, options?: number[]) {
  const row = unitIcons[unitId];
  let idx = row ? row[0] : -1;
  if (row && options?.length) {
    for (let i = row.length - 2; i >= 1; i -= 2) {
      if (options.includes(row[i])) { idx = row[i + 1]; break; }
    }
  }
  if (idx < 0) { unitSilhouette.hidden = true; return; }
  if (!unitAtlasImage) {
    unitAtlasImage = new Image();
    unitAtlasImage.onload = () => sync();
    unitAtlasImage.src = unitAtlasUrl;
  }
  if (!unitAtlasImage.complete || !unitAtlasImage.naturalWidth) { unitSilhouette.hidden = true; return; }
  const ctx = unitSilhouette.getContext("2d")!;
  ctx.clearRect(0, 0, unitSilhouette.width, unitSilhouette.height);
  ctx.drawImage(unitAtlasImage, (idx % 16) * 104, Math.floor(idx / 16) * 54, 104, 54, 0, 0, 104, 54);
  unitSilhouette.hidden = false;
}

function syncUnitMini() {
  const card = viewer.unitCard(viewer.selected);
  unitMini.hidden = !card || activeTab === "unit";
  if (!card) return;
  $("unit-mini-dot").style.background = card.owner?.color ?? "";
  $("unit-mini-name").textContent = card.name;
  const hp = card.readings?.health == null ? card.status : `${Math.round(card.readings.health * 10) / 10}/${card.readings.maxHealth ?? "?"} HP`;
  const radTag = card.radarState === "on" ? " · 雷达开" : card.radarState === "off" ? " · 雷达关" : "";
  $("unit-mini-sub").textContent = `${hp}${radTag}`;
}

function sync() {
  syncUnitMini();
  reviewPanel.syncState();
  const card = viewer.unitCard(viewer.selected);
  const supply = card ? null : viewer.selectedSupplyText;
  const weight = $("supply-weight");
  weight.hidden = supply === null;
  weight.textContent = supply;
  $("unit-empty").hidden = !!card || supply !== null;
  $("unit-body").hidden = !card;
  if (!card) { unitSilhouette.hidden = true; return; }
  const unitObj = viewer.scene?.byId.get(card.id);
  if (unitObj) drawUnitSilhouette(unitObj.unit, unitObj.options);
  else unitSilhouette.hidden = true;
  $("unit-name").textContent = card.name;
  const owner = $("unit-owner");
  owner.textContent = `${card.playerName} · ${card.owner?.label ?? ""}`;
  owner.style.color = card.owner?.color ?? "";
  $("unit-kind").textContent = card.kind;
  $("unit-cost").textContent = unitObj?.cost == null ? "—" : `${unitObj.cost} Pts`;
  $("unit-id").textContent = `#${card.id}`;
  $("unit-life").textContent = card.status;
  const state = card.readings;
  $("unit-hp").textContent = state?.health == null ? "—" : `${Number(state.health.toFixed(1))} / ${state.maxHealth ?? "?"}`;
  $("unit-stress").textContent = state?.stressLevel == null ? (state?.stressImmune ? "不受压制" : "—") : `${stressNames[state.stressLevel]} · ${Math.round(state.stressRatio! * 100)}%`;
  const spec = unitObj ? unitSpecById(unitObj.unit) : undefined;
  const specBits: string[] = [];
  if (spec) {
    specBits.push(`对地 ${spec.opticsGround}m`);
    if (card.radarState === "on") {
      specBits.push(`雷达开 ${spec.radarLowAlt || spec.opticsLowAlt}/${spec.radarHighAlt || spec.opticsHighAlt}m`);
    } else if (card.radarState === "off") {
      specBits.push(`雷达关 (被动 ${spec.opticsLowAlt}/${spec.opticsHighAlt}m)`);
    } else if (card.radarState === "assumed_on") {
      specBits.push(`雷达估开 ${spec.radarLowAlt}/${spec.radarHighAlt}m`);
    } else if (spec.opticsLowAlt !== spec.opticsGround || spec.opticsHighAlt !== spec.opticsGround) {
      specBits.push(`对空 ${spec.opticsLowAlt}/${spec.opticsHighAlt}m`);
    }
    if (spec.stealth > 1) specBits.push(`隐蔽 ${spec.stealth}×`);
    if (spec.speedRoad > 0) specBits.push(`极速 ${Math.round(spec.speedRoad)}`);
  }
  $("unit-specs").textContent = specBits.length ? specBits.join(" · ") : "—";
  const parts = $("unit-components");
  parts.replaceChildren();
  const slots = state?.components;
  if (!slots) parts.textContent = "—";
  else {
    componentNames.forEach((name, i) => {
      const level = slots[i + 1];
      if (level === 0) return;
      const item = document.createElement("span");
      item.dataset.level = String(level);
      item.textContent = `${name} ${damageNames[level]}`;
      parts.append(item);
    });
    if (!parts.childElementCount) parts.textContent = "全部正常";
  }
  const metric = viewer.scene?.report?.unitMetrics[String(card.id)];
  const notes: string[] = [];
  if (metric?.killedCount) notes.push(`击毁 ${metric.killedCount}`);
  if (metric?.damageDealt) notes.push(`伤害 ${Math.round(metric.damageDealt)}`);
  if (metric?.supplyConsumed) notes.push(`补给 ${Math.round(metric.supplyConsumed)}kg`);
  if (metric?.wasRefunded) notes.push("已回收");
  if (metric?.wasAirdropped) notes.push("空投");
  $("unit-extra").textContent = notes.length ? notes.join(" · ") : "—";
}

viewer.onChange = sync;

$("trail-open").onclick = () => { if (!busy) void viewer.openTrailMap(); };

setTab(activeTab);
if (new URLSearchParams(location.search).has("models")) void setGallery(true);
void openShowcase();
