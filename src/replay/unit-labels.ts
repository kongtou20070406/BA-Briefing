import { Vector3 } from "three";
import type { ReplayStage } from "./stage";
import { layoutBadges, rectsIntersect, type BadgeCandidate, type LabelRect, type PlacedBadge } from "./label-layout";
import { supplyLabelAt, unitPhase, type ReplayScene, type SceneSupply, type SceneUnit } from "./scene";
import type { SupplyLayer } from "./supplies";
import type { UnitLayer } from "./unit-layer";
import type { PlayerStyle } from "./theme";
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
export type { LabelRect } from "./label-layout";
interface BadgeData {
  entity: SceneUnit | SceneSupply;
  selected: boolean;
  scale: number;
  supplyTitle?: { text: string; x: number; y: number };
}
type PlacedUnitBadge = PlacedBadge<BadgeData>;
interface LabelFrame {
  stage: ReplayStage; units: UnitLayer; supplies: SupplyLayer; scene: ReplayScene;
  time: number; animationTime: number; styles: Map<number, PlayerStyle>;
}

/** 同一套游戏贴图与屏幕锚点用于交互画布、导出预览和成片。 */
export class UnitLabels {
  readonly canvas = document.createElement("canvas");
  private ctx = this.canvas.getContext("2d")!;
  private exportCtx?: CanvasRenderingContext2D;
  private art = new Map<string, HTMLImageElement>();
  private tints = new Map<string, HTMLCanvasElement>();
  private visible: PlacedUnitBadge[] = [];
  private position = new Vector3();
  private requested = new Set<string>();
  private opacity = foregroundOpacity;
  private lastSelectedId: number | null = null;
  pulsing = false;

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
    const hit = this.visible.find(b => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom);
    if (!hit) return null;
    if (hit.memberIds.length > 1 && this.lastSelectedId !== null) {
      const idx = hit.memberIds.indexOf(this.lastSelectedId);
      if (idx >= 0) return hit.memberIds[(idx + 1) % hit.memberIds.length];
    }
    return hit.id;
  }

  showsSupplyTitle(id: number) {
    return this.visible.some(b => b.id === id && b.item.supplyTitle !== undefined);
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
    const { stage, units, supplies, scene, time, animationTime, styles } = frame;
    this.lastSelectedId = units.selected;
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
    const candidates: BadgeCandidate<BadgeData>[] = [];
    const transporting = new Set<number>();
    for (const unit of scene.units) {
      if (!unit.carried.length) continue;
      const { phase, carrier } = unitPhase(unit, time);
      if (phase === "carried") {
        transporting.add(unit.id);
        transporting.add(carrier);
      }
    }
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.font = '600 11px "Segoe UI", sans-serif';
    const fits = (box: LabelRect) => box.left >= 0 && box.right <= stage.width && box.top >= 0 && box.bottom <= stage.height && !reserved.some(r => rectsIntersect(r, box));
    const viewFactor = Math.min(1, Math.max(0.72, stage.width / 560));
    const maxScale = labelScale * viewFactor;
    for (const anchor of units.anchors()) {
      const unit = scene.byId.get(anchor.id);
      if (!unit || (unit.death !== null && time >= unit.death)) continue;
      const p = stage.toScreen(this.position.set(anchor.x, anchor.y, anchor.z));
      if (!p) continue;
      if (p.x < -40 || p.x > stage.width + 40 || p.y < -40 || p.y > stage.height + 60) continue;
      const x = Math.round(p.x), y = Math.round(p.y) - 8;
      const selected = unit.id === units.selected;
      const hovered = unit.id === units.hovered;
      const scale = selected ? maxScale : Math.min(maxScale, Math.max(0.5 * viewFactor, 1.9 * viewFactor / Math.max(stage.worldPerPixel, 1)));
      const halfW = scale * (selected ? 76 : Math.max(36, Math.min(82, ctx.measureText(unit.name + " ×9").width / 2 + 6)));
      const height = scale * (selected ? 73 : 58);
      candidates.push({
        id: unit.id,
        item: { entity: unit, selected, scale },
        mergeKey: selected || hovered ? null : `${unit.player}:${unit.unit}`,
        mergeRadius: Math.max(24, 34 * scale),
        priority: selected ? 3 : hovered ? 2 : 1,
        tieBreaker: unit.cost ?? 0,
        anchorX: x,
        anchorY: y,
        halfW,
        height,
        insetX: 0,
      });
    }
    for (const { data, anchor } of supplies.visibleEntries()) {
      const p = stage.toScreen(anchor);
      if (!p) continue;
      if (p.x < -30 || p.x > stage.width + 30 || p.y < -30 || p.y > stage.height + 50) continue;
      const selected = data.id === units.selected;
      const hovered = data.id === units.hovered;
      const scale = Math.min(labelScale, Math.max(0.45, 1.5 / stage.worldPerPixel));
      const x = Math.round(p.x), y = Math.round(p.y + 25 * scale);
      const baseHalfW = 28 * scale;
      const baseHeight = 44 * scale;
      const item: BadgeData = { entity: data, selected, scale };
      let halfW = baseHalfW;
      let height = baseHeight;
      const text = selected || hovered ? supplyLabelAt(data, time) : null;
      if (text) {
        const titleHalf = (ctx.measureText(text).width / 2 + 3) * labelScale;
        const tx = Math.max(titleHalf, Math.min(stage.width - titleHalf, x));
        for (const bottom of [y - baseHeight - 6, y + 20]) {
          const title = { left: tx - titleHalf, right: tx + titleHalf, top: bottom - 14, bottom };
          if (!fits(title)) continue;
          item.supplyTitle = { text, x: tx, y: bottom };
          halfW = Math.max(halfW, titleHalf);
          if (bottom < y) height = Math.max(height, y - (bottom - 14));
          break;
        }
      }
      candidates.push({
        id: data.id,
        item,
        mergeKey: null,
        mergeRadius: 0,
        priority: selected ? 3 : hovered ? 2 : 0,
        tieBreaker: -1,
        anchorX: x,
        anchorY: y,
        halfW,
        height,
        insetX: 2 * scale,
      });
    }
    const shown = layoutBadges(candidates, { width: stage.width, height: stage.height, reserved });
    let pulsing = false;
    // 先画错位兵牌的细引导线，压在兵牌底板之下，标明所属 3D 单位真实落点
    for (let i = shown.length - 1; i >= 0; i--) {
      const b = shown[i];
      if (!b.displaced) continue;
      const entity = b.item.entity;
      const color = "player" in entity ? styles.get(entity.player)?.color ?? "#cbd5e1" : "#bcc6ce";
      ctx.save();
      ctx.globalAlpha = 0.58;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.anchorX, b.anchorY + 6);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(b.anchorX, b.anchorY + 6, 2.2, 0, 2 * Math.PI);
      ctx.fill();
      ctx.restore();
    }
    // pick() 按优先级从前往后命中。倒序绘制让选中与悬停的标签也在视觉上置顶。
    for (let i = shown.length - 1; i >= 0; i--) {
      const b = shown[i];
      const hasTransport = b.memberIds.some(id => transporting.has(id));
      const stressed = this.paint(ctx, b, time, animationTime, styles, hasTransport);
      if (stressed) pulsing = true;
    }
    ctx.restore();
    return { shown, pulsing };
  }

  private paint(ctx: CanvasRenderingContext2D, badge: PlacedUnitBadge, time: number, animationTime: number, styles: Map<number, PlayerStyle>, transporting: boolean) {
    const { item, x, y, members, overflowCount } = badge;
    const { entity, selected, scale } = item;
    const color = "player" in entity ? styles.get(entity.player)?.color ?? "#ddd" : selected ? "#fff" : "#bcc6ce";
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(scale, scale);
    const draw = (name: string, x: number, y: number, w: number, h: number, tint?: string) => {
      const img = this.sprite(name, tint);
      if (img) ctx.drawImage(img, x, y, w, h);
    };
    const drawCornerPill = (text: string, px: number, py: number, border: string, fg: string) => {
      ctx.save();
      ctx.font = '700 10px "Segoe UI", sans-serif';
      const tw = ctx.measureText(text).width;
      const pw = Math.max(18, tw + 8);
      const ph = 14;
      const rx = px - pw / 2;
      const ry = py - ph / 2;
      ctx.fillStyle = "rgba(12, 18, 26, 0.94)";
      ctx.strokeStyle = border;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(rx, ry, pw, ph, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = fg;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, px, py + 0.5);
      ctx.restore();
    };
    // 滑条在合成整层时生效，底板与前景始终保持相同的比例。
    ctx.save();
    ctx.globalAlpha = backgroundOpacity / foregroundOpacity;
    draw("Label_BG", -28, -44, 56, 44);
    ctx.restore();
    draw("Label_Border", -28, -44, 56, 44, color);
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
      if (item.supplyTitle) {
        ctx.translate((item.supplyTitle.x - x) / scale, (item.supplyTitle.y - y) / scale);
        ctx.scale(labelScale / scale, labelScale / scale);
        title(item.supplyTitle.text, 0, "#fff");
      }
      if (overflowCount > 0) drawCornerPill(`+${overflowCount}`, -25, -42, "#7f8ea3", "#dce6f2");
      ctx.restore();
      return false;
    }
    const unit = entity;
    const state = statusAt(unit.status, unit.foot, time);
    let level = state.stressLevel;
    let totalHp = 0, totalMaxHp = 0;
    if (members.length > 1) {
      for (const m of members) {
        if (!("unit" in m.entity)) continue;
        const ms = statusAt(m.entity.status, m.entity.foot, time);
        if (ms.stressLevel && (!level || ms.stressLevel > level)) level = ms.stressLevel;
        if (ms.health != null && ms.maxHealth) {
          totalHp += ms.health;
          totalMaxHp += ms.maxHealth;
        }
      }
    }
    if (level) {
      ctx.save();
      const phase = (animationTime - unit.born) * 2 * Math.PI / pulsePeriod;
      ctx.globalAlpha = 0.55 + 0.45 * Math.cos(phase);
      draw("Label_StressGlow", -27, -38, 54, 24, stressColors[level]);
      ctx.restore();
    }
    const atlas = this.art.get("units"), index = iconIndex(unit);
    if (atlas && index >= 0) {
      ctx.drawImage(atlas, index % 16 * 104, Math.floor(index / 16) * 54, 104, 54, -23.5, -37.5, 47, 24);
    }
    const hpRatio = members.length > 1 && totalMaxHp > 0
      ? Math.min(1, Math.max(0, totalHp / totalMaxHp))
      : state.health != null && state.maxHealth
        ? Math.min(1, Math.max(0, state.health / state.maxHealth))
        : null;
    if (hpRatio !== null) {
      draw("Label_HP_Bg", -25, -43, 50, 4);
      ctx.save();
      ctx.beginPath();
      ctx.rect(-25, -43, 50 * hpRatio, 4);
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
    if (transporting) {
      ctx.fillStyle = "#59e9f5";
      ctx.beginPath();
      ctx.arc(23, -5, 2.75, 0, 2 * Math.PI);
      ctx.fill();
    }
    if (members.length > 1) {
      drawCornerPill(`×${members.length}`, 26, -42, color, "#ffffff");
    }
    if (overflowCount > 0) {
      drawCornerPill(`+${overflowCount}`, -26, -42, "#8aa0b8", "#dce6f2");
    }
    title(members.length > 1 ? `${unit.name} ×${members.length}` : unit.name, -44, "#fff");
    if (selected) {
      const hp = state.health == null ? "血量未知" : `${Math.round(state.health * 10) / 10}/${state.maxHealth ?? "?"} HP`;
      const stress = level !== null ? ` · ${stressNames[level]}` : state.stressImmune ? " · 不受压制" : "";
      const cost = unit.cost == null ? "" : `${unit.cost} Pts · `;
      title(cost + hp + stress, -58, level ? stressColors[level] : "#dce8ec");
    }
    ctx.restore();
    return !!level;
  }
}
