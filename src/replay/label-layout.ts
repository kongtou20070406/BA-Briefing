// 兵牌防重叠布局算法：
// 1. 同玩家、同型号且屏幕距离过近的非选中单位自动合并成堆叠兵牌（×N）；
// 2. 不同兵种或敌我近距重叠的兵牌按优先级自动水平并排 / 上下错位展开，并保留原锚点用于绘制细引导线；
// 3. 极端缩远塞满周边槽位时，不静默丢弃，而是把溢出数挂到最近兵牌的 +N 角标上。

export interface LabelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BadgeCandidate<T> {
  id: number;
  item: T;
  /** 合并键（通常为 `${player}:${unitProto}`）；为空或被选中/悬停时不参与合并。 */
  mergeKey: string | null;
  mergeRadius: number;
  priority: number;
  tieBreaker: number;
  anchorX: number;
  anchorY: number;
  halfW: number;
  height: number;
  /** 碰撞盒轻微内收，让紧密相邻的标签不误判冲突。 */
  insetX?: number;
}

export interface PlacedBadge<T> extends LabelRect {
  id: number;
  item: T;
  members: T[];
  memberIds: number[];
  anchorX: number;
  anchorY: number;
  x: number;
  y: number;
  halfW: number;
  height: number;
  displaced: boolean;
  overflowCount: number;
}

export interface LayoutBounds {
  width: number;
  height: number;
  reserved: readonly LabelRect[];
}

