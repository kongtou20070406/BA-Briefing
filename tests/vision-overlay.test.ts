import { describe, expect, it } from "vitest";

import { detectVisionAnomalies, estimateTeamVisibility, forestOpticalIntegral, hasLineOfSight } from "../src/analysis/visibility";
import { extractUnitStealthMap } from "../src/integrations/batrace";
import { FOW_CONFIG, searchUnitSpecs, unitSpecById, worldUnitsFromMeters } from "../src/import/unit-specs";
import {
  computeVisionGrid,
  rasterizeBuildings,
  sampleOccluderHeight,
  type VisionGridSpec,
} from "../src/replay/vision-overlay";
import { isRadarActiveAt, prepareScene, type SceneFile } from "../src/replay/scene";
import { computeReliefTransform } from "../src/replay/terrain";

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

    // 林地浅层（约 35 wu 进林）应落在中间隐蔽衰减档（20 < val <= 136），林地深处（>95 wu）则被二次累积林冠完全遮断（0）
    const forested = makeGrid(size, false);
    for (let z = 60; z <= 68; z++) {
      for (let x = 75; x <= 80; x++) forested.forests[z * size + x] = 220;
    }
    const outForest = new Uint8Array(size * size * 4);
    computeVisionGrid(forested, [
      { team: "alpha", x: 1000, y: 3, z: 2000, groundOptics: 1800, radarRange: 0, air: false },
    ], outForest);
    expect(outForest[targetIdx]).toBeGreaterThan(20);
    expect(outForest[targetIdx]).toBeLessThanOrEqual(136);
    const deepForestIdx = (64 * size + 79) * 4;
    expect(outForest[deepForestIdx]).toBe(0);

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

  it("直升机低空贴地受林带与建筑遮挡，高空悬停可俯视越过中途森林与矮楼", () => {
    const size = 128;
    const grid = makeGrid(size, false);
    // 在观察者 (x=1000) 与目标 (x=2400) 之间布置 120 wu 宽的森林带 (gx=52..56 -> x=1625..1780)
    for (let z = 54; z <= 74; z++) {
      for (let x = 52; x <= 56; x++) grid.forests[z * size + x] = 240;
    }
    const targetIdx = (64 * size + 76) * 4;

    // 低飞直升机 (AGL = 16 wu) 视线贴树冠穿林，被深林耗尽光学预算
    const outLow = new Uint8Array(size * size * 4);
    const radLow = new Uint8Array(size * size * 4);
    computeVisionGrid(grid, [
      { team: "alpha", x: 1000, y: 16, z: 2000, groundOptics: 1600, radarRange: 0, air: true, selected: true },
    ], outLow, undefined, radLow);

    // 高飞直升机 (AGL = 62 wu) 大俯角越过中途 15 wu 林冠层，清楚看到林后空地目标
    const outHigh = new Uint8Array(size * size * 4);
    const radHigh = new Uint8Array(size * size * 4);
    computeVisionGrid(grid, [
      { team: "alpha", x: 1000, y: 62, z: 2000, groundOptics: 1600, radarRange: 0, air: true, selected: true },
    ], outHigh, undefined, radHigh);

    expect(outLow[targetIdx]).toBe(0);
    expect(outHigh[targetIdx]).toBeGreaterThan(150);
    // 选中单位双线：敞开外线 (B) 覆盖远距，隐蔽内线 (A) 仅覆盖 <= 50% 预算内
    const nearIdx = (64 * size + 46) * 4; // ~440 wu
    expect(outHigh[nearIdx + 2]).toBeGreaterThan(150);
    expect(outHigh[nearIdx + 3]).toBeGreaterThan(150);
    expect(outHigh[targetIdx + 3]).toBe(0);
    // 闭式森林积分验证：林缘前 21 wu 近似 1x，深林 75 wu 超过 1100 wu 消耗
    expect(forestOpticalIntegral(20)).toBe(20);
    expect(forestOpticalIntegral(75)).toBeGreaterThan(1100);
  });

  it("双阵营防空雷达在独立通道 R/G 中完全分离，不互相串色", () => {
    const size = 128;
    const flat = makeGrid(size, false);
    const optOut = new Uint8Array(size * size * 4);
    const radOut = new Uint8Array(size * size * 4);
    computeVisionGrid(flat, [
      { team: "alpha", x: 900, y: 3, z: 2000, groundOptics: 700, radarRange: 1800, air: false },
      { team: "bravo", x: 3100, y: 3, z: 2000, groundOptics: 700, radarRange: 1800, air: false },
    ], optOut, undefined, radOut);

    const alphaOnlyIdx = (64 * size + 16) * 4; // x≈500, 仅 Alpha 雷达覆盖
    const bravoOnlyIdx = (64 * size + 112) * 4; // x≈3500, 仅 Bravo 雷达覆盖
    const overlapIdx = (64 * size + 64) * 4; // x=2000, 双方雷达重叠

    expect(radOut[alphaOnlyIdx]).toBeGreaterThan(150);
    expect(radOut[alphaOnlyIdx + 1]).toBe(0);
    expect(radOut[bravoOnlyIdx]).toBe(0);
    expect(radOut[bravoOnlyIdx + 1]).toBeGreaterThan(150);
    expect(radOut[overlapIdx]).toBeGreaterThan(150);
    expect(radOut[overlapIdx + 1]).toBeGreaterThan(150);
  });

  it("内置全兵种游戏参数表提供精确 1.3.0 三档光学、隐蔽、防空雷达与 1 wu = 2 UI m 换算", () => {
    expect(FOW_CONFIG.worldToDisplayScale).toBe(2);
    expect(FOW_CONFIG.forest.heightWu).toBe(15);
    const termit = unitSpecById(632);
    expect(termit?.name).toBe("MDP-01 Termit");
    expect(termit?.stealth).toBe(2.5);
    expect(worldUnitsFromMeters(termit!.opticsGround)).toBe(1000);

    const patriot = unitSpecById(163);
    expect(patriot?.isAirDefenseRadar).toBe(true);
    expect(patriot?.opticsGround).toBe(1000);
    expect(patriot?.opticsHighAlt).toBe(4000);
    expect(patriot?.radarHighAlt).toBe(8000);

    // 真实无雷达载具（BMPT Terminator / Derivatsiya / AH-64D Longbow）绝不误标防空雷达；M6 Linebacker 保留可选雷达支持
    expect(unitSpecById(240)?.isAirDefenseRadar).toBe(false);
    expect(unitSpecById(211)?.isAirDefenseRadar).toBe(false);
    expect(unitSpecById(8)?.isAirDefenseRadar).toBe(false);
    expect(unitSpecById(27)?.isAirDefenseRadar).toBe(true);

    const snipers = searchUnitSpecs("Sniper", 5);
    expect(snipers.length).toBeGreaterThan(0);
    expect(snipers[0].stealth).toBeGreaterThanOrEqual(2.5);
  });

  it("防空雷达开关实时控制对空视野：关机仅被动光学、开机倍增高/低空视距、对地光学始终不变", () => {
    const file: SceneFile = {
      format: 1,
      match: 8888,
      client: "1.3.0.1",
      map: "RadarTest",
      mapName: "雷达开关测试",
      duration: 200,
      winner: null,
      players: [
        { id: 1, name: "AA", team: "alpha" },
        { id: 2, name: "Air", team: "bravo" },
      ],
      units: [
        // S-400 (uid=227): Ground=1000m (500wu), Low=4000m (2000wu), High OFF=4000m (2000wu) -> ON=8000m (4000wu)
        {
          id: 100, player: 1, unit: 227, kind: "airDefense", name: "S-400 Triumph", cost: 300,
          born: 0, end: 200, death: null, track: [0, 0, 0, 0, 200, 0, 0, 0],
          radar: [50, 1, 110, 0],
        },
        // Pantsir S1 (uid=12): Ground=1200m (600wu), Low OFF=3200m (1600wu) -> ON=4000m (2000wu)
        {
          id: 101, player: 1, unit: 12, kind: "airDefense", name: "Pantsir S1", cost: 170,
          born: 0, end: 200, death: null, track: [0, 0, 0, 2000, 200, 0, 0, 2000],
          radar: [60, 1, 120, 0],
        },
        // 高空战机（AGL=400 wu），距 S-400 3200 wu（6400 UI m）：雷达关时超出 4000m 不可见，雷达开时落在 8000m 内可见
        {
          id: 200, player: 2, unit: 169, kind: "jet", type: 16, name: "Su-35S", cost: 155,
          born: 0, end: 200, death: null, track: [0, 3200, 400, 0, 200, 3200, 400, 0],
        },
        // 低空直升机（AGL=40 wu），距 Pantsir 1850 wu（3700 UI m，远于 S-400 2650 wu）：Pantsir 雷达关时超出 3200m 不可见，开机后 4000m 内可见
        {
          id: 201, player: 2, unit: 17, kind: "helicopter", type: 8, name: "CH-47", cost: 110,
          born: 0, end: 200, death: null, track: [0, 1850, 40, 2000, 200, 1850, 40, 2000],
        },
        // 地面坦克，距 S-400 750 wu（1500 UI m，远于 Pantsir 2100 wu）：无论雷达开关均超出 S-400 1000m 对地光学，不可见
        {
          id: 202, player: 2, unit: 9, kind: "tank", type: 4, name: "T-72B", cost: 130,
          born: 0, end: 200, death: null, track: [0, 750, 0, 0, 200, 750, 0, 0],
        },
      ],
      missiles: [],
      shots: [],
      ammo: {},
      deaths: [],
      control: [],
      hasRadarTelemetry: true,
    };

    const scene = prepareScene(file);
    const flat = { height: () => 0, forestAt: () => 0 };
    const s400 = scene.byId.get(100)!;
    const pantsir = scene.byId.get(101)!;

    // 出生默认关闭（RadarAbilityComponent isActive=false）
    expect(isRadarActiveAt(s400, true, 20, true)).toBe(false);
    expect(isRadarActiveAt(s400, true, 75, true)).toBe(true);
    expect(isRadarActiveAt(s400, true, 130, true)).toBe(false);
    expect(isRadarActiveAt(pantsir, true, 40, true)).toBe(false);
    expect(isRadarActiveAt(pantsir, true, 80, true)).toBe(true);

    // t=20：双方防空雷达均关 -> 高空战机、低空直升机、地面坦克均不可见
    const visOff = estimateTeamVisibility(scene, flat, "alpha", 20);
    expect(visOff.get(200)?.state).toBe("hidden");
    expect(visOff.get(201)?.state).toBe("hidden");
    expect(visOff.get(202)?.state).toBe("hidden");

    // t=80：S-400 与 Pantsir 雷达均开 -> 高空战机被 S-400 点亮、直升机被 Pantsir 点亮、地面坦克仍不可见（雷达不增对地光学）
    const visOn = estimateTeamVisibility(scene, flat, "alpha", 80);
    expect(visOn.get(200)?.state).toBe("spotted");
    expect(visOn.get(200)?.spotterId).toBe(100);
    expect(visOn.get(201)?.state).toBe("spotted");
    expect(visOn.get(201)?.spotterId).toBe(101);
    expect(visOn.get(202)?.state).toBe("hidden");

    // t=140：雷达再次关闭 -> 高空战机与低空直升机重新脱锁隐藏
    const visOffAgain = estimateTeamVisibility(scene, flat, "alpha", 140);
    expect(visOffAgain.get(200)?.state).toBe("hidden");
    expect(visOffAgain.get(201)?.state).toBe("hidden");
  });

  it("默认 1.0× 保持真实原生高程，手动调高倍率（如 2.0×）时平滑放大并软膝约束边角孤峰", () => {
    // 构造 90% 交战区高差 18m（100..118m）+ 5% 边角孤峰至 180m 的典型战场地貌
    const samples = new Float32Array(2000);
    for (let i = 0; i < 1900; i++) samples[i] = 100 + (i / 1900) * 18;
    for (let i = 1900; i < 2000; i++) samples[i] = 118 + ((i - 1900) / 100) * 62;
    // 默认 1.0× 严格恒等映射（零山体鼓包畸变）
    const native = computeReliefTransform(samples, 1.0);
    expect(native.scale).toBe(1);
    expect(native.mapY(100)).toBe(100);
    expect(native.mapY(118)).toBe(118);
    expect(native.mapY(140)).toBe(140);
    expect(native.mapY(180)).toBe(180);
    // 手动 2.0× 起伏：核心区精确 2×，边角峰单调递增且软膝平滑压缩
    const boosted = computeReliefTransform(samples, 2.0);
    expect(boosted.scale).toBeCloseTo(2.0, 5);
    expect(boosted.mapY(118) - boosted.mapY(100)).toBeCloseTo(36, 1);
    expect(boosted.mapY(180)).toBeGreaterThan(boosted.mapY(140));
    expect(boosted.mapY(140)).toBeGreaterThan(boosted.mapY(118));
    expect(boosted.mapY(180) - boosted.mapY(100)).toBeLessThan(160);
  });
});
