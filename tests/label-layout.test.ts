import { describe, expect, it } from "vitest";

import { layoutBadges, rectsIntersect, type BadgeCandidate } from "../src/replay/label-layout";

function makeBadge(overrides: Partial<BadgeCandidate<string>> & { id: number; item: string }): BadgeCandidate<string> {
  return {
    mergeKey: null,
    mergeRadius: 28,
    priority: 1,
    tieBreaker: 100,
    anchorX: 400,
    anchorY: 300,
    halfW: 36,
    height: 46,
    ...overrides,
  };
}

describe("兵牌智能防重叠布局（同类合并 + 异类并排）", () => {
  const bounds = { width: 1000, height: 700, reserved: [] };

  it("同玩家同型号近距单位自动合并为 ×N 堆叠兵牌，拉远后自动拆开", () => {
    const close = layoutBadges([
      makeBadge({ id: 1, item: "Riflemen A", mergeKey: "p1:101", anchorX: 400, anchorY: 300 }),
      makeBadge({ id: 2, item: "Riflemen B", mergeKey: "p1:101", anchorX: 412, anchorY: 305 }),
      makeBadge({ id: 3, item: "Riflemen C", mergeKey: "p1:101", anchorX: 405, anchorY: 294 }),
    ], bounds);
    expect(close).toHaveLength(1);
    expect(close[0].members).toHaveLength(3);
    expect(close[0].memberIds).toEqual([1, 2, 3]);

    const far = layoutBadges([
      makeBadge({ id: 1, item: "Riflemen A", mergeKey: "p1:101", anchorX: 300, anchorY: 300 }),
      makeBadge({ id: 2, item: "Riflemen B", mergeKey: "p1:101", anchorX: 460, anchorY: 300 }),
    ], bounds);
    expect(far).toHaveLength(2);
    expect(far.every(b => b.members.length === 1)).toBe(true);
  });

  it("不同兵种或敌我重叠时不会直接隐藏，而是并排错位且互不重叠、带引导线标记", () => {
    const placed = layoutBadges([
      makeBadge({ id: 1, item: "M1A2", mergeKey: "p1:201", tieBreaker: 350, anchorX: 400, anchorY: 300 }),
      makeBadge({ id: 2, item: "Bradley", mergeKey: "p1:202", tieBreaker: 150, anchorX: 404, anchorY: 300 }),
      makeBadge({ id: 3, item: "T-90M", mergeKey: "p2:301", tieBreaker: 340, anchorX: 396, anchorY: 300 }),
      makeBadge({ id: 4, item: "Infantry", mergeKey: "p1:101", tieBreaker: 60, anchorX: 400, anchorY: 304 }),
    ], bounds);

    expect(placed).toHaveLength(4);
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        expect(rectsIntersect(placed[i], placed[j])).toBe(false);
      }
    }
    expect(placed.some(b => b.displaced)).toBe(true);
    // 高价单位优先保原位
    const tank = placed.find(b => b.id === 1)!;
    expect(tank.displaced).toBe(false);
  });

  it("选中单位永远不被合并、且保持最高优先级原位显示", () => {
    const placed = layoutBadges([
      makeBadge({ id: 1, item: "Riflemen A", mergeKey: null, priority: 3, anchorX: 400, anchorY: 300 }),
      makeBadge({ id: 2, item: "Riflemen B", mergeKey: "p1:101", priority: 1, anchorX: 402, anchorY: 300 }),
      makeBadge({ id: 3, item: "Riflemen C", mergeKey: "p1:101", priority: 1, anchorX: 404, anchorY: 300 }),
    ], bounds);
    expect(placed).toHaveLength(2);
    const sel = placed.find(b => b.id === 1)!;
    const stack = placed.find(b => b.id === 2)!;
    expect(sel.displaced).toBe(false);
    expect(sel.members).toHaveLength(1);
    expect(stack.members).toHaveLength(2);
    expect(rectsIntersect(sel, stack)).toBe(false);
  });
});
