import { describe, expect, it } from "vitest";

import { layoutBadgeGroups, layoutZoneTags, rectsIntersect, type BadgeCandidate } from "../src/replay/label-layout";

function makeBadge(overrides: Partial<BadgeCandidate<string>> & { id: number; item: string }): BadgeCandidate<string> {
  return {
    stackKey: null,
    stackRadius: 48,
    groupKey: null,
    groupRadius: 72,
    priority: 1,
    tieBreaker: 100,
    anchorX: 400,
    anchorY: 300,
    cellW: 44,
    cellH: 34,
    soloW: 44,
    soloH: 34,
    ...overrides,
  };
}

describe("兵牌合并并排编组条与目标区防重叠", () => {
  const bounds = { width: 1000, height: 700, reserved: [] };

  it("同阵营同型号近距单位合并为 ×N，不同兵种肩并肩拼成紧凑编组条，无飞天长引线", () => {
    const groups = layoutBadgeGroups([
      makeBadge({ id: 1, item: "T-90M #1", stackKey: "alpha:201", groupKey: "alpha:ground", tieBreaker: 340, anchorX: 400, anchorY: 300 }),
      makeBadge({ id: 2, item: "T-90M #2", stackKey: "alpha:201", groupKey: "alpha:ground", tieBreaker: 340, anchorX: 412, anchorY: 304 }),
      makeBadge({ id: 3, item: "BMP-3", stackKey: "alpha:202", groupKey: "alpha:ground", tieBreaker: 150, anchorX: 425, anchorY: 302 }),
      makeBadge({ id: 4, item: "VDV", stackKey: "alpha:101", groupKey: "alpha:ground", tieBreaker: 70, anchorX: 392, anchorY: 310 }),
    ], bounds);

    expect(groups).toHaveLength(1);
    const strip = groups[0];
    expect(strip.isDockedStrip).toBe(true);
    expect(strip.cells).toHaveLength(3);
    expect(strip.cells[0].members).toHaveLength(2); // T-90M ×2 居首
    expect(strip.cells[1].id).toBe(3); // BMP-3 并排第二
    expect(strip.cells[2].id).toBe(4); // VDV 并排第三
    // 三个单元横向并排互不重叠
    for (let i = 0; i < strip.cells.length; i++) {
      for (let j = i + 1; j < strip.cells.length; j++) {
        expect(rectsIntersect(strip.cells[i], strip.cells[j])).toBe(false);
      }
    }
    // 紧贴原锚点，绝不飞天
    expect(Math.hypot(strip.stemX - strip.anchorX, strip.stemY - strip.anchorY)).toBeLessThan(15);
  });

  it("敌我同点贴脸交火分为两个独立编组条，紧致错位且互不重叠", () => {
    const groups = layoutBadgeGroups([
      makeBadge({ id: 1, item: "M1A2", stackKey: "alpha:201", groupKey: "alpha:ground", tieBreaker: 350, anchorX: 400, anchorY: 300 }),
      makeBadge({ id: 2, item: "Bradley", stackKey: "alpha:202", groupKey: "alpha:ground", tieBreaker: 150, anchorX: 406, anchorY: 300 }),
      makeBadge({ id: 3, item: "T-90M", stackKey: "bravo:301", groupKey: "bravo:ground", tieBreaker: 340, anchorX: 402, anchorY: 302 }),
      makeBadge({ id: 4, item: "BMP-3", stackKey: "bravo:302", groupKey: "bravo:ground", tieBreaker: 140, anchorX: 398, anchorY: 304 }),
    ], bounds);

    expect(groups).toHaveLength(2);
    expect(rectsIntersect(groups[0], groups[1])).toBe(false);
    for (const g of groups) {
      expect(Math.hypot(g.stemX - g.anchorX, g.stemY - g.anchorY)).toBeLessThanOrEqual(68);
    }
  });

  it("选中单位永远不被合并入条、保持最高优先级原位显示", () => {
    const groups = layoutBadgeGroups([
      makeBadge({ id: 1, item: "Selected", stackKey: null, groupKey: null, priority: 3, soloW: 140, soloH: 64, anchorX: 400, anchorY: 300 }),
      makeBadge({ id: 2, item: "Ally 1", stackKey: "alpha:101", groupKey: "alpha:ground", anchorX: 404, anchorY: 300 }),
      makeBadge({ id: 3, item: "Ally 2", stackKey: "alpha:101", groupKey: "alpha:ground", anchorX: 408, anchorY: 300 }),
    ], bounds);
    expect(groups).toHaveLength(2);
    const sel = groups.find(g => g.cells[0].id === 1)!;
    expect(sel.isDockedStrip).toBe(false);
    expect(sel.displaced).toBe(false);
    expect(rectsIntersect(groups[0], groups[1])).toBe(false);
  });

  it("低俯仰角下多个目标区标签自动错位防压叠", () => {
    const placed = layoutZoneTags([
      { id: 0, x: 500, y: 360, w: 56, h: 18 },
      { id: 1, x: 506, y: 362, w: 56, h: 18 },
      { id: 2, x: 512, y: 358, w: 62, h: 18 },
      { id: 3, x: 496, y: 364, w: 62, h: 18 },
    ], bounds);
    expect(placed.size).toBe(4);
    const rects = [...placed.values()].map(v => v.rect);
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        expect(rectsIntersect(rects[i], rects[j])).toBe(false);
      }
    }
  });
});
