import { describe, expect, it } from "vitest";

import { detectVisionAnomalies } from "../src/analysis/visibility";
import { computeVisionGrid, type VisionGridSpec } from "../src/replay/vision-overlay";
import { prepareScene, type SceneFile } from "../src/replay/scene";

function makeGrid(size: number, ridge = false): VisionGridSpec {
  const heights = new Float32Array(size * size);
  const forests = new Uint8Array(size * size);
  if (ridge) {
    const mid = Math.floor(size / 2);
    for (let z = 0; z < size; z++) {
      for (let x = mid - 1; x <= mid + 1; x++) heights[z * size + x] = 80;
    }
  }
  return { size, bounds: { xmin: 0, xmax: 4000, zmin: 0, zmax: 4000 }, heights, forests };
}

describe("3D 阵营视野覆盖层网格与反外挂盲射异常扫描", () => {
  it("平地照亮光学半径内网格，山脊阻断地面单位视野而空中无人机可越岭观察", () => {
    const size = 64;
    const flat = makeGrid(size, false);
    const outFlat = new Uint8Array(size * size * 4);
    computeVisionGrid(flat, [
      { team: "alpha", x: 1000, y: 3, z: 2000, groundOptics: 1800, radarRange: 0, air: false },
    ], outFlat);
    const targetIdx = (32 * size + 38) * 4;
    expect(outFlat[targetIdx]).toBeGreaterThan(80);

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
