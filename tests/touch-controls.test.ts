import { describe, expect, test } from "vitest";

import { computePinchStep, MAX_TILT, MIN_TILT } from "../src/replay/stage";

const point = (x: number, y = 0) => ({ x, y });

describe("computePinchStep", () => {
  test("spreading fingers zooms in around the current midpoint", () => {
    const step = computePinchStep(point(10, 10), point(40, 10), point(5, 12), point(45, 12));
    expect(step.zoomFactor).toBe(0.75);
    expect([step.midX, step.midY]).toEqual([25, 12]);
  });

  test("bringing fingers together zooms out", () => {
    const step = computePinchStep(point(0), point(30), point(5), point(25));
    expect(step.zoomFactor).toBe(1.5);
  });

  test("clamps a single step in both zoom directions", () => {
    expect(computePinchStep(point(0), point(4), point(0), point(40)).zoomFactor).toBe(0.5);
    expect(computePinchStep(point(0), point(40), point(0), point(4)).zoomFactor).toBe(2);
  });

  test.each([[0, 20], [20, 0], [0, 0], [3, 20], [20, 3]])(
    "keeps zoom unchanged at unsafe distances (%i, %i)", (previous, current) => {
      expect(computePinchStep(point(0), point(previous), point(0), point(current)).zoomFactor).toBe(1);
    },
  );

  test("right and downward movement decreases yaw and increases tilt", () => {
    const step = computePinchStep(point(0), point(40), point(5, 10), point(45, 10));
    expect(step.zoomFactor).toBe(1);
    expect(step.dYaw).toBeCloseTo(-0.03);
    expect(step.dTilt).toBeCloseTo(0.04);
  });

  test("left and upward movement increases yaw and decreases tilt", () => {
    const step = computePinchStep(point(5, 10), point(45, 10), point(0), point(40));
    expect(step.dYaw).toBeCloseTo(0.03);
    expect(step.dTilt).toBeCloseTo(-0.04);
  });

  test("allows low-pitch cinematic tilt down to ~3.4 degrees", () => {
    expect(MIN_TILT).toBeLessThanOrEqual(0.08);
    expect(MIN_TILT).toBeGreaterThan(0);
    expect(MAX_TILT).toBeLessThan(Math.PI / 2);
  });
});
