import { Vector3 } from "three";
import type { UnitVisibility } from "../analysis/visibility";
import type { ReplayStage } from "./stage";
import { layoutBadgeGroups, rectsIntersect, type BadgeCandidate, type LabelRect, type PlacedCell, type PlacedGroup } from "./label-layout";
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
  hovered: boolean;
  scale: number;
  compact: boolean;
  visState?: UnitVisibility["state"];
  visDistance?: number | null;
  spotterName?: string;
  supplyTitle?: { text: string; x: number; y: number };
}
type PlacedUnitGroup = PlacedGroup<BadgeData>;
type PlacedUnitCell = PlacedCell<BadgeData>;
interface LabelFrame {
  stage: ReplayStage; units: UnitLayer; supplies: SupplyLayer; scene: ReplayScene;
  time: number; animationTime: number; styles: Map<number, PlayerStyle>;
  spotting?: ReadonlyMap<number, UnitVisibility>;
}

/** 同一套游戏贴图与屏幕锚点用于交互画布、导出预览和成片。 */
export class UnitLabels {
  readonly canvas = document.createElement("canvas");
  private ctx = this.canvas.getContext("2d")!;
  private exportCtx?: CanvasRenderingContext2D;
  private art = new Map<string, HTMLImageElement>();
  private tints = new Map<string, HTMLCanvasElement>();
  private visible: PlacedUnitGroup[] = [];
  private position = new Vector3();
  private requested = new Set<string>();
  private opacity = foregroundOpacity;
  private scaleFactor = 1;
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

  setScale(multiplier: number) {
    this.scaleFactor = Math.max(0.65, Math.min(1.45, multiplier));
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
    for (const g of this.visible) {
      if (x < g.left || x > g.right || y < g.top || y > g.bottom) continue;
      for (const cell of g.cells) {
        if (x >= cell.left && x <= cell.right && y >= cell.top && y <= cell.bottom) {
          if (cell.memberIds.length > 1 && this.lastSelectedId !== null) {
            const idx = cell.memberIds.indexOf(this.lastSelectedId);
            if (idx >= 0) return cell.memberIds[(idx + 1) % cell.memberIds.length];
          }
          return cell.id;
        }
      }
    }
    return null;
  }

