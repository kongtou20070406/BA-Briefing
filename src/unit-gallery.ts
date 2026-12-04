// 单位模型图鉴：顶栏「单位模型」打开，盖在回放之上。
// 每个模型种类一张卡片：近景、识别特征、部件、面数与尺寸，以及单位表里画成这个模型的单位。
// 顶部的“地图尺度”按回放的默认视角和屏幕尺寸画出全部单位模型，本机、队友、对手各一行，用来比大小和配色。
// 卡片移植自 BAX 预览页的模型图鉴（dev/replay.html?tab=models，src/dev/replay-preview.ts 的 createGallery）。

import "./unit-gallery.css";

import { Color, OrthographicCamera, Scene, Vector3, WebGLRenderer } from "three";

import { ammoTable, unitTable } from "./import/tables";
import {
  modelKindOf, ProjectileLayer, projectileModelKinds, UnitLayer, unitModel, unitModelKinds,
  type ModelKind, type ProjectileKind, type ReplayTheme,
} from "./replay";
import { unitClass } from "./replay/unit-class";

export interface UnitGallery {
  setTheme(theme: ReplayTheme): void;
  show(on: boolean): void;
}

type Side = "self" | "ally" | "enemy";
type Angle = "spin" | "oblique" | "side" | "top";
interface Orientation { spin: number; tilt: number }

/** 固定视角：斜视看车头右前方，侧视车头朝右，俯视车头朝上。 */
const ANGLES: Record<Exclude<Angle, "spin">, Orientation> = {
  oblique: { spin: 0.75, tilt: 0.6 },
  side: { spin: -Math.PI / 2, tilt: 0 },
  top: { spin: Math.PI, tilt: Math.PI / 2 - 0.001 },
};
/** 地图尺度：回放默认的俯角（ReplayStage.tilt），车头朝右上；两档视距对应密度 1 与全图的 0.68。 */
const MAP_TILT = 0.82;
const MAP_YAW = Math.PI * 0.75;
const MAP_WPP = { near: 4, far: 18 } as const;
const ROW_PX = 40;
const AIR_PX = 16;

const isProjectile = (kind: ModelKind): kind is (typeof projectileModelKinds)[number] =>
  (projectileModelKinds as readonly string[]).includes(kind);

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

/** 单位表与弹药表里每个模型种类对应的名称（去重、按字母排序）。 */
function catalog() {
  const names = new Map<ModelKind, Set<string>>();
  const add = (kind: ModelKind, name: string) => {
    let set = names.get(kind);
    if (!set) names.set(kind, (set = new Set()));
    set.add(name.trim());
  };
  for (const [id, row] of unitTable) add(modelKindOf(unitClass(row.category, row.role), row.type, row.role, id), row.name);
  for (const row of ammoTable.values()) if (row.kind !== "bullet") add(row.kind as Exclude<ProjectileKind, "bullet">, row.name);
  const sorted = new Map<ModelKind, string[]>();
  for (const [kind, set] of names) sorted.set(kind, [...set].sort((a, b) => a.localeCompare(b, "en")));
  return sorted;
}

function segmented<T extends string>(label: string, options: [T, string][], initial: T, onPick: (value: T) => void) {
  const group = node("div", "ug-seg");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", label);
  const buttons = options.map(([value, text]) => {
    const button = node("button", "", text);
    button.type = "button";
    button.setAttribute("aria-pressed", String(value === initial));
    button.onclick = () => {
      for (const other of buttons) other.setAttribute("aria-pressed", String(other === button));
      onPick(value);
    };
    return button;
  });
  group.append(...buttons);
  return group;
}