export function rectsIntersect(a: LabelRect, b: LabelRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function makeRect(x: number, y: number, halfW: number, height: number): LabelRect {
  return { left: x - halfW, right: x + halfW, top: y - height, bottom: y };
}

function fitsBounds(rect: LabelRect, bounds: LayoutBounds): boolean {
  if (rect.left < 0 || rect.right > bounds.width || rect.top < 0 || rect.bottom > bounds.height) return false;
  for (const r of bounds.reserved) {
    if (rectsIntersect(rect, r)) return false;
  }
  return true;
}

function overlapsPlaced(rect: LabelRect, insetX: number, placed: readonly PlacedBadge<unknown>[]): PlacedBadge<unknown> | null {
  const probe: LabelRect = {
    left: rect.left + insetX,
    right: rect.right - insetX,
    top: rect.top,
    bottom: rect.bottom,
  };
  for (const other of placed) {
    if (rectsIntersect(probe, other)) return other;
  }
  return null;
}

interface MergedCluster<T> {
  lead: BadgeCandidate<T>;
  members: T[];
  memberIds: number[];
  anchorX: number;
  anchorY: number;
}

/** 将候选兵牌执行“同类近距合并 + 异类并排错位 + 极端密集 +N 汇总”。 */
export function layoutBadges<T>(candidates: readonly BadgeCandidate<T>[], bounds: LayoutBounds): PlacedBadge<T>[] {
  const sorted = [...candidates].sort(
    (a, b) => b.priority - a.priority || b.tieBreaker - a.tieBreaker || a.id - b.id,
  );

  // 第一步：同玩家同型号且距离极近的非高优兵牌合并为 ×N 堆叠
  const clusters: MergedCluster<T>[] = [];
  const byKey = new Map<string, MergedCluster<T>[]>();
  for (const c of sorted) {
    if (c.mergeKey && c.priority <= 1) {
      const bucket = byKey.get(c.mergeKey);
      let merged: MergedCluster<T> | null = null;
      if (bucket) {
        for (const existing of bucket) {
          const r = Math.max(c.mergeRadius, existing.lead.mergeRadius);
          if (Math.hypot(c.anchorX - existing.anchorX, c.anchorY - existing.anchorY) <= r) {
            merged = existing;
            break;
          }
        }
      }
      if (merged) {
        const n = merged.members.length;
        merged.anchorX = (merged.anchorX * n + c.anchorX) / (n + 1);
        merged.anchorY = (merged.anchorY * n + c.anchorY) / (n + 1);
        merged.members.push(c.item);
        merged.memberIds.push(c.id);
        continue;
      }
      const created: MergedCluster<T> = {
        lead: c,
        members: [c.item],
        memberIds: [c.id],
        anchorX: c.anchorX,
        anchorY: c.anchorY,
      };
      clusters.push(created);
      if (bucket) bucket.push(created);
      else byKey.set(c.mergeKey, [created]);
    } else {
      clusters.push({
        lead: c,
        members: [c.item],
        memberIds: [c.id],
        anchorX: c.anchorX,
        anchorY: c.anchorY,
      });
    }
  }

  // 第二步：优先原位，发生重叠时优先水平并排、其次上下阶梯错位
  const placed: PlacedBadge<T>[] = [];
  const gapX = 4;
  const gapY = 4;

  for (const cluster of clusters) {
    const c = cluster.lead;
    const ax = Math.round(cluster.anchorX);
    const ay = Math.round(cluster.anchorY);
    const insetX = c.insetX ?? 0;
    const w = c.halfW * 2;
    const h = c.height;
    const baseRect = makeRect(ax, ay, c.halfW, h);

    // 1. 先尝试原位
    const blocker = fitsBounds(baseRect, bounds) ? overlapsPlaced(baseRect, insetX, placed) : null;
    if (fitsBounds(baseRect, bounds) && !blocker) {
      placed.push({
        ...baseRect,
        id: c.id,
        item: c.item,
        members: cluster.members,
        memberIds: cluster.memberIds,
        anchorX: ax,
        anchorY: ay,
        x: ax,
        y: ay,
        halfW: c.halfW,
        height: h,
        displaced: false,
        overflowCount: 0,
      });
      continue;
    }

    // 2. 构造周边候选槽位：优先紧贴冲突者的左右并排，再尝试标准水平并排与上下错行
    const slots: [number, number][] = [];
    const preferRight = !blocker || ax >= blocker.x;
    const dirOrder = preferRight ? [1, -1] : [-1, 1];

    if (blocker) {
      const rightX = Math.round(blocker.right + c.halfW + gapX);
      const leftX = Math.round(blocker.left - c.halfW - gapX);
      const aboveY = Math.round(blocker.top - gapY);
      const belowY = Math.round(blocker.bottom + h + gapY);
      if (preferRight) {
        slots.push([rightX, blocker.y], [leftX, blocker.y], [rightX, ay], [leftX, ay]);
      } else {
        slots.push([leftX, blocker.y], [rightX, blocker.y], [leftX, ay], [rightX, ay]);
      }
      slots.push([ax, aboveY], [blocker.x, aboveY], [ax, belowY], [blocker.x, belowY]);
    }

    const stepX = Math.round(w + gapX);
    const stepY = Math.round(h + gapY);
    for (const d of dirOrder) {
      slots.push([ax + d * stepX, ay]);
    }
    for (const d of dirOrder) {
      slots.push([ax + d * stepX * 2, ay]);
    }
    for (const row of [-1, 1, -2]) {
      const sy = ay + row * stepY;
      slots.push([ax, sy]);
      for (const d of dirOrder) {
        slots.push([ax + d * stepX, sy]);
        slots.push([ax + d * Math.round(stepX * 0.55), sy]);
      }
    }

    const maxLeash = Math.min(200, Math.max(120, Math.max(w, h) * 2.5));
    let best: { x: number; y: number; rect: LabelRect; score: number } | null = null;
    for (const [sx, sy] of slots) {
      const dist = Math.hypot(sx - ax, sy - ay);
      if (dist > maxLeash) continue;
      const rect = makeRect(sx, sy, c.halfW, h);
      if (!fitsBounds(rect, bounds)) continue;
      if (overlapsPlaced(rect, insetX, placed)) continue;
      // 同行并排略优先于纵向跳行（视觉更整齐）
      const score = Math.abs(sx - ax) * 0.85 + Math.abs(sy - ay) * 1.15;
      if (!best || score < best.score) {
        best = { x: sx, y: sy, rect, score };
      }
    }

    if (best) {
      placed.push({
        ...best.rect,
        id: c.id,
        item: c.item,
        members: cluster.members,
        memberIds: cluster.memberIds,
        anchorX: ax,
        anchorY: ay,
        x: best.x,
        y: best.y,
        halfW: c.halfW,
        height: h,
        displaced: Math.hypot(best.x - ax, best.y - ay) > 8,
        overflowCount: 0,
      });
    } else if (placed.length) {
      // 3. 极端密集兜底：把数量汇总到最近的已显示兵牌 +N 角标上
      let nearest: PlacedBadge<T> | null = null;
      let nearestDist = 110;
      for (const p of placed) {
        const d = Math.hypot(p.anchorX - ax, p.anchorY - ay);
        if (d < nearestDist) {
          nearestDist = d;
          nearest = p;
        }
      }
      if (nearest) nearest.overflowCount += cluster.members.length;
    }
  }

  return placed;
}