  showsSupplyTitle(id: number) {
    return this.visible.some(g => g.cells.some(c => c.id === id && c.item.supplyTitle !== undefined));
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
    const teamOfPlayer = new Map(scene.players.map(p => [p.id, p.team]));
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
    const viewFactor = Math.min(1, Math.max(0.72, stage.width / 560)) * this.scaleFactor;
    const maxScale = labelScale * viewFactor;
    // 大视距或低俯仰角全景下启用紧凑图标模式（不画 120px 宽长英文名，改为同阵营紧凑并排编组条；悬停/选中立即展开全名）
    const compact = stage.worldPerPixel > 2.35 || (stage.tilt < 0.34 && stage.span > 2200);
    const stackRadius = compact ? 54 * viewFactor : 22 * viewFactor;
    const groupRadius = compact ? 76 * viewFactor : 36 * viewFactor;

    for (const anchor of units.anchors()) {
      const unit = scene.byId.get(anchor.id);
      if (!unit || (unit.death !== null && time >= unit.death)) continue;
      const p = stage.toScreen(this.position.set(anchor.x, anchor.y, anchor.z));
      if (!p) continue;
      if (p.x < -40 || p.x > stage.width + 40 || p.y < -40 || p.y > stage.height + 60) continue;
      const x = Math.round(p.x), y = Math.round(p.y) - 6;
      const selected = unit.id === units.selected;
      const hovered = unit.id === units.hovered;
      const showTitle = selected || hovered || !compact;
      const scale = selected
        ? maxScale
        : compact
          ? Math.min(0.76 * viewFactor, Math.max(0.54 * viewFactor, 2.1 * viewFactor / Math.max(stage.worldPerPixel, 1)))
          : Math.min(maxScale, Math.max(0.58 * viewFactor, 1.95 * viewFactor / Math.max(stage.worldPerPixel, 1)));
      const cellW = Math.round(58 * scale);
      const cellH = Math.round(46 * scale);
      const textHalf = showTitle
        ? scale * (selected ? 76 : Math.max(32, Math.min(80, ctx.measureText(unit.name + " ×9").width / 2 + 5)))
        : cellW / 2;
      const soloW = Math.max(cellW, Math.round(textHalf * 2));
      const soloH = showTitle ? Math.round(scale * (selected ? 73 : 58)) : cellH;
      const team = teamOfPlayer.get(unit.player) ?? "alpha";
      const domain = unit.air ? "air" : "ground";
      const vis = spotting?.get(unit.id);
      const visState = vis?.state;
      const spotterName = vis?.spotterId != null ? scene.byId.get(vis.spotterId)?.name : undefined;
      const visTag = visState === "hidden" ? "hid" : visState ? "vis" : "own";
      candidates.push({
        id: unit.id,
        item: { entity: unit, selected, hovered, scale, compact: !showTitle, visState, visDistance: vis?.distance ?? null, spotterName },
        stackKey: selected || hovered ? null : (compact ? `${team}:${visTag}:${unit.unit}` : `${unit.player}:${visTag}:${unit.unit}`),
        stackRadius,
        groupKey: selected || hovered ? null : `${team}:${domain}:${visTag}`,
        groupRadius: unit.air ? Math.round(groupRadius * 0.65) : groupRadius,
        priority: selected ? 3 : hovered ? 2 : visState === "hidden" ? 0 : 1,
        tieBreaker: unit.cost ?? 0,
        anchorX: x,
        anchorY: y,
        cellW,
        cellH,
        soloW,
        soloH,
      });
    }
    for (const { data, anchor } of supplies.visibleEntries()) {
      const p = stage.toScreen(anchor);
      if (!p) continue;
      if (p.x < -30 || p.x > stage.width + 30 || p.y < -30 || p.y > stage.height + 50) continue;
      const selected = data.id === units.selected;
      const hovered = data.id === units.hovered;
      const scale = Math.min(labelScale * 0.85, Math.max(0.46, 1.5 / Math.max(stage.worldPerPixel, 1)));
      const x = Math.round(p.x), y = Math.round(p.y + 22 * scale);
      const cellW = Math.round(56 * scale);
      const cellH = Math.round(44 * scale);
      const item: BadgeData = { entity: data, selected, hovered, scale, compact };
      let soloW = cellW;
      let soloH = cellH;
      const text = selected || hovered ? supplyLabelAt(data, time) : null;
      if (text) {
        const titleHalf = (ctx.measureText(text).width / 2 + 3) * labelScale;
        const tx = Math.max(titleHalf, Math.min(stage.width - titleHalf, x));
        for (const bottom of [y - cellH - 6, y + 20]) {
          const title = { left: tx - titleHalf, right: tx + titleHalf, top: bottom - 14, bottom };
          if (!fits(title)) continue;
          item.supplyTitle = { text, x: tx, y: bottom };
          soloW = Math.max(soloW, Math.round(titleHalf * 2));
          if (bottom < y) soloH = Math.max(soloH, Math.round(y - (bottom - 14)));
          break;
        }
      }
      candidates.push({
        id: data.id,
        item,
        stackKey: null,
        stackRadius: 0,
        groupKey: null,
        groupRadius: 0,
        priority: selected ? 3 : hovered ? 2 : 0,
        tieBreaker: -1,
        anchorX: x,
        anchorY: y,
        cellW,
        cellH,
        soloW,
        soloH,
      });
    }

    const shown = layoutBadgeGroups(candidates, {
      width: stage.width,
      height: stage.height,
      reserved,
      maxCols: 4,
      maxRows: 2,
      maxLeash: compact ? 64 : 84,
    });

    let pulsing = false;
    // 1. 先绘制编组条的极短锚定茎线（仅整组 1 根，绝无漫天蜘蛛网）与紧凑背板
    for (let i = shown.length - 1; i >= 0; i--) {
      const g = shown[i];
      const lead = g.cells[0]?.item.entity;
      const color = lead && "player" in lead ? styles.get(lead.player)?.color ?? "#cbd5e1" : "#bcc6ce";
      if (g.displaced || g.isDockedStrip) {
        const dist = Math.hypot(g.stemX - g.anchorX, g.stemY - (g.anchorY + 6));
        if (dist > 4 && dist <= 88) {
          ctx.save();
          ctx.globalAlpha = 0.48;
          ctx.strokeStyle = color;
          ctx.fillStyle = color;
          ctx.lineWidth = 1.15;
          ctx.beginPath();
          ctx.moveTo(g.stemX, g.stemY);
          ctx.lineTo(g.anchorX, g.anchorY + 6);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(g.anchorX, g.anchorY + 6, 2, 0, 2 * Math.PI);
          ctx.fill();
          ctx.restore();
        }
      }
      if (g.isDockedStrip) {
        ctx.save();
        ctx.fillStyle = "rgba(8, 14, 21, 0.72)";
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.75;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(g.left, g.top, g.right - g.left, g.bottom - g.top, 4);
        ctx.fill();
        ctx.globalAlpha = 0.42;
        ctx.stroke();
        ctx.restore();
      }
    }

    // 2. 倒序绘制所有兵牌单元，保证选中与悬停永远在最顶层
    for (let i = shown.length - 1; i >= 0; i--) {
      const g = shown[i];
      for (let j = g.cells.length - 1; j >= 0; j--) {
        const cell = g.cells[j];
        const hasTransport = cell.memberIds.some(id => transporting.has(id));
        const stressed = this.paintCell(ctx, cell, g.isDockedStrip, time, animationTime, styles, hasTransport);
        if (stressed) pulsing = true;
      }
    }
    ctx.restore();
    return { shown, pulsing };
  }

