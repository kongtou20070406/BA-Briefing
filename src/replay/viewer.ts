// 对局回放查看器：在宿主元素里建出地图画面、画面上的固定读数（地图名、机位、图例、击毁字幕、目标区与单位标签）
// 和底部的时间轴，载入一份场景文件后播放。不依赖 Vue 与 Tauri：应用的比赛记录页和独立查看器都用它，
// 侧栏（导入、观察者、图层、单位信息）由调用方自己做，通过 onChange 和 unitCard 取数据。

import "./viewer.css";
import { ReplayAudio } from "./sound";
import { soundEvents, type Cue } from "./sound-events";

import { DataTexture, Mesh, RGBAFormat, SRGBColorSpace, Vector3, type Material } from "three";

import type {
  ReplayControlBridge,
  ReplayDisplayCommand,
  ReplayJumpTarget,
  ReplayPlaybackCommand,
  ReplayViewContext,
} from "../analysis/schema";
import { EffectLayer } from "./effects";
import { findMap, loadMapIndex, loadReplayMap, matchZones, type MapEntry, type ReplayMap } from "./maps";
import { projectileModelKinds, unitModel } from "./models";
import { ObjectiveLayer } from "./objectives";
import { clock, MatchPlayback, type MatchOptions } from "./playback";
import { ProjectileLayer } from "./projectiles";
import { unitSpecById } from "../import/unit-specs";
import { prepareScene, radarStatusAt, sampleTrack, supplyLabelAt, type RadarLiveState, type ReplayScene, type SceneFile } from "./scene";
import { ReplayStage, type Projection } from "./stage";
import { heightfieldTerrain, type ReplayTerrain } from "./terrain";
import { assignPlayerStyles, briefingTheme, playerLabels, type PlayerStyle, type ReplayTheme } from "./theme";
import { TrailLayer } from "./trails";
import { UnitLayer } from "./unit-layer";
import { UnitLabels } from "./unit-labels";
import { layoutZoneTags } from "./label-layout";
import { SupplyLayer } from "./supplies";
import { VisionOverlay, type VisionMode } from "./vision-overlay";
import { statusAt } from "./unit-status";
import { openVideoExport, type VideoSize } from "./video-export";
import { addDeathBars } from "./death-timeline";
import { KillFeed } from "./kill-feed";
import type { VideoCapture } from "./video-preview";

export interface ViewerOptions {
  /** 地图资源目录（pack_maps.py 的输出），末尾斜杠可有可无。 */
  maps: string;
  theme?: ReplayTheme;
  palette?: ViewerPalette;
  /** 三种身份的称呼，默认本机、队友、对手。 */
  labels?: typeof playerLabels;
  /** 没有载入对局时画面中央的提示。 */
  emptyText?: string;
  /** 为 true 时页面任何地方的空格、方向键都控制播放（独立查看器）；否则只在查看器获得焦点时。 */
  globalKeys?: boolean;
  /** 网页把选项常驻侧栏；嵌入战报时默认收在画面右上角。 */
  optionsHost?: HTMLElement;
  trailFilePrefix?: string;
  /** 当外部控制器（如 AI 辅助操控）请求切换主题时由宿主同步执行。 */
  onThemeRequest?: (themeId: string) => void;
}

export interface ViewerPalette {
  /** 默认战报只区分阵营；轨迹图的玩家模式需要独立的玩家色。 */
  teamColorsOnly?: boolean;
  teams: Record<"alpha" | "bravo", string>;
  stylesFor(players: ReplayScene["players"]): Map<number, PlayerStyle>;
}

export type ViewerLayers = MatchOptions & { pads: boolean; supplies: boolean; focus: boolean; captions: boolean; unitLabels: boolean };
export type ViewName = "local" | "wide" | "top";

export interface UnitCard {
  id: number;
  name: string;
  kind: string;
  player: number;
  playerName: string;
  owner: PlayerStyle | undefined;
  status: string;
  readings: ReturnType<typeof statusAt> | undefined;
  /** 防空雷达当前实时状态（"on" 实测开 / "off" 实测关 / "assumed_on" 旧静态存档估算开 / "none" 无雷达）。 */
  radarState: RadarLiveState;
  /** 本局中该单位的雷达开关切换次数。 */
  radarToggles: number;
}

const SPEEDS = [0.5, 1, 2, 4, 8, 16, 32];
const CENTER_MS = 700;
const ZOOM_MS = 200;
const easeOutRemaining = (elapsed: number, duration: number) => (1 - Math.max(0, Math.min(1, elapsed / duration))) ** 3;

interface UnitFollow {
  id: number;
  offset: Vector3;
  start: number;
  wheelX: number;
  wheelY: number;
  zoomStart: number;
  fromSpan: number;
  toSpan: number;
}

const html = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

interface RangeOptionConfig {
  label: string;
  min: number;
  max: number;
  step: number;
  initial: number;
  format: (value: number) => string;
  onInput: (value: number) => void;
}

function rangeOption(cfg: RangeOptionConfig) {
  const row = html("label", "rv-slider-row");
  const head = html("span", "rv-slider-label", cfg.label);
  const slider = html("input", "rv-slider");
  Object.assign(slider, {
    type: "range",
    min: String(cfg.min),
    max: String(cfg.max),
    step: String(cfg.step),
    value: String(cfg.initial),
  });
  slider.setAttribute("aria-label", cfg.label);
  const amount = html("span", "rv-amount", cfg.format(cfg.initial));
  const syncTrack = (v: number) => {
    const pct = ((v - cfg.min) / Math.max(1e-6, cfg.max - cfg.min)) * 100;
    slider.style.setProperty("--pct", `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`);
    const text = cfg.format(v);
    amount.textContent = text;
    slider.setAttribute("aria-valuetext", text);
  };
  syncTrack(cfg.initial);
  slider.oninput = () => {
    const v = slider.valueAsNumber;
    syncTrack(v);
    cfg.onInput(v);
  };
  row.append(head, slider, amount);
  return row;
}

function percentOption(label: string, initial: number, onInput: (fraction: number) => void, zeroText?: string) {
  return rangeOption({
    label,
    min: 0,
    max: 100,
    step: 1,
    initial,
    format: v => (zeroText && v <= 0 ? zeroText : `${Math.round(v)}%`),
    onInput: v => onInput(v / 100),
  });
}

function switchOption(label: string, initial: boolean, onChange: (checked: boolean) => void) {
  const row = html("label", "rv-switch-row");
  const text = html("span", "rv-opt-label", label);
  const box = html("input", "rv-switch");
  box.type = "checkbox";
  box.checked = initial;
  box.onchange = () => onChange(box.checked);
  row.append(text, box);
  return { row, input: box };
}

const PLAY_ICON_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 2.8a.65.65 0 0 1 .98-.56l8.2 5.2a.65.65 0 0 1 0 1.12l-8.2 5.2a.65.65 0 0 1-.98-.56V2.8Z"/></svg>';
const PAUSE_ICON_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="2.6" width="3.2" height="10.8" rx="0.9"/><rect x="9.3" y="2.6" width="3.2" height="10.8" rx="0.9"/></svg>';

export class ReplayViewer {
  readonly root: HTMLDivElement;
  readonly stage: ReplayStage;
  readonly layers: ViewerLayers = { pads: true, supplies: true, trails: true, shots: true, bullets: true, cover: true, garrison: true, focus: true, captions: true, unitLabels: true };
  /** 观察者、选中单位或载入的对局变化时调用。 */
  onChange: (() => void) | null = null;

  private theme: ReplayTheme;
  private labels: typeof playerLabels;
  private units: UnitLayer;
  private badges = new UnitLabels(() => this.stage.invalidate());
  private trails: TrailLayer;
  private projectiles: ProjectileLayer;
  private effects: EffectLayer;
  private zones: ObjectiveLayer;
  private supplies: SupplyLayer;
  private vision: VisionOverlay;
  private terrain: ReplayTerrain | null = null;
  private map: ReplayMap | null = null;
  private mapIndex: Promise<MapEntry[]> | null = null;
  private match: MatchPlayback | null = null;
  private audio = new ReplayAudio();
  private skipAudioTick = false;
  private styles = new Map<number, PlayerStyle>();
  private observerId: number | null = null;
  private t = 0;
  private playing = false;
  private closeExport: (() => void) | null = null;
  private speed = 4;
  private lastTick = 0;
  private feed = new KillFeed();
  private reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private trailBack = html("button", "rv-trail-back", "返回回放");
  private trailOpener: HTMLElement | null = null;
  private trailContainer: HTMLElement | null = null;
  private trailMap: { dispose(): void; refreshColors(theme: ReplayTheme): void } | null = null;
  private resumeAfterTrails = false;
  private pointer: { x: number; y: number } | null = null;
  private touchPan = true;
  private readonly unitLabelsButton = html("button", "", "兵牌");
  private readonly projectionButton = html("button", "", "正交");
  private readonly visionButton = html("button", "", "视野");
  private projectionSegments: { value: Projection; button: HTMLButtonElement }[] = [];
  private visionSegments: { value: VisionMode; button: HTMLButtonElement }[] = [];
  private unitLabelsSub: HTMLElement | null = null;
  private captionsSub: HTMLElement | null = null;
  private visionSub: HTMLElement | null = null;
  private legacyRadarRow: HTMLElement | null = null;
  private radarTelemetryHint: HTMLElement | null = null;
  private reliefMultiplier = 1.0;
  private shadowStrength = 1.0;
  private showGrid = true;
  private showContours = true;
  private follow: UnitFollow | null = null;
  private zoneTags: HTMLSpanElement[] = [];
  private flickerTimer = 0;
  private loadToken = 0;
  private disposers: (() => void)[] = [];
  private clearDeathBars?: () => void;
  private layerInputs = new Map<keyof ViewerLayers, HTMLInputElement>();
  private layerChips = new Map<keyof ViewerLayers, HTMLButtonElement>();
  private el: {
    scene: HTMLDivElement; labels: HTMLDivElement; hover: HTMLDivElement; kicker: HTMLParagraphElement; title: HTMLDivElement;
    note: HTMLSpanElement; legend: HTMLDivElement; caption: HTMLCanvasElement;
    status: HTMLParagraphElement; empty: HTMLDivElement; play: HTMLButtonElement; clock: HTMLTimeElement; end: HTMLSpanElement;
    exportButton: HTMLButtonElement; speed: HTMLButtonElement; pins: HTMLDivElement; seek: HTMLInputElement;
    follow: HTMLDivElement; followName: HTMLElement; visionHud: HTMLDivElement;
  };

