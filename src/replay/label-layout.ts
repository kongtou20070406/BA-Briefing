// 兵牌合并并排编组布局算法（零长飞天引导线、零盲盒大溢出）：
// 1. 同阵营/同玩家同型号近距单位合并为单格堆叠兵牌（×N）；
// 2. 同阵营（区分地面/空中）近距多兵种自动肩并肩拼成紧凑横排 / 双行编组条（Docked Tactical Strip），
//    整条仅落 1 根短锚线，彻底消除蜘蛛网交叉长引线；
// 3. 敌我或相邻编组条仅在紧致半径内（<= 68px）小幅错位，不飞入高空。

export interface LabelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BadgeCandidate<T> {
  id: number;
  item: T;
  /** 同型号堆叠键（如 `${team}:${unitProto}`）；为空或选中/悬停时不合并。 */
  stackKey: string | null;
  stackRadius: number;
  /** 同阵营编组条键（如 `${team}:ground`）；为空或选中/悬停时保持独立。 */
  groupKey: string | null;
  groupRadius: number;
  priority: number;
  tieBreaker: number;
  anchorX: number;
  anchorY: number;
  cellW: number;
  cellH: number;
  /** 独立渲染时的实际宽高（例如选中/近景带完整标题文字时更宽更高）。 */
  soloW: number;
  soloH: number;
}

export interface PlacedCell<T> extends LabelRect {
  id: number;
  item: T;
  members: T[];
  memberIds: number[];
  x: number;
  y: number;
  w: number;
  h: number;
  extraCount: number;
}

export interface PlacedGroup<T> extends LabelRect {
  groupKey: string | null;
  cells: PlacedCell<T>[];
  anchorX: number;
  anchorY: number;
  /** 整组框的底边中点，用于绘制单根短锚线。 */
  stemX: number;
  stemY: number;
  displaced: boolean;
  isDockedStrip: boolean;
}

export interface LayoutBounds {
  width: number;
  height: number;
  reserved: readonly LabelRect[];
  maxCols?: number;
  maxRows?: number;
  maxLeash?: number;
}