  private paintCell(
    ctx: CanvasRenderingContext2D,
    cell: PlacedUnitCell,
    inStrip: boolean,
    time: number,
    animationTime: number,
    styles: Map<number, PlayerStyle>,
    transporting: boolean,
  ) {
    const { item, x, y, members, extraCount } = cell;
    const { entity, selected, scale, compact, visState, visDistance, spotterName } = item;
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
    const drawCornerPill = (text: string, px: number, py: number, border: string, fg: string) => {
      ctx.save();
      ctx.font = '700 11px "Segoe UI", sans-serif';
      const tw = ctx.measureText(text).width;
      const pw = Math.max(19, tw + 7);
      const ph = 15;
      const rx = px - pw / 2;
      const ry = py - ph / 2;
      ctx.fillStyle = "rgba(10, 16, 24, 0.96)";
      ctx.strokeStyle = border;
      ctx.lineWidth = 1.25;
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
      if (item.supplyTitle) {
        ctx.translate((item.supplyTitle.x - x) / scale, (item.supplyTitle.y - y) / scale);
        ctx.scale(labelScale / scale, labelScale / scale);
        title(item.supplyTitle.text, 0, "#fff");
      }
      if (extraCount > 0) drawCornerPill(`+${extraCount}`, 22, -38, "#7f8ea3", "#dce6f2");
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
    const hpRatio = members.length > 1 && totalMaxHp > 0
      ? Math.min(1, Math.max(0, totalHp / totalMaxHp))
      : state.health != null && state.maxHealth
        ? Math.min(1, Math.max(0, state.health / state.maxHealth))
        : null;
    if (hpRatio !== null && !ghosted) {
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
    if (members.length > 1) {
      drawCornerPill(`×${members.length}`, 22, -8, color, "#ffffff");
    }
    if (extraCount > 0) {
      drawCornerPill(`+${extraCount}`, -21, -8, "#8aa0b8", "#dce6f2");
    }
    if (!inStrip && !compact) {
      title(members.length > 1 ? `${unit.name} ×${members.length}` : unit.name, -44, isHidden ? "#94a3b8" : "#fff");
    }
    if (selected) {
      const hp = state.health == null ? "血量未知" : `${Math.round(state.health * 10) / 10}/${state.maxHealth ?? "?"} HP`;
      const stress = level !== null ? ` · ${stressNames[level]}` : state.stressImmune ? " · 不受压制" : "";
      const cost = unit.cost == null ? "" : `${unit.cost} Pts · `;
      const spotTag = visState === "hidden"
        ? " · 未点亮(迷雾)"
        : visState === "firing_exposed"
          ? ` · 开火暴露${visDistance ? ` ${visDistance}m` : ""}`
          : visState === "spotted"
            ? ` · 已点亮${spotterName ? `(${spotterName}` : "("}${visDistance ? ` ${visDistance}m)` : ")"}`
            : "";
      title(cost + hp + stress + spotTag, -58, visState === "hidden" ? "#94a3b8" : level ? stressColors[level] : "#dce8ec");
    }
    ctx.restore();
    return !!level;
  }
}
