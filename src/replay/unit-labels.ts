import { Vector3 } from "three";
import type { ReplayStage } from "./stage";
import { supplyLabelAt, type ReplayScene, type SceneSupply, type SceneUnit } from "./scene";
import type { SupplyLayer } from "./supplies";
import type { UnitLayer } from "./unit-layer";
import type { PlayerStyle } from "./theme";
import type { UnitVisibility } from "../analysis/visibility";
import { statusAt, stressNames } from "./unit-status";
import atlasUrl from "./unit-label-assets/units.webp";
import atlasIndex from "./unit-label-assets/units.json";

const icons: Record<number, number[]> = atlasIndex;
const spriteUrls = import.meta.glob<string>("./unit-label-assets/*.png", { eager: true, import: "default", query: "?url&no-inline" });

function iconIndex(unit: SceneUnit) {
  const row = icons[unit.unit];
  if (!row) return -1;
  for (let i = row.length - 2; i >= 1; i -= 2) {
    if (unit.options?.includes(row[i])) return row[i + 1];
  }
  return row[0];
}
const componentSprites = ["LabelIcon_AimShoot", "LabelIcon_AmmoLoad", "LabelIcon_Optics", "LabelIcon_Mobility"];
const allSprites = ["Label_BG", "Label_Border", "Label_SupplyIcon", "Label_HP_Bg", "Label_HP_Outline", "Label_HP_Progress", "Label_StressGlow", ...componentSprites, "units"];
const damageColors = [undefined, "#ffc04d", "#ff5551"];
const stressColors = ["", "#ffd170", "#ff605f"];
const labelScale = 0.9;
const foregroundOpacity = 0.9;
const backgroundOpacity = 0.5;
const pulsePeriod = 3.6;
export interface LabelRect { left: number; top: number; right: number; bottom: number }
interface Badge extends LabelRect {
  entity: SceneUnit | SceneSupply; x: number; y: number; selected: boolean; scale: number;
  supplyTitle?: { text: string; x: number; y: number };
  visState?: UnitVisibility["state"];
  visDistance?: number | null;
  spotterName?: string;
}
interface LabelFrame {
  stage: ReplayStage; units: UnitLayer; supplies: SupplyLayer; scene: ReplayScene;
  time: number; animationTime: number; styles: Map<number, PlayerStyle>;
  spotting?: ReadonlyMap<number, UnitVisibility>;
}