  constructor(host: HTMLElement, private options: ViewerOptions) {
    this.theme = options.theme ?? briefingTheme;
    this.labels = options.labels ?? playerLabels;
    this.root = html("div", "rv");
    const scene = html("div", "rv-scene");
    scene.tabIndex = 0;
    scene.setAttribute("aria-label", "对局回放画面");
    const stageHost = html("div", "rv-stage");
    const labels = html("div", "rv-labels");
    labels.setAttribute("aria-hidden", "true");
    const hover = html("div", "rv-unit-label");
    hover.hidden = true;
    labels.append(this.badges.canvas, hover);
    const titleBox = html("div", "rv-title");
    const kicker = html("p");
    // 不用 h2：嵌进应用时，皮肤会给每个 h2 加竖线和分区编号
    const title = html("div", "rv-map");
    title.setAttribute("role", "heading");
    title.setAttribute("aria-level", "3");
    const note = html("span");
    const visionHud = html("div", "rv-vision-hud");
    visionHud.hidden = true;
    titleBox.append(kicker, title, note, visionHud);
    const legend = html("div", "rv-legend");
    const follow = html("div", "rv-follow");
    follow.hidden = true;
    const followName = html("strong");
    followName.setAttribute("role", "status");
    const stop = html("button", "", "×");
    stop.type = "button";
    stop.title = "停止跟随";
    stop.setAttribute("aria-label", stop.title);
    stop.onclick = () => { this.stopFollowing(); scene.focus({ preventScroll: true }); };
    follow.append(html("span", "", "跟随中"), followName, stop);
    const readouts = html("div", "rv-readouts");
    const teamControls = html("div", "rv-team-controls");
    teamControls.append(this.fullscreenButton(), legend);
    readouts.append(teamControls, follow);
    const caption = html("canvas", "rv-caption");
    caption.setAttribute("role", "img");
    caption.hidden = true;
    const status = html("p", "rv-status");
    status.setAttribute("role", "status");
    const empty = html("div", "rv-empty", options.emptyText ?? "");
    const footer = html("div", "rv-footer");
    footer.append(status, caption, readouts);
    scene.append(stageHost, labels, titleBox, footer, empty, this.quickTools());

    const transport = html("div", "rv-transport");
    const play = html("button", "rv-play");
    play.type = "button";
    play.dataset.state = "paused";
    play.innerHTML = PLAY_ICON_SVG;
    play.setAttribute("aria-label", "播放");
    const time = html("time", "rv-clock", "00:00");
    const end = html("span", "rv-end", "/ 00:00");
    const speed = html("button", "rv-speed", `${this.speed}×`);
    speed.type = "button";
    speed.setAttribute("aria-label", "播放倍速");
    const timeline = html("div", "rv-timeline");
    const pins = html("div", "rv-pins");
    const seek = html("input", "rv-seek");
    Object.assign(seek, { type: "range", min: "0", max: "0", step: "0.05", value: "0" });
    seek.setAttribute("aria-label", "比赛时间");
    timeline.append(pins, seek);
    const exportButton = html("button", "rv-export-open", "导出视频");
    exportButton.type = "button";
    exportButton.onclick = () => { if (!this.trailContainer) this.openExport(); };
    this.trailBack.type = "button";
    this.trailBack.onclick = () => {
      const opener = this.trailOpener;
      this.closeTrailMap();
      (opener?.isConnected ? opener : scene).focus({ preventScroll: true });
    };
    transport.append(this.trailBack, play, time, end, speed, timeline, this.volumeControl(), exportButton);
    this.root.append(scene, transport);
    host.append(this.root);

    this.el = { scene, labels, hover, kicker, title, note, legend, caption, status, empty, play, exportButton, clock: time, end, speed, pins, seek, follow, followName, visionHud };

    const timelineResize = new ResizeObserver(() => this.buildPins());
    timelineResize.observe(pins);
    this.disposers.push(() => timelineResize.disconnect());
    this.stage = new ReplayStage(stageHost, this.theme);
    const ratio = this.stage.pixelRatio;
    this.units = new UnitLayer(this.stage.scene, this.theme, ratio);
    this.trails = new TrailLayer(this.stage.scene, 60000);
    this.projectiles = new ProjectileLayer(this.stage.scene, this.units.light, this.theme);
    this.effects = new EffectLayer(this.stage.scene, this.theme, ratio);
    this.zones = new ObjectiveLayer(this.stage.scene, this.theme);
    this.supplies = new SupplyLayer(this.stage.scene);
    this.vision = new VisionOverlay(this.stage.scene, this.theme);
    this.mountOptions();

    this.stage.onFrame = now => this.frame(now);
    this.stage.afterFrame = () => this.updateTransport();
    this.stage.attachControls({
      panOnDrag: pt => pt === "touch" && this.touchPan,
      onZoom: (factor, x, y) => this.zoomOnUnit(factor, x, y),
      onPanStart: () => this.stopFollowing(),
      onHover: (x, y) => {
        this.pointer = { x, y };
        this.stage.invalidate();
      },
      onLeave: () => {
        this.pointer = null;
        if (this.units.hovered !== null) { this.units.hovered = null; this.stage.invalidate(); }
      },
      onClick: (x, y, pointerType) => {
        if (!this.match) return;
        const id = this.pickEntity(x, y, pointerType === "touch" ? 24 : 10);
        if (id !== null && id !== this.units.selected) {
          void this.auditionSound("select");
        }
        this.select(id);
      },
    });
    stageHost.addEventListener("pointerdown", () => scene.focus({ preventScroll: true }));
    const visibilityChanged = () => { this.audio.stop(); this.skipAudioTick = true; };
    document.addEventListener("visibilitychange", visibilityChanged);
    this.disposers.push(() => document.removeEventListener("visibilitychange", visibilityChanged));

    play.onclick = () => this.togglePlay();
    speed.onclick = () => {
      this.speed = SPEEDS[(SPEEDS.indexOf(this.speed) + 1) % SPEEDS.length];
      this.updateTransport();
    };
    seek.oninput = () => this.seek(Number(seek.value));
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape" && document.fullscreenElement === this.root && !e.defaultPrevented
        && !this.closeExport && !this.root.querySelector(":popover-open")) {
        e.preventDefault();
        void document.exitFullscreen().catch(() => this.setStatus("当前窗口无法退出全屏。"));
        return;
      }
      if (this.closeExport || this.trailContainer || !this.match || e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement;
      if (target.closest("input:not(.rv-seek),select,textarea,[contenteditable]")) return;
      if (options.globalKeys ? target.closest("button") : !this.root.contains(target)) return;
      if (target.closest("button") && e.code === "Space") return;
      if (e.code === "Space") { e.preventDefault(); this.togglePlay(); }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); this.seek(this.t + (e.key === "ArrowRight" ? 5 : -5)); }
    };
    const keyTarget: HTMLElement | Window = options.globalKeys ? window : this.root;
    keyTarget.addEventListener("keydown", keys as EventListener);
    this.disposers.push(() => keyTarget.removeEventListener("keydown", keys as EventListener));

    const toggleUi = (e: KeyboardEvent) => {
      if (e.key !== "F1" || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || !this.match || !this.root.getClientRects().length) return;
      e.preventDefault();
      if (this.closeExport || this.trailContainer || e.repeat) return;
      const hidden = this.root.classList.toggle("rv-ui-hidden");
      if (hidden) {
        this.root.querySelector("details[open]")?.removeAttribute("open");
        scene.focus({ preventScroll: true });
      }
      this.stage.invalidate();
    };
    window.addEventListener("keydown", toggleUi);
    this.disposers.push(() => window.removeEventListener("keydown", toggleUi));

    this.applyTheme();
    this.showEmpty();
  }

  // ---------------------------------------------------------------- 载入

  get scene(): ReplayScene | null { return this.match?.scene ?? null; }
  /** 为独立地图视图与视野分析提供地形采样（含 3m 林地与建筑掩体），不暴露渲染器可变对象。 */
  surfaceSnapshot() {
    if (!this.terrain) return null;
    const terrain = this.terrain;
    const { bounds, height } = terrain;
    const base = this.options.maps.replace(/\/?$/, "/");
    return {
      bounds: { ...bounds },
      height,
      rawHeight: terrain.rawHeight,
      occluderHeight: (x: number, z: number) => this.vision.occluderHeight(x, z),
      forestAt: (x: number, z: number) => terrain.cover?.forest(x, z) ?? 0,
      inBuilding: (x: number, y: number, z: number) => terrain.buildingAt(x, y, z) >= 0,
      minimap: this.map ? base + this.map.entry.slug + "/minimap.jpg" : null,
    };
  }
  get time() { return this.t; }
  get observer() { return this.observerId; }
  get isPlaying() { return this.playing; }

  /** 载入一场对局。observer 为观察者的玩家编号，缺省或不在名单里时取第一名玩家。 */
  async load(file: SceneFile, observer: number | null = null) {
    this.closeTrailMap(false);
    this.closeExport?.();
    const token = ++this.loadToken;
    this.setPlaying(false);
    this.setStatus("正在载入对局…");
    let scene: ReplayScene;
    try {
      scene = prepareScene(file);
    } catch (error) {
      this.setStatus("");
      throw error;
    }
    let map: ReplayMap | null = null, failure = "";
    try {
      [map] = await Promise.all([this.loadMap(scene), this.feed.ready()]);
    } catch (error) {
      failure = (error as Error).message;
    }
    if (token !== this.loadToken) {
      if (map && map !== this.map) map.terrain.dispose();
      return;
    }
    this.closeTrailMap(false);
    this.closeExport?.();
    this.useTerrain(map, scene);
    if (map && !scene.zones.length) scene.zones = matchZones(map.info, scene.control, scene.zoneCount);
    this.match = new MatchPlayback(scene, { units: this.units, trails: this.trails, projectiles: this.projectiles, effects: this.effects, zones: this.zones, terrain: this.terrain! });
    const terrain = this.terrain!;
    const rawPosition = (u: ReplayScene["units"][number], t: number, out: { x: number; y: number; z: number }) => {
      if (!sampleTrack(u.track, t, out)) return false;
      if (!u.air) out.y = terrain.rawHeight(out.x, out.z);
      return true;
    };
    this.audio.setScene(() => soundEvents(scene, rawPosition, (x, z) => terrain.rawHeight(x, z)), scene.units);
    this.observerId = scene.players.some(p => p.id === observer) ? observer : scene.players[0]?.id ?? null;
    this.units.selected = null;
    this.units.hovered = null;
    this.zones.build(scene.zones.map(z => ({ id: z.uid, name: z.name, outline: z.outline })), this.terrain!.height);
    this.supplies.build(scene.supplies, scene.supplyExplosions, this.terrain!.height);
    this.buildZoneLabels();
    this.t = 0;
    this.el.seek.max = String(scene.duration);
    this.el.end.textContent = `/ ${clock(scene.duration)}`;
    this.el.kicker.textContent = `对局 #${scene.match}`;
    this.el.title.textContent = scene.mapName || scene.map || "未知地图";
    this.el.note.textContent = `${scene.players.length} 名玩家 · ${scene.units.length} 个单位 · ${clock(scene.duration)}`;
    this.syncRadarTelemetryUi();
    this.el.empty.hidden = true;
    this.root.classList.add("rv-loaded");
    this.setStatus(map ? "" : failure ? `地图资源载入失败（${failure}），改用平地显示。` : `没有 ${scene.map ?? "这张地图"} 的地图资源，改用平地显示。`);
    this.applyTheme();
    this.setView("wide");
    this.onChange?.();
  }

  /** 卸下对局，回到空白提示。 */
  clear(message = this.options.emptyText ?? "") {
    this.closeTrailMap(false);
    this.closeExport?.();
    this.loadToken++;
    this.stopFollowing();
    this.setPlaying(false);
    this.match = null;
    this.audio.setScene(null);
    this.units.selected = this.units.hovered = null;
    this.zones.clear();
    this.supplies.clear();
    this.buildZoneLabels();
    this.options.emptyText = message;
    this.showEmpty();
    this.stage.invalidate();
    this.onChange?.();
  }

  private showEmpty() {
    this.el.empty.textContent = this.options.emptyText ?? "";
    this.el.empty.hidden = !this.el.empty.textContent;
    this.root.classList.remove("rv-loaded", "rv-ui-hidden");
    this.root.querySelector("details[open]")?.removeAttribute("open");
    this.el.kicker.textContent = "";
    this.el.title.textContent = "";
    this.el.note.textContent = "";
    this.el.end.textContent = "/ 00:00";
    this.el.seek.max = "0";
    this.clearDeathBars?.();
    this.clearDeathBars = undefined;
    this.el.pins.replaceChildren();
    this.el.caption.hidden = true;
    this.el.legend.replaceChildren();
  }

  setStatus(text: string) { this.el.status.textContent = text; }

  private async loadMap(scene: ReplayScene) {
    this.mapIndex ??= loadMapIndex(this.options.maps).catch(error => { this.mapIndex = null; throw error; });
    const entry = findMap(await this.mapIndex, scene.map);
    if (!entry) return null;
    if (this.map?.entry.slug === entry.slug) return this.map;
    return loadReplayMap(this.options.maps, entry, this.units.light, this.theme);
  }

  /** 换上新地形；没有地图资源时按轨迹范围铺一块平地。 */
  private useTerrain(map: ReplayMap | null, scene: ReplayScene) {
    if (map && map === this.map) return;
    this.terrain?.root.removeFromParent();
    this.terrain?.dispose();
    this.map = map;
    this.terrain = map?.terrain ?? flatTerrain(this.units.light, this.theme, scene);
    this.terrain.setTheme(this.theme);
    if (Math.abs(this.reliefMultiplier - 1.0) > 0.01) this.terrain.setReliefMultiplier?.(this.reliefMultiplier);
    this.terrain.setShadowStrength?.(this.shadowStrength);
    this.terrain.setOverlays?.({ grid: this.showGrid, contours: this.showContours });
    this.stage.scene.add(this.terrain.root);
    this.vision.setTerrain(this.terrain);
  }

  // ---------------------------------------------------------------- 观察者、图层、主题

  setObserver(id: number) {
    if (!this.match?.scene.players.some(p => p.id === id)) return;
    this.observerId = id;
    this.applyTheme();
    this.onChange?.();
  }

  setLayer(key: keyof ViewerLayers, on: boolean) {
    this.layers[key] = on;
    const input = this.layerInputs.get(key);
    if (input) input.checked = on;
    const chip = this.layerChips.get(key);
    if (chip) chip.setAttribute("aria-pressed", String(on));
    if (key === "unitLabels") {
      this.unitLabelsButton.setAttribute("aria-pressed", String(on));
      this.syncSubControls(this.unitLabelsSub, on);
      if (!on) this.badges.hide();
    }
    if (key === "captions") {
      this.syncSubControls(this.captionsSub, on);
    }
    if (key === "supplies" && !on) {
      this.badges.hide();
      if (this.match?.scene.supplies.some(s => s.id === this.selected)) this.select(null);
    }
    if (key === "focus") {
      if (on && this.selected !== null) this.startFollowing(this.selected);
      if (!on) this.stopFollowing();
    }
    this.stage.invalidate();
  }

  private setReliefMultiplier(mult: number) {
    this.reliefMultiplier = mult;
    if (this.terrain) {
      this.terrain.setReliefMultiplier?.(mult);
      this.vision.syncTerrainHeights(this.terrain);
      this.stage.invalidate();
    }
  }

  private applyCameraPreset(preset: "objectives" | "wide" | "cinematic") {
    if (!this.terrain) return;
    if (preset === "objectives") {
      this.stage.tilt = 0.80;
      this.frameObjectives();
      return;
    }
    if (preset === "wide") {
      this.stage.tilt = 0.86;
      const b = this.terrain.bounds;
      const cy = this.terrain.height((b.xmin + b.xmax) / 2, (b.zmin + b.zmax) / 2);
      this.stage.fit(b, cy, 1.06);
      return;
    }
    // 低空电影斜视：切入透视投影、低俯仰角，充分展示立体地形起伏、建筑软阴影与光影纵深
    this.setProjectionMode("perspective");
    this.stage.tilt = 0.36;
    this.stage.span = Math.min(this.stage.span, 2400);
    this.stage.invalidate();
  }

  private syncSubControls(container: HTMLElement | null, enabled: boolean) {
    if (!container) return;
    container.classList.toggle("is-disabled", !enabled);
    for (const input of container.querySelectorAll<HTMLInputElement>("input")) {
      input.disabled = !enabled;
    }
  }

  private mountOptions() {
    const panel = html("div", "rv-options");
    const group = (title: string, badge?: string) => {
      const card = html("section", "rv-opt-group");
      const head = html("div", "rv-opt-head");
      head.append(html("span", "rv-opt-title", title));
      if (badge) head.append(html("span", "rv-opt-badge", badge));
      card.append(head);
      return card;
    };
    const layerSwitch = (key: keyof ViewerLayers, label: string) => {
      const { row, input } = switchOption(label, this.layers[key], checked => this.setLayer(key, checked));
      this.layerInputs.set(key, input);
      return row;
    };
    const layerChip = (key: keyof ViewerLayers, label: string) => {
      const btn = html("button", "rv-chip-toggle");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(this.layers[key]));
      btn.append(html("i", "rv-chip-dot"), html("span", "", label));
      btn.onclick = () => this.setLayer(key, !this.layers[key]);
      this.layerChips.set(key, btn);
      return btn;
    };
    const localChip = (label: string, initial: boolean, onToggle: (on: boolean) => void) => {
      let state = initial;
      const btn = html("button", "rv-chip-toggle");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(state));
      btn.append(html("i", "rv-chip-dot"), html("span", "", label));
      btn.onclick = () => {
        state = !state;
        btn.setAttribute("aria-pressed", String(state));
        onToggle(state);
      };
      return btn;
    };

    // 1. 画面与镜头：投影分段切换 + 快捷机位 + 立体地形起伏 + 光影阴影 + 景深 + 跟随
    const cameraGroup = group("画面与镜头");
    const projRow = html("div", "rv-option-row");
    projRow.append(html("span", "rv-opt-label", "投影方式"));
    const seg = html("div", "rv-segmented");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "投影方式");
    this.projectionSegments = [];
    for (const [value, text] of [["orthographic", "正交"], ["perspective", "透视"]] as const) {
      const btn = html("button", "", text);
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(this.stage.currentProjection === value));
      btn.onclick = () => this.setProjectionMode(value);
      seg.append(btn);
      this.projectionSegments.push({ value, button: btn });
    }
    projRow.append(seg);

    const camRow = html("div", "rv-option-row");
    camRow.append(html("span", "rv-opt-label", "快捷机位"));
    const camPresets = html("div", "rv-preset-bar");
    for (const [preset, text, tip] of [
      ["objectives", "目标区", "框选全部争夺目标区"],
      ["wide", "全景", "缩放至整张地图全景"],
      ["cinematic", "低空斜视", "切换透视低俯角立体沙盘机位"],
    ] as const) {
      const btn = html("button", "rv-preset-btn", text);
      btn.type = "button";
      btn.title = tip;
      btn.onclick = () => this.applyCameraPreset(preset);
      camPresets.append(btn);
    }
    camRow.append(camPresets);

    const reliefSlider = rangeOption({
      label: "地形起伏",
      min: 1.0,
      max: 2.5,
      step: 0.1,
      initial: this.reliefMultiplier,
      format: v => (v <= 1.01 ? "真实 1×" : `${v.toFixed(1)}×`),
      onInput: v => this.setReliefMultiplier(v),
    });

    const shadowRow = switchOption("山体与建筑光影", this.shadowStrength > 0.5, on => {
      this.shadowStrength = on ? 1 : 0;
      this.terrain?.setShadowStrength?.(this.shadowStrength);
      this.stage.invalidate();
    }).row;

    cameraGroup.append(
      projRow,
      camRow,
      reliefSlider,
      shadowRow,
      percentOption("景深虚化", 0, value => this.stage.setDepthOfField(value), "关"),
      layerSwitch("focus", "聚焦并跟随选中单位"),
    );

    // 2. 真实兵牌：主开关 + 不透明度 + 兵牌尺寸缩放
    const badgeGroup = group("真实兵牌");
    const badgeSub = html("div", "rv-opt-sub");
    badgeSub.append(
      percentOption("兵牌不透明度", 100, value => this.badges.setOpacity(value)),
      rangeOption({
        label: "兵牌大小",
        min: 70,
        max: 135,
        step: 5,
        initial: 100,
        format: v => `${Math.round(v)}%`,
        onInput: v => this.badges.setScale(v / 100),
      }),
    );
    this.unitLabelsSub = badgeSub;
    this.syncSubControls(badgeSub, this.layers.unitLabels);
    badgeGroup.append(layerSwitch("unitLabels", "显示游戏单位兵牌"), badgeSub);

    // 3. 战场图层与战术视野：2×3 紧凑开关胶囊 + 阵营视野与双色雷达子面板 + 清晰图例
    const layersGroup = group("战场图层与视野");
    const layersGrid = html("div", "rv-opt-grid");
    for (const [key, label] of [["trails", "近期轨迹"], ["shots", "射弹与开火"], ["pads", "脚下光斑"], ["supplies", "显示补给"]] as const) {
      layersGrid.append(layerChip(key, label));
    }
    layersGrid.append(
      localChip("战术网格", this.showGrid, on => {
        this.showGrid = on;
        this.terrain?.setOverlays?.({ grid: on });
        this.stage.invalidate();
      }),
      localChip("等高线", this.showContours, on => {
        this.showContours = on;
        this.terrain?.setOverlays?.({ contours: on });
        this.stage.invalidate();
      }),
    );

    const visRow = html("div", "rv-opt-stack");
    const visHead = html("div", "rv-option-row");
    visHead.append(html("span", "rv-opt-label", "阵营视野与雷达"), html("span", "rv-opt-hint", "3D 真实通视"));
    const visSeg = html("div", "rv-segmented rv-seg-4");
    visSeg.setAttribute("role", "group");
    visSeg.setAttribute("aria-label", "阵营视野叠加模式");
    this.visionSegments = [];
    for (const [value, text] of [["off", "关"], ["alpha", "Alpha"], ["bravo", "Bravo"], ["both", "双方"]] as const) {
      const btn = html("button", "", text);
      btn.type = "button";
      btn.dataset.mode = value;
      btn.setAttribute("aria-pressed", String(this.vision?.currentMode === value || (!this.vision && value === "off")));
      btn.onclick = () => this.setVisionOverlay(value);
      visSeg.append(btn);
      this.visionSegments.push({ value, button: btn });
    }

    const visSub = html("div", "rv-opt-sub");
    const radarSwitch = switchOption("防空雷达包络", this.vision.radarVisible, on => {
      this.vision.setShowRadar(on);
      this.stage.invalidate();
    }).row;
    const legacyRadarRow = switchOption("旧存档假定雷达开启", this.vision.assumeRadarOnLegacy, on => {
      this.vision.setAssumeRadarWhenMissing(on);
      this.stage.invalidate();
      this.onChange?.();
    }).row;
    this.legacyRadarRow = legacyRadarRow;
    const radarTelemetryHint = html("div", "rv-opt-hint", "导入 .replay.zip 自动同步实时雷达开关");
    this.radarTelemetryHint = radarTelemetryHint;
    const spotSwitch = switchOption("点亮连线与锁定环", this.vision.spotIndicatorsVisible, on => {
      this.vision.setShowSpotIndicators(on);
      this.stage.invalidate();
    }).row;
    const legend = html("div", "rv-vis-legend");
    for (const [cls, text] of [
      ["sw-a-opt", "Alpha 光学"],
      ["sw-b-opt", "Bravo 光学"],
      ["sw-a-rad", "Alpha 雷达"],
      ["sw-b-rad", "Bravo 雷达"],
      ["sw-sel", "选中双线"],
    ] as const) {
      const item = html("span", "rv-vis-swatch");
      item.append(html("i", cls), text);
      legend.append(item);
    }
    visSub.append(radarSwitch, legacyRadarRow, radarTelemetryHint, spotSwitch, legend);
    this.visionSub = visSub;
    this.syncSubControls(visSub, this.vision.currentMode !== "off");
    this.syncRadarTelemetryUi();

    visRow.append(visHead, visSeg, visSub);
    layersGroup.append(layersGrid, visRow);

    // 4. 击毁报幕：主开关 + 缩进尺寸/不透明度子项
    const captionGroup = group("击毁报幕");
    const capSub = html("div", "rv-opt-sub");
    capSub.append(this.captionControl("sizePercent", "报幕大小"), this.captionControl("opacityPercent", "报幕不透明度"));
    this.captionsSub = capSub;
    this.syncSubControls(capSub, this.layers.captions);
    captionGroup.append(layerSwitch("captions", "显示击毁报幕"), capSub);

    panel.append(cameraGroup, badgeGroup, layersGroup, captionGroup);

    if (this.options.optionsHost) {
      this.options.optionsHost.append(panel);
      this.disposers.push(() => panel.remove());
      return;
    }
    const menu = html("details", "rv-menu");
    const toggle = html("summary");
    toggle.setAttribute("aria-label", "选项");
    toggle.title = "选项";
    const openTrail = html("button", "rv-trail-action", "预览轨迹图");
    openTrail.type = "button";
    openTrail.onclick = () => {
      menu.open = false;
      void this.openTrailMap(toggle);
    };
    panel.prepend(html("strong", "", "选项"));
    panel.append(openTrail);
    menu.append(toggle, panel);
    this.el.scene.append(menu);
    const outside = (e: PointerEvent) => { if (menu.open && !menu.contains(e.target as Node)) menu.open = false; };
    document.addEventListener("pointerdown", outside);
    this.disposers.push(() => document.removeEventListener("pointerdown", outside));
    menu.onkeydown = e => {
      if (e.key === "Escape" && menu.open) { e.preventDefault(); menu.open = false; toggle.focus(); }
    };
  }

  private captionControl(setting: "sizePercent" | "opacityPercent", title: string) {
    const key = "bax.replay.caption." + setting;
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null && /^\d{1,3}$/.test(saved) && Number(saved) <= 100) this.feed[setting] = Number(saved);
    } catch { /* Storage may be unavailable. */ }
    const row = percentOption(title, this.feed[setting], fraction => {
      this.feed[setting] = Math.round(fraction * 100);
      this.stage.invalidate();
    });
    row.addEventListener("change", () => {
      try { localStorage.setItem(key, String(this.feed[setting])); } catch { /* 仅在本次生效。 */ }
    });
    return row;
  }

  trailColors() {
    return { teams: this.options.palette?.teams ?? this.theme.objective,
      styles: this.options.palette?.teamColorsOnly ? undefined : this.styles };
  }

  async openTrailMap(opener = document.activeElement instanceof HTMLElement ? document.activeElement : null) {
    if (!this.match || this.trailContainer) return;
    const holder = html("div", "rv-trail-container");
    const save = this.el.exportButton;
    this.trailContainer = holder;
    this.trailOpener = opener;
    this.el.scene.append(holder);
    this.resumeAfterTrails = this.playing;
    this.setPlaying(false);
    this.root.classList.remove("rv-ui-hidden");
    this.root.classList.add("rv-trail-mode");
    this.trailBack.focus({ preventScroll: true });
    save.textContent = "导出轨迹图 PNG";
    save.disabled = true;
    try {
      const { mountTrailMap } = await import("./trail-map");
      if (this.trailContainer !== holder) return;
      this.trailMap = mountTrailMap(this, this.theme, holder, save, this.options.trailFilePrefix ?? "BAX");
    } catch {
      if (this.trailContainer !== holder) return;
      this.closeTrailMap();
      this.setStatus("轨迹图载入失败，请重新打开预览。");
    }
  }

  private closeTrailMap(resume = true) {
    if (!this.trailContainer) return;
    this.trailMap?.dispose();
    this.trailMap = null;
    this.trailContainer.remove();
    this.trailContainer = null;
    this.trailOpener = null;
    this.root.classList.remove("rv-trail-mode");
    this.el.exportButton.textContent = "导出视频";
    this.el.exportButton.disabled = false;
    this.setPlaying(resume && this.resumeAfterTrails);
  }

  setTheme(theme: ReplayTheme, palette = this.options.palette) {
    this.options.theme = theme;
    this.options.palette = palette;
    this.applyTheme();
  }

  setPalette(palette: ViewerPalette) {
    const previous = this.options.palette;
    this.options.palette = palette;
    if (!this.match) return;
    if (previous?.teams.alpha === palette.teams.alpha && previous.teams.bravo === palette.teams.bravo && previous.teamColorsOnly === palette.teamColorsOnly) {
      const styles = palette.stylesFor(this.match.scene.players);
      if (styles.size === this.styles.size && [...styles].every(([id, style]) => {
        const old = this.styles.get(id);
        return old?.color === style.color && old.role === style.role && old.label === style.label;
      })) return;
    }
    this.applyTheme();
  }

  playerName(id: number) {
    return this.match?.scene.players.find(p => p.id === id)?.name || `玩家 #${id}`;
  }

  styleOf(id: number) { return this.styles.get(id); }

  private applyTheme() {
    const base = this.options.theme ?? briefingTheme;
    const palette = this.options.palette;
    const theme = this.theme = palette ? { ...base, objective: { ...base.objective, ...palette.teams } } : base;
    const players = this.match?.scene.players ?? [];
    this.styles = palette?.stylesFor(players) ?? assignPlayerStyles(theme, players, this.observerId, this.labels);
    this.match?.setStyles(this.styles, theme, this.observerId, !!palette);
    this.stage.setTheme(theme);
    this.units.setTheme(theme);
    this.projectiles.setTheme(theme);
    this.effects.setTheme(theme);
    this.zones.setTheme(theme);
    this.vision.setTheme(theme);
    this.terrain?.setTheme(theme);
    this.root.style.setProperty("--rv-bg", theme.background);
    this.updateFollowReadout();
    this.trailMap?.refreshColors(theme);
    this.buildLegend();
    this.buildPins();
    this.stage.invalidate();
  }

  private buildLegend() {
    const legend = this.el.legend;
    legend.replaceChildren();
    if (!this.match) return;
    const theme = this.theme;
    const groups = new Map<string, HTMLSpanElement>();
    for (const [id, s] of this.styles) {
      let group = groups.get(s.label);
      if (!group) { group = html("span"); groups.set(s.label, group); }
      const dot = html("i");
      dot.style.background = s.color;
      dot.title = this.playerName(id);
      group.append(dot);
    }
    for (const [label, group] of groups) {
      group.append(label);
      legend.append(group);
    }
    const shot = html("span", "rv-shot");
    for (const kind of projectileModelKinds) {
      const dot = html("i");
      dot.style.background = dot.style.color = theme.projectile[kind];
      dot.title = unitModel(kind).spec.label;
      shot.append(dot);
    }
    shot.append("导弹 / 航弹 / 间瞄 / 火箭 / 炮弹");
    legend.append(shot);
    const zone = html("span", "rv-zone");
    for (const owner of ["neutral", "alpha", "bravo"] as const) {
      const box = html("i");
      box.style.borderColor = theme.objective[owner];
      zone.append(box);
    }
    zone.append(this.options.palette ? "目标区 中立 / Alpha / Bravo" : "目标区 中立 / 我方 / 对方");
    legend.append(zone);
  }

  private buildPins() {
    const pins = this.el.pins;
    this.clearDeathBars?.();
    this.clearDeathBars = undefined;
    pins.replaceChildren();
    if (!this.match) return;
    const scene = this.match.scene;
    const pin = (at: number, color: string, title: string, className: string) => {
      const node = html("i", className);
      node.style.left = `${at / Math.max(1, scene.duration) * 100}%`;
      node.style.background = color;
      node.title = title;
      pins.append(node);
    };
    this.clearDeathBars = addDeathBars(pins, scene, this.styles, at => this.seek(at));
    for (const c of scene.control) pin(c.t, this.theme.objective[this.match.zoneOwner(c.zone, c.t)], `${clock(c.t)} 目标区易手`, "rv-capture");
  }

  // ---------------------------------------------------------------- 播放

  private quickTools() {
    const tools = html("div", "rv-quick-tools");
    tools.setAttribute("role", "group");
    tools.setAttribute("aria-label", "回放画面快捷操作");
    const sep = (extra = "") => {
      const s = html("span", extra ? `rv-qt-sep ${extra}` : "rv-qt-sep");
      s.setAttribute("aria-hidden", "true");
      return s;
    };
    const labels = this.unitLabelsButton;
    labels.type = "button";
    labels.title = "开关游戏单位兵牌";
    labels.setAttribute("aria-pressed", String(this.layers.unitLabels));
    labels.onclick = () => this.setLayer("unitLabels", !this.layers.unitLabels);
    const proj = this.projectionButton;
    proj.type = "button";
    proj.title = "切换正交 / 透视投影";
    proj.setAttribute("aria-pressed", String(this.stage?.currentProjection === "perspective"));
    proj.onclick = () => this.setProjectionMode(this.stage.currentProjection === "perspective" ? "orthographic" : "perspective");
    const vis = this.visionButton;
    vis.type = "button";
    vis.title = "循环切换 3D 阵营视野覆盖层（关 / Alpha / Bravo / 双方）";
    vis.setAttribute("aria-pressed", "false");
    const visOrder: VisionMode[] = ["off", "alpha", "bravo", "both"];
    vis.onclick = () => {
      const idx = visOrder.indexOf(this.vision.currentMode);
      this.setVisionOverlay(visOrder[(idx + 1) % visOrder.length]);
    };
    const drag = html("button", "rv-qt-touch", "平移");
    drag.type = "button";
    const updateDrag = () => {
      drag.textContent = this.touchPan ? "平移" : "旋转";
      drag.setAttribute("aria-label", `触屏拖动模式：${drag.textContent}`);
    };
    updateDrag();
    drag.onclick = () => { this.touchPan = !this.touchPan; updateDrag(); };
    const button = (text: string, label: string, action: () => void) => {
      const node = html("button", "", text);
      node.type = "button";
      node.setAttribute("aria-label", label);
      node.onclick = action;
      return node;
    };
    const zoom = (factor: number) => {
      this.stopFollowing();
      this.stage.zoomAt(factor);
    };
    tools.append(
      labels, proj, vis, sep(),
      drag, sep("rv-qt-touch-sep"),
      button("+", "放大", () => zoom(0.75)),
      button("−", "缩小", () => zoom(1 / 0.75)),
      button("全图", "查看全图", () => this.frameObjectives()),
    );
    return tools;
  }

  setVisionOverlay(mode: VisionMode) {
    this.vision.setMode(mode);
    for (const seg of this.visionSegments) {
      seg.button.setAttribute("aria-pressed", String(seg.value === mode));
    }
    this.syncSubControls(this.visionSub, mode !== "off");
    this.visionButton.setAttribute("aria-pressed", String(mode !== "off"));
    this.visionButton.textContent = mode === "alpha" ? "视野:A" : mode === "bravo" ? "视野:B" : mode === "both" ? "视野:双" : "视野";
    this.stage.invalidate();
    this.onChange?.();
  }

  setTrackedCamera(playerId: number | null) {
    this.vision.setTrackedCamera(playerId);
    this.stage.invalidate();
  }

  private setProjectionMode(projection: Projection) {
    this.stage.setProjection(projection);
    for (const seg of this.projectionSegments) {
      seg.button.setAttribute("aria-pressed", String(seg.value === projection));
    }
    const isPersp = projection === "perspective";
    this.projectionButton.setAttribute("aria-pressed", String(isPersp));
    this.projectionButton.textContent = isPersp ? "透视" : "正交";
  }

  private fullscreenButton() {
    const button = html("button", "rv-fullscreen");
    button.type = "button";
    button.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path/></svg>';
    const corners = button.querySelector("path")!;
    const pseudo = "rv-pseudo-fullscreen";
    const update = () => {
      const active = document.fullscreenElement === this.root || this.root.classList.contains(pseudo);
      corners.setAttribute("d", active
        ? "M3 8h5V3m8 0v5h5m0 8h-5v5m-8 0v-5H3"
        : "M8 3H3v5m18 0V3h-5m0 18h5v-5M3 16v5h5");
      button.title = active ? "退出全屏" : "进入全屏";
      button.setAttribute("aria-label", button.title);
    };
    const togglePseudo = () => {
      this.root.classList.toggle(pseudo);
      update();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && this.root.classList.contains(pseudo)
        && !this.closeExport && !this.root.querySelector(":popover-open")) {
        e.preventDefault();
        togglePseudo();
      }
    };
    update();
    document.addEventListener("fullscreenchange", update);
    document.addEventListener("keydown", escape);
    this.disposers.push(() => {
      document.removeEventListener("fullscreenchange", update);
      document.removeEventListener("keydown", escape);
    });
    button.onclick = async () => {
      if (document.fullscreenElement === this.root) {
        await document.exitFullscreen().catch(() => this.setStatus("当前窗口无法退出全屏。"));
        return;
      }
      if (this.root.classList.contains(pseudo) || !document.fullscreenEnabled) {
        togglePseudo();
        return;
      }
      try {
        await this.root.requestFullscreen();
      } catch {
        this.root.classList.add(pseudo);
        update();
      }
    };
    return button;
  }

  private volumeControl() {
    const label = html("label", "rv-volume", "音量");
    const slider = html("input");
    Object.assign(slider, { type: "range", min: "0", max: "100", step: "1", value: "100" });
    slider.setAttribute("aria-label", "回放音量");
    const key = "bax.replay.volumePercent";
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null && /^\d{1,3}$/.test(saved) && Number(saved) <= 100) slider.value = saved;
    } catch { /* 存储不可用时，音量仍可在本次回放中调整。 */ }
    const apply = () => {
      this.audio.setVolume(slider.valueAsNumber / 100);
      slider.setAttribute("aria-valuetext", slider.value + "%");
      label.title = `回放音量 ${slider.value}%`;
    };
    apply();
    slider.oninput = () => {
      apply();
      if (this.playing && slider.valueAsNumber > 0) void this.prepareAudio();
    };
    slider.onchange = () => {
      try { localStorage.setItem(key, slider.value); } catch { /* 仅在本次生效。 */ }
    };
    label.append(slider);
    return label;
  }

  async prepareAudio() {
    try { await this.audio.unlock(); return true; }
    catch { return false; }
  }

  async auditionSound(cue: Cue, distance = 0) {
    try { await this.audio.audition(cue, distance); }
    catch { /* 下次播放或试听可重新载入音效。 */ }
  }

  setPlaying(on: boolean) {
    this.playing = on && this.match !== null;
    if (!this.playing) this.audio.stop();
    else void this.prepareAudio();
    this.lastTick = 0;
    this.stage.setAnimating(this.playing);
    this.stage.invalidate();
  }

  togglePlay() {
    if (!this.match) return;
    if (!this.playing && this.t >= this.match.scene.duration) this.t = 0;
    this.setPlaying(!this.playing);
  }

  seek(seconds: number) {
    if (!this.match) return;
    this.audio.stop();
    this.t = Math.min(Math.max(seconds, 0), this.match.scene.duration);
    this.stage.invalidate();
  }

  bridge(): ReplayControlBridge {
    return {
      jumpTo: (target: ReplayJumpTarget) => {
        this.seek(target.t);
        if (target.pause !== undefined) this.setPlaying(!target.pause);
        if (target.x !== undefined && target.z !== undefined) {
          this.stopFollowing();
          const y = this.terrain?.height(target.x, target.z) ?? 0;
          this.stage.focus.set(target.x, y, target.z);
          this.stage.span = Math.max(this.stage.minSpan, Math.min(this.stage.maxSpan, target.span ?? Math.min(this.stage.span, 1100)));
        }
        if (target.unitId !== undefined) this.select(target.unitId);
        this.stage.invalidate();
      },
      setPlayback: (command: ReplayPlaybackCommand) => {
        if (command.seek !== undefined) this.seek(command.seek);
        if (command.speed !== undefined) {
          const clamped = SPEEDS.reduce((best, s) => Math.abs(s - command.speed!) < Math.abs(best - command.speed!) ? s : best, SPEEDS[0]);
          this.setSpeed(clamped);
        }
        if (command.playing !== undefined) this.setPlaying(command.playing);
      },
      selectUnit: (unitId: number | null, follow?: boolean) => {
        if (follow !== undefined) this.setLayer("focus", follow);
        this.select(unitId);
      },
      setDisplay: (command: ReplayDisplayCommand) => {
        if (command.projection) this.setProjectionMode(command.projection);
        if (command.themeId) this.options.onThemeRequest?.(command.themeId);
        if (command.visionOverlay) this.setVisionOverlay(command.visionOverlay);
        if (command.trackCameraPlayerId !== undefined) this.setTrackedCamera(command.trackCameraPlayerId);
        for (const key of ["unitLabels", "trails", "shots", "pads", "supplies", "focus", "captions"] as const) {
          if (command[key] !== undefined) this.setLayer(key, command[key]!);
        }
        if (command.view === "objectives") this.frameObjectives();
        else if (command.view) this.setView(command.view);
      },
      getContext: (): ReplayViewContext => ({
        matchId: this.match?.scene.match ?? null,
        time: this.t,
        duration: this.match?.scene.duration ?? 0,
        selectedUnitId: this.selected,
        focus: [this.stage.focus.x, this.stage.focus.y, this.stage.focus.z],
        span: this.stage.span,
        playing: this.playing,
        speed: this.speed,
        projection: this.stage.currentProjection,
        themeId: this.theme.id,
        visionOverlay: this.vision.currentMode,
        trackCameraPlayerId: this.vision.trackedCameraPlayer,
        layers: {
          unitLabels: this.layers.unitLabels,
          trails: this.layers.trails,
          shots: this.layers.shots,
          pads: this.layers.pads,
          supplies: this.layers.supplies,
          focus: this.layers.focus,
          captions: this.layers.captions,
        },
      }),
    };
  }

  setSpeed(rate: number) {
    this.speed = rate;
    this.updateTransport();
  }

  setView(view: ViewName) {
    this.stopFollowing();
    const terrain = this.terrain;
    if (!terrain) return;
    const b = terrain.bounds;
    this.stage.yaw = -0.36;
    this.stage.tilt = view === "top" ? Math.PI / 2 - 0.001 : view === "wide" ? 1.02 : 0.82;
    if (view !== "local" || !this.match) {
      this.stage.fit(b, terrain.height((b.xmin + b.xmax) / 2, (b.zmin + b.zmax) / 2));
      return;
    }
    // 观察者此刻在场的单位的中心；没有时取地图中心
    let n = 0;
    const sum = new Vector3(), p = new Vector3();
    for (const u of this.match.scene.units) {
      if (u.player !== this.observerId || this.t < u.born || (u.death !== null && this.t >= u.death) || !sampleTrack(u.track, this.t, p)) continue;
      sum.add(p);
      n++;
    }
    if (n) sum.divideScalar(n); else sum.set((b.xmin + b.xmax) / 2, 0, (b.zmin + b.zmax) / 2);
    sum.y = terrain.height(sum.x, sum.z);
    this.stage.focus.copy(sum);
    this.stage.span = 1800;
    this.stage.invalidate();
  }

  frameObjectives() {
    const terrain = this.terrain;
    if (!terrain || !this.match) return;
    this.stopFollowing();
    const points = this.match.scene.zones.flatMap(zone => zone.outline.map(([x, z]) => new Vector3(x, terrain.height(x, z), z)));
    if (points.length) this.stage.fitPoints(points);
    else this.setView("wide");
  }

  private pickEntity(x: number, y: number, slopPx = 10) {
    const label = this.root.classList.contains("rv-ui-hidden") ? null : this.badges.pick(x, y);
    return label ?? this.units.pick(this.stage.camera, x, y, this.stage.width, this.stage.height, slopPx)
      ?? (this.layers.supplies ? this.supplies.pick(this.stage, x, y) : null);
  }

  private zoomOnUnit(factor: number, x: number, y: number) {
    if (!this.layers.focus || !this.match || factor >= 1) {
      this.stopFollowing();
      return false;
    }
    const now = performance.now();
    let follow = this.follow;
    // 同一位置连续滚动时，经过指针的其他单位不能抢走镜头。
    if (!follow || !Number.isFinite(follow.wheelX) || Math.hypot(x - follow.wheelX, y - follow.wheelY) > 4) {
      const id = this.pickEntity(x, y);
      if (id !== null && id !== follow?.id) {
        // 补给堆位置固定：滚轮选中后继续围绕指针缩放。
        if (!this.match.scene.byId.has(id)) {
          if (id !== this.selected) this.select(id);
          return false;
        }
        this.startFollowing(id, x, y);
        follow = this.follow;
      }
    }
    if (!follow) return false;
    follow.wheelX = x;
    follow.wheelY = y;
    follow.zoomStart = now;
    follow.fromSpan = this.stage.span;
    follow.toSpan = Math.max(this.stage.minSpan, Math.min(this.stage.maxSpan, follow.toSpan * factor));
    this.stage.invalidate();
    return true;
  }

  private startFollowing(id: number, x = NaN, y = NaN) {
    const unit = this.match?.scene.byId.get(id);
    const anchor = this.units.anchor(id);
    if (!unit || !anchor || (unit.death !== null && this.t >= unit.death)) {
      this.stopFollowing();
      return false;
    }
    const now = performance.now();
    this.follow = { id, offset: this.stage.focus.clone().sub(anchor), start: now, wheelX: x, wheelY: y,
      zoomStart: now, fromSpan: this.stage.span, toSpan: this.stage.span };
    this.units.selected = id;
    this.updateFollowReadout();
    this.stage.invalidate();
    this.onChange?.();
    return true;
  }

  private updateFollowReadout() {
    const unit = this.follow && this.match?.scene.byId.get(this.follow.id);
    this.el.follow.hidden = !unit;
    if (!unit) return;
    this.el.followName.textContent = `${unit.name} · #${unit.id}`;
    this.el.followName.title = this.el.followName.textContent;
    this.el.follow.style.setProperty("--rv-tag", this.styles.get(unit.player)?.color ?? this.theme.players.neutral);
  }

  private stopFollowing() {
    if (!this.follow) return;
    this.follow = null;
    this.updateFollowReadout();
    this.stage.invalidate();
  }

  private centerOnUnit(now: number) {
    const follow = this.follow;
    if (!follow) return;
    const unit = this.match?.scene.byId.get(follow.id);
    const anchor = this.units.anchor(follow.id);
    if (!unit || !anchor || (unit.death !== null && this.t >= unit.death)) {
      this.stopFollowing();
      return;
    }
    // 只衰减初始偏移。收拢后直接跟着本帧模型，即使高速播放也不会落后。
    const remaining = easeOutRemaining(now - follow.start, CENTER_MS);
    this.stage.focus.copy(anchor).addScaledVector(follow.offset, remaining);
    this.stage.updateCamera();
    if (remaining > 0 || this.stage.span !== follow.toSpan) this.stage.invalidate();
  }

  private frame(now: number) {
    if (this.trailContainer) return;
    const match = this.match;
    if (this.playing && this.lastTick && match) {
      const from = this.t;
      this.t += (now - this.lastTick) / 1000 * this.speed;
      if (!this.skipAudioTick && now - this.lastTick < 900) {
        this.audio.tick(from, Math.min(this.t, match.scene.duration), this.stage, this.layers.shots, this.layers.bullets, this.selected);
      }
      if (this.t >= match.scene.duration) { this.t = match.scene.duration; this.setPlaying(false); }
    }
    this.lastTick = this.playing ? now : 0;
    this.skipAudioTick = false;
    const terrain = this.terrain;
    if (terrain) {
      const follow = this.follow;
      if (follow) {
        const remaining = easeOutRemaining(now - follow.zoomStart, ZOOM_MS);
        this.stage.span = follow.toSpan + (follow.fromSpan - follow.toSpan) * remaining;
      }
      this.drawAt(this.t, now / 1000);
      this.centerOnUnit(now);
      if (this.pointer) {
        const hovered = this.pickEntity(this.pointer.x, this.pointer.y);
        if (hovered !== this.units.hovered) {
          this.units.hovered = hovered;
          this.stage.invalidate();
        }
      }
    }
    this.placeLabels(now / 1000);
    this.keepFlickering();
  }

  private drawAt(time: number, animationTime: number) {
    const wpp = this.stage.worldPerPixel;
    this.units.showPads = this.layers.pads;
    this.units.begin(wpp, animationTime, this.stage.viewDistance);
    this.trails.begin(this.stage.camera, this.theme.trail.corePx / this.theme.trail.glowPx);
    this.projectiles.begin(wpp);
    this.effects.begin(wpp);
    this.terrain?.frame(wpp);
    if (this.match && this.terrain) {
      this.vision.update(this.match.scene, this.terrain, time, this.units.selected, this.units.hovered, wpp);
    }
    this.syncVisionHud();
    this.supplies.draw(time, this.layers.supplies, this.effects);
    const hidden = this.vision.currentMode === "alpha" || this.vision.currentMode === "bravo"
      ? this.vision.hiddenUnits
      : undefined;
    this.match?.draw(time, wpp, this.theme, this.layers, hidden);
    this.units.end();
    this.trails.end();
    this.projectiles.end();
    this.effects.end();
  }

  private syncRadarTelemetryUi() {
    const live = !!this.match?.scene.hasRadarTelemetry;
    if (this.legacyRadarRow) {
      this.legacyRadarRow.hidden = live;
      this.legacyRadarRow.style.display = live ? "none" : "";
    }
    if (this.radarTelemetryHint) {
      this.radarTelemetryHint.textContent = live
        ? "实时雷达开关已从回放流同步（关机不绘雷达包络）"
        : "静态示例无雷达开关流 · 可按上方开关切换估算状态";
    }
  }

  private lastVisionHudText = "";
  private syncVisionHud() {
    const mode = this.vision.currentMode;
    const hud = this.el.visionHud;
    if (mode === "off" || !this.match) {
      hud.hidden = true;
      this.lastVisionHudText = "";
      return;
    }
    const s = this.vision.summary;
    const rs = this.vision.radarSummary;
    let radarText: string;
    if (!this.vision.radarVisible) {
      radarText = "雷达图层关";
    } else if (rs.liveTelemetry) {
      if (mode === "both") {
        radarText = (rs.alphaOn + rs.bravoOn) > 0
          ? `实时雷达 A:${rs.alphaOn}开 / B:${rs.bravoOn}开`
          : "实时雷达 双方静默";
      } else {
        const on = mode === "alpha" ? rs.alphaOn : rs.bravoOn;
        const off = mode === "alpha" ? rs.alphaOff : rs.bravoOff;
        radarText = on > 0 ? `实时雷达 ${on}开/${off}关` : (off > 0 ? `实时雷达 全关(${off})` : "无防空雷达");
      }
    } else {
      radarText = this.vision.assumeRadarOnLegacy ? "雷达按开机估算" : "雷达按静默估算";
    }
    const text = mode === "both"
      ? `双方对照 · 蓝 Alpha / 红 Bravo / 暖白互见 · ${radarText}`
      : `${mode === "alpha" ? "Alpha" : "Bravo"} 视野 · 点亮 ${s.spotted + s.firingExposed}/${s.totalEnemies}${s.firingExposed ? `（开火 ${s.firingExposed}）` : ""} · ${radarText}`;
    if (text !== this.lastVisionHudText) {
      this.lastVisionHudText = text;
      hud.textContent = text;
    }
    hud.hidden = false;
  }

  private openExport() {
    const match = this.match;
    if (!match || this.closeExport) return;
    const resume = this.playing;
    const view = { width: this.stage.width, height: this.stage.height };
    const canvas = this.stage.renderer.domElement;
    this.setPlaying(false);
    this.closeExport = openVideoExport({
      host: this.root, match: match.scene.match, time: this.t, duration: match.scene.duration,
      speed: this.speed, speeds: SPEEDS, canvasSize: { width: canvas.width, height: canvas.height },
      captions: this.layers.captions, capture: size => this.captureVideo(view, size),
      onClose: () => {
        this.closeExport = null;
        if (match === this.match) this.setPlaying(resume);
      },
    });
  }

  private captureVideo(view: VideoSize, size: VideoSize): VideoCapture {
    const captionsCanvas = document.createElement("canvas");
    const stage = this.stage, focus = stage.focus.clone();
    const followId = this.follow?.id;
    const unit = followId === undefined ? undefined : this.match?.scene.byId.get(followId);
    const hovered = this.units.hovered;
    const restore = () => {
      stage.focus.copy(focus);
      this.units.hovered = hovered;
      stage.endCapture();
    };
    try {
      stage.beginCapture(view, size);
      stage.updateCamera();
      this.units.hovered = null;
    } catch (error) {
      restore();
      throw error;
    }
    const canvas = stage.renderer.domElement;
    const { width: w, height: h } = view;
    const scale = stage.pixelRatio.value;
    const left = (size.width - w * scale) / 2, top = (size.height - h * scale) / 2;
    return {
      end: restore,
      draw: (ctx, time, captions, animationTime) => {
        this.drawAt(time, time);
        if (unit && (unit.death === null || time < unit.death)) {
          const anchor = this.units.anchor(unit.id);
          if (anchor) { stage.focus.copy(anchor); stage.updateCamera(); }
        }
        stage.renderScene();
        ctx.save();
        ctx.setTransform(scale, 0, 0, scale, left, top);
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.clip();
        ctx.drawImage(canvas, 0, 0, w, h);
        ctx.shadowColor = "#101720";
        ctx.shadowBlur = 4;
        ctx.textAlign = "center";
        ctx.font = "600 12px sans-serif";
        for (const z of this.zones.entries()) {
          const point = stage.toScreen(z.anchor);
          if (!point) continue;
          ctx.fillStyle = this.theme.objective[z.owner];
          ctx.fillText(z.name, point.x, point.y);
        }
        const labels = this.labelFrame(time, animationTime);
        if (labels) this.badges.drawVideo(ctx, labels);
        ctx.textAlign = "left";
        ctx.fillStyle = "#f1f4f5";
        ctx.font = "600 15px sans-serif";
        ctx.fillText(this.el.title.textContent + "  ·  " + clock(time), 16, 25, w - 32);
        if (captions && this.match) {
          const feed = this.feed.layout(this.match.scene, time, w, h);
          if (feed.rows.length) {
            this.feed.render(captionsCanvas, feed, time, scale, this.styles, this.theme, this.reducedMotion.matches);
            ctx.shadowColor = "transparent";
            ctx.globalAlpha *= this.feed.opacityPercent / 100;
            ctx.drawImage(captionsCanvas, w - 18 - feed.width, h - 16 - feed.height, feed.width, feed.height);
          }
        }
        ctx.restore();
      },
    };
  }

  /** 暂停时以约 15 fps 更新可见的林地或压制动画。 */
  private keepFlickering() {
    if (this.playing || this.flickerTimer || (!this.units.flickering && !this.badges.pulsing)) return;
    this.flickerTimer = window.setTimeout(() => { this.flickerTimer = 0; this.stage.invalidate(); }, 66);
  }

  private lastUnitChange = 0;
  private updateTransport() {
    const { play, clock: time, seek, speed } = this.el;
    time.textContent = clock(this.t);
    if (document.activeElement !== seek) seek.value = String(this.t);
    const duration = this.match?.scene.duration ?? 0;
    seek.style.setProperty("--pct", `${duration ? this.t / duration * 100 : 0}%`);
    const playState = this.playing ? "playing" : "paused";
    if (play.dataset.state !== playState) {
      play.dataset.state = playState;
      play.innerHTML = this.playing ? PAUSE_ICON_SVG : PLAY_ICON_SVG;
    }
    play.setAttribute("aria-label", this.playing ? "暂停" : "播放");
    play.disabled = !this.match;
    seek.disabled = !this.match;
    speed.textContent = `${this.speed}×`;
    // 选中单位的状态随时间变化：播放时每秒通知侧栏一次
    if (this.units.selected !== null) {
      const now = performance.now();
      if (!this.playing || now - this.lastUnitChange > 1000) { this.lastUnitChange = now; this.onChange?.(); }
    }
  }

  // ---------------------------------------------------------------- 标签

  private buildZoneLabels() {
    for (const tag of this.zoneTags) tag.remove();
    this.zoneTags = this.zones.entries().map(z => {
      const tag = html("span", "rv-zone-label", z.name);
      this.el.labels.prepend(tag);
      return tag;
    });
  }

  /** 固定读数（地图名、机位、图例、字幕）占住的区域：地图标签落在这里时收起，不压在读数上。 */
  private reservedRects() {
    const host = this.el.labels.getBoundingClientRect();
    return [".rv-title", ".rv-vision-hud:not([hidden])", ".rv-menu", ".rv-quick-tools", ".rv-team-controls", ".rv-follow:not([hidden])", ".rv-caption:not([hidden])"].flatMap(sel => {
      const node = this.root.querySelector(sel);
      if (!node) return [];
      const r = node.getBoundingClientRect();
      if (!r.width) return [];
      return [{ left: r.left - host.left - 6, right: r.right - host.left + 6, top: r.top - host.top - 6, bottom: r.bottom - host.top + 6 }];
    });
  }

  private labelFrame(time: number, animationTime: number) {
    const scene = this.match?.scene;
    if (!scene || !this.layers.unitLabels) return null;
    const spotting = this.vision.currentMode === "alpha" || this.vision.currentMode === "bravo"
      ? this.vision.spotting
      : undefined;
    return { stage: this.stage, units: this.units, supplies: this.supplies, scene,
      time, animationTime, styles: this.styles, spotting };
  }

  private placeLabels(animationTime: number) {
    if (this.root.classList.contains("rv-ui-hidden")) {
      this.badges.hide();
      return;
    }
    this.drawKillFeed();
    const screen = { x: 0, y: 0 };
    const reserved = this.reservedRects();
    const badgeObstacles = [...reserved];
    const labels = this.labelFrame(this.t, animationTime);
    const zoneCandidates: { id: number; x: number; y: number; w: number; h: number }[] = [];
    const zoneEntries = this.zones.entries();
    zoneEntries.forEach((z, i) => {
      const tag = this.zoneTags[i];
      if (!tag) return;
      const p = this.stage.toScreen(z.anchor, screen);
      if (!p) { tag.hidden = true; return; }
      const w = Math.max(36, tag.offsetWidth || (z.name.length * 7 + 14));
      const h = Math.max(18, tag.offsetHeight || 18);
      zoneCandidates.push({ id: i, x: p.x, y: p.y, w, h });
    });
    const placedZones = layoutZoneTags(zoneCandidates, { width: this.stage.width, height: this.stage.height, reserved });
    zoneEntries.forEach((z, i) => {
      const tag = this.zoneTags[i];
      if (!tag) return;
      const placed = placedZones.get(i);
      tag.hidden = !placed;
      if (!placed) return;
      tag.style.transform = `translate(${placed.x.toFixed(1)}px, ${placed.y.toFixed(1)}px) translate(-50%, -50%)`;
      const color = this.theme.objective[z.owner];
      tag.style.color = color;
      tag.style.borderColor = color;
      if (labels) badgeObstacles.push(placed.rect);
    });
    if (labels) this.badges.show(labels, badgeObstacles);
    else this.badges.hide();
    const hover = this.el.hover;
    hover.hidden = true;
    const id = this.units.hovered;
    if (!this.pointer || id === null) return;
    const card = this.unitCard(id);
    if (card) {
      if (id === this.selected) return;
      const vis = (this.vision.currentMode === "alpha" || this.vision.currentMode === "bravo")
        ? this.vision.spotting.get(id)
        : undefined;
      const visText = !vis
        ? ""
        : vis.state === "hidden"
          ? " · 未点亮(迷雾)"
          : vis.state === "firing_exposed"
            ? ` · 开火暴露(${vis.distance ?? "?"}m)`
            : ` · 已点亮(${this.match?.scene.byId.get(vis.spotterId ?? -1)?.name ?? "友军"} ${vis.distance ?? "?"}m)`;
      const radText = card.radarState === "on"
        ? " · 雷达开"
        : card.radarState === "off"
          ? " · 雷达关"
          : card.radarState === "assumed_on"
            ? " · 雷达(估)"
            : "";
      hover.replaceChildren(Object.assign(html("b"), { textContent: card.name }), ` ${card.owner?.label ?? ""} · ${card.playerName} · ${card.status}${radText}${visText}`);
      hover.style.setProperty("--rv-tag", card.owner?.color ?? this.theme.players.neutral);
    } else {
      if (this.badges.showsSupplyTitle(id)) return;
      const stock = this.supplyText(id);
      if (!stock) return;
      hover.textContent = stock;
      hover.style.setProperty("--rv-tag", this.theme.players.neutral);
    }
    hover.hidden = false;
    const x = Math.min(this.pointer.x + 14, this.stage.width - hover.offsetWidth - 4);
    const y = Math.max(4, this.pointer.y - hover.offsetHeight - 12);
    hover.style.transform = `translate(${x}px, ${y}px)`;
  }

  private drawKillFeed() {
    const canvas = this.el.caption;
    const scene = this.match?.scene;
    if (!this.layers.captions || !scene) { canvas.hidden = true; return; }
    const layout = this.feed.layout(scene, this.t, this.stage.width, this.stage.height);
    const { rows, width, height } = layout;
    canvas.hidden = !rows.length;
    if (!rows.length) return;
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    canvas.style.opacity = String(this.feed.opacityPercent / 100);
    this.feed.render(canvas, layout, this.t, this.stage.pixelRatio.value, this.styles, this.theme, this.reducedMotion.matches);
    const description = rows.map(({ at, killer, victim }) =>
      `${clock(at)} ${killer?.name ?? "未知单位"}（${killer?.cost ?? "—"} Pts）击毁 ${victim.name}（${victim.cost ?? "—"} Pts）`).join("；");
    if (canvas.getAttribute("aria-label") !== description) canvas.setAttribute("aria-label", description);
  }

  // ---------------------------------------------------------------- 选中单位

  get selected() { return this.units.selected; }

  private supplyText(id: number | null) {
    if (id === null || !this.layers.supplies) return null;
    const supply = this.match?.scene.supplies.find(s => s.id === id);
    return supply ? supplyLabelAt(supply, this.t) : null;
  }

  get selectedSupplyText() { return this.supplyText(this.selected); }

  select(id: number | null) {
    if (this.layers.focus) {
      if (id !== null && this.startFollowing(id)) return;
      this.stopFollowing();
    }
    this.units.selected = id;
    this.stage.invalidate();
    this.onChange?.();
  }

  unitCard(id: number | null): UnitCard | null {
    const match = this.match;
    const u = id === null ? undefined : match?.scene.byId.get(id);
    if (!match || !u) return null;
    const spec = unitSpecById(u.unit);
    const hasRadarHw = !!(spec?.isAirDefenseRadar || (u.radar?.length ?? 0) > 0);
    const aliveNow = this.t >= u.born && this.t < (u.death ?? Infinity) && this.t < (u.end ?? Infinity);
    const radarState: RadarLiveState = aliveNow
      ? radarStatusAt(u, hasRadarHw, this.t, match.scene.hasRadarTelemetry, this.vision.assumeRadarOnLegacy)
      : (hasRadarHw ? "off" : "none");
    return {
      id: u.id,
      name: u.name,
      kind: unitModel(u.model).spec.label,
      player: u.player,
      playerName: this.playerName(u.player),
      owner: this.styles.get(u.player),
      status: match.status(u.id, this.t),
      readings: u.status && aliveNow
        ? statusAt(u.status, u.foot, this.t) : undefined,
      radarState,
      radarToggles: u.radar ? Math.floor(u.radar.length / 2) : 0,
    };
  }

  // ---------------------------------------------------------------- 释放

  dispose() {
    this.closeTrailMap(false);
    this.closeExport?.();
    this.clearDeathBars?.();
    this.audio.dispose();
    this.loadToken++;
    window.clearTimeout(this.flickerTimer);
    for (const d of this.disposers) d();
    this.stage.onFrame = this.stage.afterFrame = null;
    this.terrain?.dispose();
    this.zones.clear();
    this.supplies.dispose();
    this.vision.dispose();
    this.stage.scene.traverse(o => {
      if (!(o instanceof Mesh)) return;
      o.geometry.dispose();
      for (const m of ([] as Material[]).concat(o.material)) m.dispose();
    });
    this.stage.dispose();
    this.root.remove();
  }
}

/** 没有地图资源时的平地：按单位轨迹的范围外扩 500 米，底图是一张纯色纹理。 */
function flatTerrain(light: UnitLayer["light"], theme: ReplayTheme, scene: ReplayScene) {
  let xmin = Infinity, xmax = -Infinity, zmin = Infinity, zmax = -Infinity;
  for (const u of scene.units) {
    for (let i = 0; i < u.track.length; i += 4) {
      const x = u.track[i + 1], z = u.track[i + 3];
      if (x < xmin) xmin = x; if (x > xmax) xmax = x;
      if (z < zmin) zmin = z; if (z > zmax) zmax = z;
    }
  }
  if (!Number.isFinite(xmin)) { xmin = zmin = 0; xmax = zmax = 6000; }
  const pad = 500;
  const map = new DataTexture(new Uint8Array([96, 104, 100, 255]), 1, 1, RGBAFormat);
  map.colorSpace = SRGBColorSpace;
  map.needsUpdate = true;
  return heightfieldTerrain(light, theme, {
    bounds: { xmin: xmin - pad, xmax: xmax + pad, zmin: zmin - pad, zmax: zmax + pad },
    segments: 1, heightAt: () => 0, map, buildings: [],
  });
}

