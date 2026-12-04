import { describe, expect, it } from "vitest";

import { detectVisionAnomalies, hasLineOfSight } from "../src/analysis/visibility";
import { extractUnitStealthMap } from "../src/integrations/batrace";
import {
  computeVisionGrid,
  rasterizeBuildings,
  sampleOccluderHeight,
  type VisionGridSpec,
} from "../src/replay/vision-overlay";
import { prepareScene, type SceneFile } from "../src/replay/scene";

function makeGrid(size: number, ridge = false): VisionGridSpec {
  const heights = new Float32Array(size * size);
  const occluders = new Float32Array(size * size);
  const forests = new Uint8Array(size * size);
  const built = new Uint8Array(size * size);
  if (ridge) {
    const mid = Math.floor(size / 2);
    for (let z = 0; z < size; z++) {
      for (let x = mid - 1; x <= mid + 1; x++) {
        heights[z * size + x] = 80;
        occluders[z * size + x] = 80;
      }
    }
  }
  return { size, bounds: { xmin: 0, xmax: 4000, zmin: 0, zmax: 4000 }, heights, occluders, forests, built };
}

describe("3D 真实点亮视野（建筑/林地/地形 256×256 逐格射线）与反外挂盲射扫描", () => {
  it("实体建筑/机库与山脊阻断地面视野投下真实阴影，高空无人机越岭可见", () => {
    const size = 128;
    const flat = makeGrid(size, false);
    const outFlat = new Uint8Array(size * size * 4);
    computeVisionGrid(flat, [
      { team: "alpha", x: 1000, y: 3, z: 2000, groundOptics: 1800, radarRange: 0, air: false },
    ], outFlat);
    // 目标格 (x=2400, z=2000 -> gx=76, gz=64) 在空旷平地应落在敞开直视高档（>155）
    const targetIdx = (64 * size + 76) * 4;
    expect(outFlat[targetIdx]).toBeGreaterThan(155);

    // 林地格应落在中间隐蔽衰减档（0 < val <= 136），区别于敞开直视区与硬遮挡盲区
    const forested = makeGrid(size, false);
    for (let z = 60; z <= 68; z++) {
      for (let x = 74; x <= 78; x++) forested.forests[z * size + x] = 220;
    }
    const outForest = new Uint8Array(size * size * 4);
    computeVisionGrid(forested, [
      { team: "alpha", x: 1000, y: 3, z: 2000, groundOptics: 1800, radarRange: 0, air: false },
    ], outForest);
    expect(outForest[targetIdx]).toBeGreaterThan(20);
    expect(outForest[targetIdx]).toBeLessThanOrEqual(136);

    // 防空雷达单位应写入 A 通道雷达包络（独立于地面光学通道）
    const outRadar = new Uint8Array(size * size * 4);
    computeVisionGrid(flat, [
      { team: "alpha", x: 1000, y: 3, z: 2000, groundOptics: 1350, radarRange: 3000, air: false },
    ], outRadar);
    const farRadarIdx = (64 * size + 102) * 4; // ~2200m，超出地面光学但落在雷达范围内
    expect(outRadar[farRadarIdx]).toBe(0);
    expect(outRadar[farRadarIdx + 3]).toBeGreaterThan(150);

    // 在观察者与目标之间 (x=1700, z=2000) 放一栋 24m 高大型机库，必须投下阴影阻断地面视野
    const withHangar = makeGrid(size, false);
    rasterizeBuildings(withHangar, [
      { x: 1700, z: 2000, ux: 1, uz: 0, vx: 0, vz: 1, hx: 30, hz: 180, base: 0, top: 24 },
    ]);
    const outHangar = new Uint8Array(size * size * 4);
    computeVisionGrid(withHangar, [
      { team: "alpha", x: 1000, y: 3, z: 2000, groundOptics: 1800, radarRange: 0, air: false },
    ], outHangar);
    expect(outHangar[targetIdx]).toBe(0);
    // 同一建筑也必须在 hasLineOfSight 中阻断通视
    expect(hasLineOfSight(
      { height: () => 0, occluderHeight: (x, z) => sampleOccluderHeight(withHangar, x, z) },
      1000, 3, 2000, 2400, 3, 2000, false,
    )).toBe(false);

    // 竖起山脊后地面受阻、高空无人机可见
    const ridge = makeGrid(size, true);
    const outRidge = new Uint8Array(size * size * 4);
    computeVisionGrid(ridge, [
      { team: "alpha", x: 1000, y: 3, z: 2000, groundOptics: 1800, radarRange: 0, air: false },
    ], outRidge);
    expect(outRidge[targetIdx]).toBe(0);

    computeVisionGrid(ridge, [
      { team: "alpha", x: 1000, y: 350, z: 2000, groundOptics: 2400, radarRange: 0, air: true },
    ], outRidge);
    expect(outRidge[targetIdx]).toBeGreaterThan(120);
  });

  it("BATrace 隐蔽系数（<1 原始乘数）正确换算为隐蔽除数倍率", () => {
    const map = extractUnitStealthMap([
      { id: 1, name: "Airborne Recce", stealth: 0.4 },
      { id: 2, name: "Riflemen", stealth: 0.571 },
      { id: 3, name: "BTR-82", stealth: 1.0 },
    ]);
    expect(map.get(1)).toBeCloseTo(2.5, 2);
    expect(map.get(2)).toBeCloseTo(1.75, 2);
    expect(map.get(3)).toBe(1.0);
  });

  it("盲射异常检测能抓出无视野远程打击，同时不误报已点亮或开火暴露目标", () => {
    const file: SceneFile = {
      format: 1,
      match: 9999,
      client: "1.3.0.1",
      map: "RidgeTest",
      mapName: "山脊测试",
      duration: 200,
      winner: "alpha",
      players: [
        { id: 1, name: "Suspect", team: "alpha" },
        { id: 2, name: "Victim", team: "bravo" },
      ],
      units: [
        { id: 10, player: 1, unit: 100, kind: "artillery", name: "2S35", cost: 250, born: 0, death: null, end: 200, track: [0, 200, 0, 500, 200, 200, 0, 500] },
        { id: 20, player: 2, unit: 200, kind: "airDefense", name: "Patriot", cost: 320, born: 0, death: null, end: 200, track: [0, 3400, 0, 500, 200, 3400, 0, 500] },
        { id: 21, player: 2, unit: 201, kind: "tank", name: "M1A2", cost: 350, born: 0, death: null, end: 200, track: [0, 800, 0, 500, 200, 800, 0, 500] },
      ],
      missiles: [],
      shots: [
        [40, 10, 1, 21],
        [80, 10, 2, 0, 3410, 0, 510],
      ],
      ammo: {
        "1": { name: "152mm", kind: "shell", trajectory: 0, speed: 900, aoe: 10 },
        "2": { name: "152mm HE", kind: "indirect", trajectory: 20, speed: 400, aoe: 30 },
      },
      deaths: [],
      control: [],
      cameras: [{ player: 1, track: [78, 3400, 600, 500, 82, 3400, 600, 500] }],
    };

    const scene = prepareScene(file);
    const audit = detectVisionAnomalies(scene, { height: () => 0 });
    expect(audit.anomalies).toHaveLength(1);
    expect(audit.anomalies[0].targetId).toBe(20);
    expect(audit.anomalies[0].cameraNearTarget).toBe(true);
    expect(audit.anomalies[0].confidence).toBe("high");
    expect(audit.byPlayer[0]).toMatchObject({ playerId: 1, highCount: 1, totalCount: 1 });
  });
});