function intersects(a: LabelRect, b: LabelRect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/** 同一套游戏贴图与屏幕锚点用于交互画布、导出预览和成片。 */
export class UnitLabels {
  readonly canvas = document.createElement("canvas");
  private ctx = this.canvas.getContext("2d")!;
  private exportCtx?: CanvasRenderingContext2D;
  private art = new Map<string, HTMLImageElement>();
  private tints = new Map<string, HTMLCanvasElement>();
  private visible: Badge[] = [];
  private position = new Vector3();
  private requested = new Set<string>();
  private opacity = foregroundOpacity;
  pulsing = false;
  autoHide = false;

  constructor(private invalidate: () => void) {
    this.canvas.className = "rv-game-labels";
    this.canvas.style.opacity = String(this.opacity);
    this.canvas.hidden = true;
  }

  setOpacity(fraction: number) {
    this.opacity = foregroundOpacity * fraction;
    this.canvas.style.opacity = String(this.opacity);
    if (this.opacity === 0) this.hide();
    this.invalidate();
  }

  private load() {
    for (const name of allSprites) {
      if (this.requested.has(name)) continue;
      this.requested.add(name);
      const img = new Image();
      img.onload = () => { this.art.set(name, img); this.invalidate(); };
      img.src = name === "units" ? atlasUrl : spriteUrls[`./unit-label-assets/${name}.png`];
    }
  }

  private sprite(name: string, color?: string) {
    const im = this.art.get(name);
    if (!im || !color) return im;
    const key = name + color;
    let tinted = this.tints.get(key);
    if (!tinted) {
      tinted = document.createElement("canvas");
      tinted.width = im.width;
      tinted.height = im.height;
      const ctx = tinted.getContext("2d")!;
      ctx.drawImage(im, 0, 0);
      ctx.globalCompositeOperation = "source-in";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, im.width, im.height);
      this.tints.set(key, tinted);
    }
    return tinted;
  }

  hide() {
    this.visible = [];
    this.pulsing = false;
    this.canvas.hidden = true;
  }

  pick(x: number, y: number) {
    return this.visible.find(b => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom)?.entity.id ?? null;
  }

  showsSupplyTitle(id: number) {
    return this.visible.some(b => b.entity.id === id && b.supplyTitle !== undefined);
  }

  show(frame: LabelFrame, reserved: LabelRect[]) {
    if (this.opacity === 0) return;
    this.canvas.hidden = false;
    const { shown, pulsing } = this.render(this.ctx, frame, reserved);
    this.visible = shown;
    this.pulsing = pulsing;
  }

  drawVideo(ctx: CanvasRenderingContext2D, frame: LabelFrame) {
    if (this.opacity === 0) return;
    this.exportCtx ??= document.createElement("canvas").getContext("2d")!;
    this.render(this.exportCtx, frame, []);
    // 与页面的 CSS opacity 一致，整层合成一次，字形与描边的重叠处也能透出底图。
    ctx.save();
    ctx.globalAlpha *= this.opacity;
    ctx.shadowBlur = 0;
    ctx.drawImage(this.exportCtx.canvas, 0, 0, frame.stage.width, frame.stage.height);
    ctx.restore();
  }

  private render(ctx: CanvasRenderingContext2D, frame: LabelFrame, reserved: LabelRect[]) {
    const { stage, units, supplies, scene, time, animationTime, styles, spotting } = frame;
    this.load();
    const dpr = stage.pixelRatio.value;
    const w = Math.round(stage.width * dpr), h = Math.round(stage.height * dpr);
    if (ctx.canvas.width !== w || ctx.canvas.height !== h) {
      ctx.canvas.width = w;
      ctx.canvas.height = h;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const candidates: Badge[] = [];
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.font = '600 11px "Segoe UI", sans-serif';
    const fits = (box: LabelRect) => box.left >= 0 && box.right <= stage.width && box.top >= 0 && box.bottom <= stage.height && !reserved.some(r => intersects(r, box));
    for (const anchor of units.anchors()) {
      const unit = scene.byId.get(anchor.id);
      if (!unit || (unit.death !== null && time >= unit.death)) continue;
      const p = stage.toScreen(this.position.set(anchor.x, anchor.y, anchor.z));
      if (!p) continue;
      const x = Math.round(p.x), y = Math.round(p.y) - 8;
      const selected = unit.id === units.selected;
      const half = labelScale * Math.max(selected ? 48 : 30, Math.min(75, ctx.measureText(unit.name).width / 2 + 3));
      const vis = spotting?.get(unit.id);
      const spotterName = vis?.spotterId != null ? scene.byId.get(vis.spotterId)?.name : undefined;
      const badge: Badge = {
        entity: unit, selected, x, y, scale: labelScale, left: x - half, right: x + half, top: y - labelScale * (selected ? 73 : 58), bottom: y,
        visState: vis?.state, visDistance: vis?.distance ?? null, spotterName,
      };
      if (fits(badge)) candidates.push(badge);
    }
    for (const { data, anchor } of supplies.visibleEntries()) {
      const p = stage.toScreen(anchor);
      if (!p) continue;
      const selected = data.id === units.selected;
      const scale = Math.min(labelScale, Math.max(0.45, 1.5 / stage.worldPerPixel));
      const x = Math.round(p.x), y = Math.round(p.y + 25 * scale);
      const badge: Badge = { entity: data, selected, x, y, scale, left: x - 28 * scale, right: x + 28 * scale, top: y - 44 * scale, bottom: y };
      if (!fits(badge)) continue;
      const text = selected || data.id === units.hovered ? supplyLabelAt(data, time) : null;
      if (text) {
        // Keep the title legible at every zoom. At a HUD edge the badge remains pickable.
        const half = (ctx.measureText(text).width / 2 + 3) * labelScale;
        const tx = Math.max(half, Math.min(stage.width - half, x));
        for (const bottom of [badge.top - 6, badge.bottom + 20]) {
          const title = { left: tx - half, right: tx + half, top: bottom - 14, bottom };
          if (!fits(title)) continue;
          badge.supplyTitle = { text, x: tx, y: bottom };
          badge.left = Math.min(badge.left, title.left);
          badge.right = Math.max(badge.right, title.right);
          badge.top = Math.min(badge.top, title.top);
          badge.bottom = Math.max(badge.bottom, bottom);
          break;
        }
      }
      candidates.push(badge);
    }
    const priority = (b: Badge) => b.selected ? 3 : b.entity.id === units.hovered ? 2 : b.visState === "hidden" ? 0 : 1;
    candidates.sort((a, b) => priority(b) - priority(a) || a.entity.id - b.entity.id);
    const shown: Badge[] = [];
    let pulsing = false;
    for (const b of candidates) {
      if (!this.autoHide || !shown.some(other => intersects(other, b))) shown.push(b);
    }
    // pick() 按优先级从前往后命中。倒序绘制让选中与悬停的标签也在视觉上置顶。
    for (let i = shown.length - 1; i >= 0; i--) {
      const b = shown[i];
      const stressed = this.paint(ctx, b, time, animationTime, styles);
      if (stressed) pulsing = true;
    }
    ctx.restore();
    return { shown, pulsing };
  }

  private paint(ctx: CanvasRenderingContext2D, badge: Badge, time: number, animationTime: number, styles: Map<number, PlayerStyle>) {
    const { entity, selected, x, y, scale, visState, visDistance, spotterName } = badge;
    const isHidden = visState === "hidden";
    const ghosted = isHidden && !selected;
    const baseColor = "player" in entity ? styles.get(entity.player)?.color ?? "#ddd" : selected ? "#fff" : "#bcc6ce";
    const color = ghosted ? "#475569" : baseColor;
    ctx.save();
    if (ghosted) ctx.globalAlpha *= 0.24;
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    const draw = (name: string, x: number, y: number, w: number, h: number, tint?: string) => {
      const img = this.sprite(name, tint);
      if (img) ctx.drawImage(img, x, y, w, h);
    };
    // 滑条在合成整层时生效，底板与前景始终保持相同的比例。
    ctx.save();
    ctx.globalAlpha *= backgroundOpacity / foregroundOpacity;
    draw("Label_BG", -28, -44, 56, 44);
    ctx.restore();
    if (ghosted) {
      ctx.save();
      ctx.strokeStyle = "#64748b";
      ctx.lineWidth = 1.3;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(-26, -42, 52, 40);
      ctx.restore();
    } else {
      draw("Label_Border", -28, -44, 56, 44, color);
    }
    const title = (label: string, at: number, tint: string) => {
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.lineJoin = "round";
      ctx.lineWidth = 3;
      ctx.strokeStyle = "#111820";
      ctx.strokeText(label, 0, at, 146);
      ctx.fillStyle = tint;
      ctx.fillText(label, 0, at, 146);
    };
    if (!("unit" in entity)) {
      draw("Label_SupplyIcon", -20, -36, 40, 40 * 158 / 292);
      if (badge.supplyTitle) {
        ctx.translate((badge.supplyTitle.x - x) / scale, (badge.supplyTitle.y - y) / scale);
        ctx.scale(labelScale / scale, labelScale / scale);
        title(badge.supplyTitle.text, 0, "#fff");
      }
      ctx.restore();
      return false;
    }
    const unit = entity;
    const state = statusAt(unit.status, unit.foot, time);
    const level = state.stressLevel;
    if (level && !ghosted) {
      ctx.save();
      const phase = (animationTime - unit.born) * 2 * Math.PI / pulsePeriod;
      ctx.globalAlpha *= 0.55 + 0.45 * Math.cos(phase);
      draw("Label_StressGlow", -27, -38, 54, 24, stressColors[level]);
      ctx.restore();
    }
    const atlas = this.art.get("units"), index = iconIndex(unit);
    if (atlas && index >= 0) {
      ctx.save();
      if (ghosted) ctx.globalAlpha *= 0.58;
      ctx.drawImage(atlas, index % 16 * 104, Math.floor(index / 16) * 54, 104, 54, -23.5, -37.5, 47, 24);
      ctx.restore();
    }
    if (state.health != null && state.maxHealth && !ghosted) {
      draw("Label_HP_Bg", -25, -43, 50, 4);
      const ratio = Math.min(1, Math.max(0, state.health / state.maxHealth));
      ctx.save();
      ctx.beginPath();
      ctx.rect(-25, -43, 50 * ratio, 4);
      ctx.clip();
      draw("Label_HP_Progress", -25, -43, 50, 4, color);
      ctx.restore();
      draw("Label_HP_Outline", -25, -43, 50, 4, color);
    }
    const slots = state.components;
    if (slots) {
      componentSprites.forEach((name, i) => {
        const tint = damageColors[slots[i + 1]];
        if (tint) draw(name, [-29, -18, 6, 17][i], i === 0 || i === 3 ? -18 : -13, 12, 12, tint);
      });
    }
    // 单阵营视野模式下，已点亮敌军左下角标高对比亮青/琥珀点（带暗底环），未点亮敌军则灰框虚线幽灵化
    if (visState === "spotted" || visState === "firing_exposed") {
      ctx.save();
      ctx.fillStyle = "rgba(7, 13, 20, 0.92)";
      ctx.beginPath();
      ctx.arc(-21, -7, 4.8, 0, 2 * Math.PI);
      ctx.fill();
      ctx.fillStyle = visState === "firing_exposed" ? "#ffb03b" : "#38f3ff";
      ctx.beginPath();
      ctx.arc(-21, -7, 3.2, 0, 2 * Math.PI);
      ctx.fill();
      ctx.restore();
    }
    title(unit.name, -44, isHidden ? "#94a3b8" : "#fff");
    if (selected) {
      const hp = state.health == null ? "血量未知" : `${Math.round(state.health * 10) / 10}/${state.maxHealth ?? "?"} HP`;
      const stress = level !== null ? ` · ${stressNames[level]}` : state.stressImmune ? " · 不受压制" : "";
      const spotTag = visState === "hidden"
        ? " · 未点亮(迷雾)"
        : visState === "firing_exposed"
          ? ` · 开火暴露${visDistance ? ` ${visDistance}m` : ""}`
          : visState === "spotted"
            ? ` · 已点亮${spotterName ? `(${spotterName}` : "("}${visDistance ? ` ${visDistance}m)` : ")"}`
            : "";
      title(hp + stress + spotTag, -58, visState === "hidden" ? "#94a3b8" : level ? stressColors[level] : "#dce8ec");
    }
    ctx.restore();
    return !!level;
  }
}