export function mountUnitGallery(host: HTMLElement, initialTheme: ReplayTheme, onClose: () => void): UnitGallery {
  let theme = initialTheme;
  let side: Side = "self";
  let angle: Angle = "spin";
  let distance: keyof typeof MAP_WPP = "near";
  const manual = new Map<ModelKind, Orientation>();
  const names = catalog();

  // ---------------------------------------------------------------- 页面

  const root = node("section", "ug");
  root.id = "unit-gallery";
  root.hidden = true;
  root.setAttribute("aria-labelledby", "ug-title");

  const head = node("header", "ug-head");
  const intro = node("div");
  const title = node("h2", "", "单位模型");
  title.id = "ug-title";
  intro.append(title, node("p", "", `${unitModelKinds.length} 种单位模型、${projectileModelKinds.length} 种射弹。拖动卡片里的模型可以转动，双击复位。`));
  const close = node("button", "ug-close", "返回回放");
  close.type = "button";
  close.onclick = onClose;
  const controls = node("div", "ug-controls");
  controls.append(
    segmented<Side>("配色", [["self", "本机"], ["ally", "队友"], ["enemy", "对手"]], side, v => { side = v; invalidate(); }),
    segmented<Angle>("视角", [["spin", "旋转"], ["oblique", "斜视"], ["side", "侧视"], ["top", "俯视"]], angle, v => {
      angle = v;
      manual.clear();
      invalidate();
    }),
    close,
  );
  head.append(intro, controls);

  // 打开时焦点落在可滚动的网格上，方向键和翻页键直接滚动卡片
  const grid = node("div", "ug-grid");
  grid.tabIndex = -1;
  const canvas = node("canvas", "ug-canvas");
  root.append(head, grid, canvas);
  host.append(root);

  // 地图尺度：每个模型一格，三行玩家色
  const scale = node("section", "ug-scale");
  const scaleHead = node("header", "ug-group");
  scaleHead.append(
    node("h3", "", "地图尺度"),
    node("p", "", "按回放的默认俯角和屏幕尺寸绘制，自上而下为本机、队友、对手。"),
    segmented<keyof typeof MAP_WPP>("视距", [["near", "默认视距"], ["far", "全图"]], distance, v => { distance = v; invalidate(); }),
  );
  const lineup = node("div", "ug-lineup");
  const cells = new Map<ModelKind, HTMLElement>();
  for (const kind of unitModelKinds) {
    const cell = node("figure", "ug-cell");
    const view = node("div", "ug-cell-view");
    const caption = node("figcaption", "", unitModel(kind).spec.label);
    cell.title = kind;
    cell.append(view, caption);
    lineup.append(cell);
    cells.set(kind, view);
  }
  scale.append(scaleHead, lineup);
  grid.append(scale);

  const group = (heading: string, note: string) => {
    const el = node("header", "ug-group");
    el.append(node("h3", "", heading), node("p", "", note));
    grid.append(el);
  };
  const cards = new Map<ModelKind, HTMLElement>();
  group("单位", "玩家色的半透明全息体，亮色部件是远看时的识别特征。兵种之外按单位表的 Type 与 Role 分出变体。");
  for (const kind of [...unitModelKinds, ...projectileModelKinds]) {
    if (kind === projectileModelKinds[0]) group("射弹", "白色弹体，弹头或尾焰发亮，颜色区分弹种。枪弹只画一段曳光，没有模型。");
    const model = unitModel(kind);
    const card = node("article", "ug-card");
    const view = node("div", "ug-view");
    view.title = "拖动转动，双击复位";
    const heading = node("h3", "", model.spec.label);
    heading.append(node("code", "", kind));
    const parts = node("ul");
    for (const part of model.spec.parts) parts.append(node("li", "", part));
    const meta = node("small", "", `${model.triangles} 个三角面 · 地图上约 ${model.spec.screenPx} px · 近看 ${model.spec.minWorld} m`);
    card.append(view, heading, node("p", "", model.spec.cue), parts);
    const list = names.get(kind) ?? [];
    if (list.length) {
      const units = node("details", "ug-units");
      units.append(node("summary", "", `${isProjectile(kind) ? "弹药表" : "单位表"} ${list.length} 种`), node("p", "", list.join("、")));
      card.append(units);
    }
    card.append(meta);
    grid.append(card);
    cards.set(kind, view);
    bindDrag(kind, view);
  }

  // ---------------------------------------------------------------- 绘制

  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0, 0);
  renderer.setScissorTest(true);
  const scene = new Scene();
  const layer = new UnitLayer(scene, theme, renderer.getPixelRatio(), 4);
  const shots = new ProjectileLayer(scene, layer.light, theme, 4);
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 40000);
  const colors: Record<Side, Color> = { self: new Color(), ally: new Color(), enemy: new Color() };
  const origin = new Vector3(), heading = new Vector3();
  const started = performance.now();
  let visible = false;
  let raf = 0;
  let dragging = false;

  function applyTheme() {
    colors.self.set(theme.players.self);
    colors.ally.set(theme.players.allies[0]);
    colors.enemy.set(theme.players.enemies[0]);
    root.style.setProperty("--ug-bg", theme.background);
    root.style.setProperty("--ug-ground", theme.terrain.low);
    root.style.setProperty("--ug-grid", theme.terrain.grid);
  }
  applyTheme();

  function orientation(kind: ModelKind, now: number): Orientation {
    const own = manual.get(kind);
    if (own) return own;
    if (angle === "spin") return { spin: 0.75 + (now - started) / 6500, tilt: 0.6 };
    return ANGLES[angle];
  }

  function bindDrag(kind: ModelKind, view: HTMLElement) {
    let last: { x: number; y: number } | null = null;
    view.onpointerdown = e => {
      if (e.button !== 0) return;
      view.setPointerCapture(e.pointerId);
      last = { x: e.clientX, y: e.clientY };
      const now = orientation(kind, performance.now());
      manual.set(kind, { ...now });
      dragging = true;
      view.classList.add("dragging");
      invalidate();
    };
    view.onpointermove = e => {
      const own = manual.get(kind);
      if (!last || !own) return;
      own.spin -= (e.clientX - last.x) * 0.012;
      own.tilt = Math.min(Math.PI / 2 - 0.001, Math.max(-0.3, own.tilt + (e.clientY - last.y) * 0.012));
      last = { x: e.clientX, y: e.clientY };
      invalidate();
    };
    view.onpointerup = view.onpointercancel = () => {
      last = null;
      dragging = false;
      view.classList.remove("dragging");
    };
    view.ondblclick = () => { manual.delete(kind); invalidate(); };
  }

  /** 把 view 的屏幕矩形设成视口；完全滚出网格时返回 false。 */
  function viewport(view: HTMLElement, box: DOMRect, clip: DOMRect) {
    const r = view.getBoundingClientRect();
    if (r.bottom < clip.top || r.top > clip.bottom || r.width < 2) return null;
    const x = r.left - box.left;
    renderer.setViewport(x, box.bottom - r.bottom, r.width, r.height);
    const top = Math.max(r.top, clip.top), bottom = Math.min(r.bottom, clip.bottom);
    renderer.setScissor(x, box.bottom - bottom, r.width, bottom - top);
    return r;
  }

  function aim(r: DOMRect, span: number, o: Orientation, centerY: number) {
    const aspect = r.width / r.height;
    camera.left = -span * aspect / 2; camera.right = span * aspect / 2;
    camera.top = span / 2; camera.bottom = -span / 2;
    const d = 10000;
    camera.position.set(Math.sin(o.spin) * Math.cos(o.tilt) * d, centerY + Math.sin(o.tilt) * d, Math.cos(o.spin) * Math.cos(o.tilt) * d);
    camera.lookAt(0, centerY, 0);
    camera.updateProjectionMatrix();
  }

  function drawCard(kind: ModelKind, r: DOMRect, now: number) {
    const model = unitModel(kind);
    const shot = isProjectile(kind);
    const air = model.spec.airborne && !shot;
    // 模型按“近看”尺寸绘制；镜头按包围盒取景，空中单位下方留出高度引线
    const size = model.spec.minWorld / model.extent;
    const bbox = model.geometry.boundingBox!;
    const lift = air ? model.spec.minWorld * 0.3 : 0;
    const top = bbox.max.y * size + lift, bottom = air ? 0 : bbox.min.y * size;
    const span = Math.max(model.radius * size * 2.1, (top - bottom) * 1.5);
    aim(r, span, orientation(kind, now), (top + bottom) / 2);
    layer.begin(span / r.height);
    shots.begin(span / r.height);
    if (shot) shots.add(kind, origin.set(0, 0, 0), heading.set(0, kind === "bomb" ? -0.5 : 0, 1));
    else layer.add({ id: 1, kind, position: origin.set(0, lift, 0), ground: 0, yaw: 0, color: colors[side] });
    layer.end();
    shots.end();
    renderer.render(scene, camera);
  }

  function drawCell(kind: ModelKind, r: DOMRect) {
    const wpp = MAP_WPP[distance];
    const air = unitModel(kind).spec.airborne;
    aim(r, r.height * wpp, { spin: 0, tilt: MAP_TILT }, 0);
    layer.begin(wpp);
    // 正交镜头下，地面上 z 处的点在屏幕上高出视口中心 −z·sin(俯角) 个世界单位
    (["self", "ally", "enemy"] as const).forEach((row, i) => {
      const z = (i - 1) * ROW_PX * wpp / Math.sin(MAP_TILT);
      const y = air ? AIR_PX * wpp / Math.cos(MAP_TILT) : 0;
      layer.add({ id: i + 1, kind, position: origin.set(0, y, z), ground: 0, yaw: MAP_YAW, color: colors[row] });
    });
    layer.end();
    shots.begin(wpp);
    shots.end();
    renderer.render(scene, camera);
  }

  function render(now: number) {
    raf = 0;
    if (!visible) return;
    const w = root.clientWidth, h = root.clientHeight;
    const ratio = renderer.getPixelRatio();
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) renderer.setSize(w, h);
    renderer.setScissor(0, 0, w, h);
    renderer.clear();
    const box = canvas.getBoundingClientRect(), clip = grid.getBoundingClientRect();
    for (const [kind, view] of cells) {
      const r = viewport(view, box, clip);
      if (r) drawCell(kind, r);
    }
    for (const [kind, view] of cards) {
      const r = viewport(view, box, clip);
      if (r) drawCard(kind, r, now);
    }
    if (angle === "spin" || dragging) invalidate();
  }

  function invalidate() {
    if (visible && !raf) raf = requestAnimationFrame(render);
  }

  grid.addEventListener("scroll", invalidate, { passive: true });
  // details 的 toggle 不冒泡，改变卡片高度后要重画
  grid.addEventListener("toggle", invalidate, true);
  new ResizeObserver(invalidate).observe(root);

  return {
    setTheme(next) {
      theme = next;
      layer.setTheme(next);
      shots.setTheme(next);
      applyTheme();
      invalidate();
    },
    show(on) {
      visible = on;
      root.hidden = !on;
      if (on) {
        grid.focus({ preventScroll: true });
        invalidate();
      }
    },
  };
}