export function rectsIntersect(a: LabelRect, b: LabelRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function fitsBounds(rect: LabelRect, bounds: LayoutBounds): boolean {
  if (rect.left < 2 || rect.right > bounds.width - 2 || rect.top < 2 || rect.bottom > bounds.height - 2) return false;
  for (const r of bounds.reserved) {
    if (rectsIntersect(rect, r)) return false;
  }
  return true;
}

function overlapsAny(rect: LabelRect, placed: readonly LabelRect[]): LabelRect | null {
  for (const other of placed) {
    if (rectsIntersect(rect, other)) return other;
  }
  return null;
}

interface StackCell<T> {
  lead: BadgeCandidate<T>;
  members: T[];
  memberIds: number[];
  anchorX: number;
  anchorY: number;
  totalTie: number;
  extraCount: number;
}

interface RawGroup<T> {
  groupKey: string | null;
  priority: number;
  totalTie: number;
  cells: StackCell<T>[];
  anchorX: number;
  anchorY: number;
}

/** 轻量目标区标签防重叠排布：低俯仰角下避免 ALPHA/ECHO/FOXTROT 等点位文字互相糊成一团。 */
export function layoutZoneTags(
  items: readonly { id: number; x: number; y: number; w: number; h: number }[],
  bounds: LayoutBounds,
): Map<number, { x: number; y: number; rect: LabelRect }> {
  const result = new Map<number, { x: number; y: number; rect: LabelRect }>();
  const placed: LabelRect[] = [];
  // 前景（屏幕 Y 大）略优先，左右次序稳定
  const ordered = [...items].sort((a, b) => b.y - a.y || a.x - b.x || a.id - b.id);
  const gap = 3;

  for (const z of ordered) {
    const hw = z.w / 2;
    const hh = z.h / 2;
    const make = (cx: number, cy: number): LabelRect => ({
      left: cx - hw, right: cx + hw, top: cy - hh, bottom: cy + hh,
    });

    const base = make(z.x, z.y);
    if (fitsBounds(base, bounds) && !overlapsAny(base, placed)) {
      placed.push(base);
      result.set(z.id, { x: z.x, y: z.y, rect: base });
      continue;
    }

    const stepX = z.w + gap;
    const stepY = z.h + gap;
    const candidates: [number, number][] = [
      [z.x, z.y - stepY],
      [z.x, z.y + stepY],
      [z.x + stepX * 0.65, z.y],
      [z.x - stepX * 0.65, z.y],
      [z.x + stepX * 0.65, z.y - stepY],
      [z.x - stepX * 0.65, z.y - stepY],
      [z.x + stepX * 0.65, z.y + stepY],
      [z.x - stepX * 0.65, z.y + stepY],
      [z.x, z.y - stepY * 2],
      [z.x, z.y + stepY * 2],
      [z.x + stepX, z.y - stepY],
      [z.x - stepX, z.y - stepY],
      [z.x + stepX, z.y + stepY],
      [z.x - stepX, z.y + stepY],
    ];

    let best: { cx: number; cy: number; rect: LabelRect; dist: number } | null = null;
    for (const [cx, cy] of candidates) {
      const dist = Math.hypot(cx - z.x, cy - z.y);
      if (dist > 72) continue;
      const rect = make(cx, cy);
      if (!fitsBounds(rect, bounds) || overlapsAny(rect, placed)) continue;
      if (!best || dist < best.dist) best = { cx, cy, rect, dist };
    }
    if (best) {
      placed.push(best.rect);
      result.set(z.id, { x: best.cx, y: best.cy, rect: best.rect });
    }
  }
  return result;
}

/**
 * 兵牌主布局：同型号堆叠 ×N -> 同阵营近距并排编组条 -> 紧致零飞天防重叠放置。
 */
export function layoutBadgeGroups<T>(
  candidates: readonly BadgeCandidate<T>[],
  bounds: LayoutBounds,
): PlacedGroup<T>[] {
  const maxCols = bounds.maxCols ?? 4;
  const maxRows = bounds.maxRows ?? 2;
  const maxCellsPerStrip = maxCols * maxRows;
  const maxLeash = bounds.maxLeash ?? 68;

  const sorted = [...candidates].sort(
    (a, b) => b.priority - a.priority || b.tieBreaker - a.tieBreaker || a.id - b.id,
  );

  // 1. 同型号近距合并成 ×N 单元格
  const stacks: StackCell<T>[] = [];
  const byStack = new Map<string, StackCell<T>[]>();
  for (const c of sorted) {
    if (c.stackKey && c.priority <= 1) {
      const bucket = byStack.get(c.stackKey);
      let hit: StackCell<T> | null = null;
      if (bucket) {
        for (const existing of bucket) {
          const r = Math.max(c.stackRadius, existing.lead.stackRadius);
          if (Math.hypot(c.anchorX - existing.anchorX, c.anchorY - existing.anchorY) <= r) {
            hit = existing;
            break;
          }
        }
      }
      if (hit) {
        const n = hit.members.length;
        hit.anchorX = (hit.anchorX * n + c.anchorX) / (n + 1);
        hit.anchorY = (hit.anchorY * n + c.anchorY) / (n + 1);
        hit.members.push(c.item);
        hit.memberIds.push(c.id);
        hit.totalTie += Math.max(0, c.tieBreaker);
        continue;
      }
      const created: StackCell<T> = {
        lead: c,
        members: [c.item],
        memberIds: [c.id],
        anchorX: c.anchorX,
        anchorY: c.anchorY,
        totalTie: Math.max(0, c.tieBreaker),
        extraCount: 0,
      };
      stacks.push(created);
      if (bucket) bucket.push(created);
      else byStack.set(c.stackKey, [created]);
    } else {
      stacks.push({
        lead: c,
        members: [c.item],
        memberIds: [c.id],
        anchorX: c.anchorX,
        anchorY: c.anchorY,
        totalTie: Math.max(0, c.tieBreaker),
        extraCount: 0,
      });
    }
  }

  // 2. 同阵营近距多兵种打包为紧凑并排编组条（同屏距离 <= groupRadius）
  const rawGroups: RawGroup<T>[] = [];
  const byGroup = new Map<string, RawGroup<T>[]>();
  for (const cell of stacks) {
    const gk = cell.lead.groupKey;
    if (gk && cell.lead.groupRadius > 0 && cell.lead.priority <= 1) {
      const bucket = byGroup.get(gk);
      let host: RawGroup<T> | null = null;
      let bestDist = Infinity;
      if (bucket) {
        for (const g of bucket) {
          const d = Math.hypot(cell.anchorX - g.anchorX, cell.anchorY - g.anchorY);
          if (d <= cell.lead.groupRadius && d < bestDist) {
            bestDist = d;
            host = g;
          }
        }
      }
      if (host) {
        const n = host.cells.length;
        host.anchorX = (host.anchorX * n + cell.anchorX) / (n + 1);
        host.anchorY = (host.anchorY * n + cell.anchorY) / (n + 1);
        host.totalTie += cell.totalTie;
        host.cells.push(cell);
        continue;
      }
      const created: RawGroup<T> = {
        groupKey: gk,
        priority: cell.lead.priority,
        totalTie: cell.totalTie,
        cells: [cell],
        anchorX: cell.anchorX,
        anchorY: cell.anchorY,
      };
      rawGroups.push(created);
      if (bucket) bucket.push(created);
      else byGroup.set(gk, [created]);
    } else {
      rawGroups.push({
        groupKey: null,
        priority: cell.lead.priority,
        totalTie: cell.totalTie,
        cells: [cell],
        anchorX: cell.anchorX,
        anchorY: cell.anchorY,
      });
    }
  }

  rawGroups.sort((a, b) => b.priority - a.priority || b.totalTie - a.totalTie || a.cells[0].lead.id - b.cells[0].lead.id);

  // 3. 计算每个编组条的紧凑网格尺寸，并仅在紧致半径内防重叠放置（绝不飞天）
  const placed: PlacedGroup<T>[] = [];
  const cellGap = 2;
  const stripPad = 3;
  const groupGap = 4;

  for (const g of rawGroups) {
    g.cells.sort((a, b) => b.totalTie - a.totalTie || b.members.length - a.members.length || a.lead.id - b.lead.id);
    const isDocked = g.cells.length > 1;
    let visibleCells = g.cells;
    if (isDocked && g.cells.length > maxCellsPerStrip) {
      visibleCells = g.cells.slice(0, maxCellsPerStrip);
      const last = visibleCells[visibleCells.length - 1];
      let overflowUnits = 0;
      for (let i = maxCellsPerStrip; i < g.cells.length; i++) {
        overflowUnits += g.cells[i].members.length;
      }
      last.extraCount += overflowUnits;
    }

    const cols = isDocked ? Math.min(maxCols, visibleCells.length) : 1;
    const rows = isDocked ? Math.ceil(visibleCells.length / cols) : 1;
    const cw = isDocked ? Math.max(...visibleCells.map(c => c.lead.cellW)) : visibleCells[0].lead.soloW;
    const ch = isDocked ? Math.max(...visibleCells.map(c => c.lead.cellH)) : visibleCells[0].lead.soloH;
    const boxW = isDocked ? cols * cw + (cols - 1) * cellGap + stripPad * 2 : cw;
    const boxH = isDocked ? rows * ch + (rows - 1) * cellGap + stripPad * 2 : ch;

    const ax = Math.round(g.anchorX);
    const ay = Math.round(g.anchorY);
    const makeBox = (cx: number, bottomY: number): LabelRect => ({
      left: Math.round(cx - boxW / 2),
      right: Math.round(cx + boxW / 2),
      top: Math.round(bottomY - boxH),
      bottom: Math.round(bottomY),
    });

    const finalize = (rect: LabelRect): PlacedGroup<T> => {
      const cells: PlacedCell<T>[] = [];
      if (!isDocked) {
        const c = visibleCells[0];
        const cx = Math.round((rect.left + rect.right) / 2);
        const cy = rect.bottom;
        cells.push({
          ...rect,
          id: c.lead.id,
          item: c.lead.item,
          members: c.members,
          memberIds: c.memberIds,
          x: cx,
          y: cy,
          w: cw,
          h: ch,
          extraCount: c.extraCount,
        });
      } else {
        visibleCells.forEach((c, idx) => {
          const row = Math.floor(idx / cols);
          const col = idx % cols;
          const rowCount = row === rows - 1 ? visibleCells.length - row * cols : cols;
          const rowW = rowCount * cw + (rowCount - 1) * cellGap;
          const rowLeft = rect.left + (boxW - rowW) / 2;
          const left = Math.round(rowLeft + col * (cw + cellGap));
          const top = Math.round(rect.top + stripPad + row * (ch + cellGap));
          cells.push({
            left,
            top,
            right: left + Math.round(cw),
            bottom: top + Math.round(ch),
            id: c.lead.id,
            item: c.lead.item,
            members: c.members,
            memberIds: c.memberIds,
            x: Math.round(left + cw / 2),
            y: top + Math.round(ch),
            w: cw,
            h: ch,
            extraCount: c.extraCount,
          });
        });
      }
      const stemX = Math.round((rect.left + rect.right) / 2);
      const stemY = rect.bottom;
      return {
        ...rect,
        groupKey: g.groupKey,
        cells,
        anchorX: ax,
        anchorY: ay,
        stemX,
        stemY,
        displaced: Math.hypot(stemX - ax, stemY - ay) > 8,
        isDockedStrip: isDocked,
      };
    };

    const baseRect = makeBox(ax, ay);
    const blocker = fitsBounds(baseRect, bounds) ? overlapsAny(baseRect, placed) : null;
    if (fitsBounds(baseRect, bounds) && !blocker) {
      placed.push(finalize(baseRect));
      continue;
    }

    // 紧致候选槽位：优先贴边水平并排，其次上下 1 档，严控最大偏移 <= maxLeash
    const slots: [number, number][] = [];
    const preferRight = !blocker || ax >= (blocker.left + blocker.right) / 2;
    const dirs = preferRight ? [1, -1] : [-1, 1];
    if (blocker) {
      const rightX = blocker.right + boxW / 2 + groupGap;
      const leftX = blocker.left - boxW / 2 - groupGap;
      const aboveY = blocker.top - groupGap;
      const belowY = blocker.bottom + boxH + groupGap;
      if (preferRight) slots.push([rightX, ay], [leftX, ay], [rightX, blocker.bottom], [leftX, blocker.bottom]);
      else slots.push([leftX, ay], [rightX, ay], [leftX, blocker.bottom], [rightX, blocker.bottom]);
      slots.push([ax, aboveY], [ax, belowY], [rightX, aboveY], [leftX, aboveY], [rightX, belowY], [leftX, belowY]);
    }
    const sx = boxW * 0.65 + groupGap;
    const sy = boxH + groupGap;
    for (const d of dirs) slots.push([ax + d * sx, ay]);
    slots.push([ax, ay - sy], [ax, ay + sy]);
    for (const d of dirs) slots.push([ax + d * sx, ay - sy], [ax + d * sx, ay + sy]);

    let best: { rect: LabelRect; score: number } | null = null;
    for (const [cx, cy] of slots) {
      const dist = Math.hypot(cx - ax, cy - ay);
      if (dist > maxLeash) continue;
      const rect = makeBox(cx, cy);
      if (!fitsBounds(rect, bounds) || overlapsAny(rect, placed)) continue;
      const score = Math.abs(cx - ax) * 0.85 + Math.abs(cy - ay) * 1.15;
      if (!best || score < best.score) best = { rect, score };
    }

    if (best) {
      placed.push(finalize(best.rect));
    } else if (g.priority >= 2 && fitsBounds(baseRect, bounds)) {
      // 选中/悬停单位永远强制显示在原位
      placed.push(finalize(baseRect));
    } else if (placed.length) {
      // 仅在极端拥挤下才并入最近的同阵营编组角标
      let nearest: PlacedGroup<T> | null = null;
      let bestDist = 96;
      for (const p of placed) {
        if (g.groupKey && p.groupKey && p.groupKey !== g.groupKey) continue;
        const d = Math.hypot(p.anchorX - ax, p.anchorY - ay);
        if (d < bestDist) { bestDist = d; nearest = p; }
      }
      if (nearest && nearest.cells.length) {
        const extra = visibleCells.reduce((s, c) => s + c.members.length + c.extraCount, 0);
        nearest.cells[nearest.cells.length - 1].extraCount += extra;
      }
    }
  }

  return placed;
}
