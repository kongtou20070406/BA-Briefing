// 3D 沙盘真实点亮单位视野层 v3（对齐本地《Broken Arrow》FowOfWarConfig + 双阵营独立防空雷达包络）：
// 1. 严格使用 1 世界单位（wu）= 2 UI 米比例与单兵种实测光学/隐蔽/雷达表（unit-specs.ts）；
// 2. 沿真实 3D 射线高度追踪山脊/实体建筑遮挡与 15 wu 树冠层（前 20 wu 林缘通透，深林按 0.75k - 15 二次累积光学消耗）：
//    - 低飞直升机（AGL ~15–25 wu）贴近树冠与高楼，受建筑阻断且穿林损耗显著；
//    - 高飞直升机（AGL ~45–60 wu）与无人机大俯角越过中途林地，仅在末段穿树冠并在陡坡/高楼背侧形成俯视死角；
// 3. 双纹理渲染（uMap 光学四通道 + uRadarMap 双阵营独立防空雷达与俯视死角四通道）：
//    - 双方视野同开时，Alpha 雷达绘冷青电光点阵+青虚线弧，Bravo 雷达绘暖琥珀金点阵+橙虚线弧，重叠空域双色交错点阵；
//    - 选中单单位绘双线 ALT 视野（亮金敞开外线 + 翠绿隐蔽内线 + 暗纹俯视盲区）。

import {
  BufferGeometry,
  Color,
  DataTexture,
  DynamicDrawUsage,
  Float32BufferAttribute,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  LinearFilter,
  Matrix4,
  Mesh,
  PlaneGeometry,
  RGBAFormat,
  RingGeometry,
  ShaderMaterial,
  UnsignedByteType,
  type Scene,
} from "three";

import {
  DEFAULT_VISIBILITY_RULES,
  estimateTeamVisibility,
  forestOpticalIntegral,
  type UnitVisibility,
  type VisibilityCatalog,
  type VisibilityTerrain,
} from "../analysis/visibility";
import { FOW_CONFIG, unitSpecById, worldUnitsFromMeters } from "../import/unit-specs";
import { TerrainClass } from "./cover";
import { isRadarActiveAt, sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "./scene";
import type { Bounds, BuildingFootprint, ReplayTerrain } from "./terrain";
import type { ReplayTheme } from "./theme";
import { statusAt } from "./unit-status";

export type VisionMode = "off" | "alpha" | "bravo" | "both";

export interface VisionGridSpec {
  size: number;
  bounds: Bounds;
  /** 原始地表高程（不含建筑） */
  heights: Float32Array;
  /** 含建筑/机库屋顶高度的真实遮挡高程 */
  occluders: Float32Array;
  /** 0..255 林地密度（3m CoverMap 采样） */
  forests: Uint8Array;
  /** 0..255 建成区/屋顶标记（供隐蔽区识别与对空遮蔽衰减） */
  built: Uint8Array;
}

export interface VisionUnitInput {
  id?: number;
  team: "alpha" | "bravo";
  x: number;
  y: number;
  z: number;
  /** 对地基础光学半径（世界单位 wu = UI 显示米 / 2） */
  groundOptics: number;
  /** 防空搜索雷达低空覆盖半径（世界单位 wu；0 表示无团队雷达包络） */
  radarRange: number;
  /** 仅在被选中时显示的自身雷达半径（如长弓阿帕奇/卡-52 桅顶雷达，wu） */
  selectedRadarRange?: number;
  air: boolean;
  /** 高空固定翼（非专用侦察无人机）不画全图透视地面圆，仅用于点亮判定。 */
  fixedWingNonRecon?: boolean;
  selected?: boolean;
  /** 仅写入选中单位的独立双线/死角通道，不混入阵营 R/G 覆盖层（供单方视野下点选敌军核查其视距）。 */
  selectedOnly?: boolean;
}

export interface VisionSpottingSummary {
  spotted: number;
  firingExposed: number;
  hidden: number;
  totalEnemies: number;
}

export interface RadarOverlaySummary {
  alphaOn: number;
  bravoOn: number;
  alphaOff: number;
  bravoOff: number;
  liveTelemetry: boolean;
}

/** 兜底对地光学（世界单位 wu = UI 显示米 / 2，当 unitId 不在 unit-specs 表中时回退）。 */
const FALLBACK_GROUND_OPTICS_WU: Record<string, number> = {
  drone: 1500,
  rotorDrone: 1100,
  jet: 700,
  attackJet: 800,
  bomber: 650,
  transportPlane: 600,
  attackHeli: 950,
  helicopter: 700,
  heavyTransportHeli: 700,
  sniperTeam: 1200,
  reconFoot: 1100,
  recon: 1100,
  reconIfv: 1050,
  reconTank: 1000,
  specOps: 950,
  atgmCarrier: 800,
  ifv: 800,
  tank: 750,
  shorad: 800,
  airDefense: 700,
  atgmTeam: 800,
  manpadsTeam: 700,
  assaultInfantry: 650,
  infantry: 600,
  artillery: 600,
  mlrs: 600,
  mortar: 600,
  tacticalMissile: 550,
  transport: 600,
  supply: 550,
  other: 600,
};

const FALLBACK_RADAR_WU: Record<string, number> = {
  airDefense: 2100,
  shorad: 1800,
};

const GRID_SIZE = 384;
const NUM_RAYS = 600;
const RAY_COS = new Float32Array(NUM_RAYS);
const RAY_SIN = new Float32Array(NUM_RAYS);
for (let i = 0; i < NUM_RAYS; i++) {
  const a = (i / NUM_RAYS) * Math.PI * 2;
  RAY_COS[i] = Math.cos(a);
  RAY_SIN[i] = Math.sin(a);
}

// 480 条雷达射线配合平滑滤镜，确保 2000–2500 wu 外缘连续无径向漏缝
const RADAR_RAYS = 480;
const RADAR_COS = new Float32Array(RADAR_RAYS);
const RADAR_SIN = new Float32Array(RADAR_RAYS);
for (let i = 0; i < RADAR_RAYS; i++) {
  const a = (i / RADAR_RAYS) * Math.PI * 2;
  RADAR_COS[i] = Math.cos(a);
  RADAR_SIN[i] = Math.sin(a);
}

export function unitVisionSpecs(unit: SceneUnit): {
  groundOptics: number;
  radarRange: number;
  selectedRadarRange: number;
  fixedWingNonRecon: boolean;
} {
  const spec = unitSpecById(unit.unit);
  const groundOptics = spec
    ? worldUnitsFromMeters(spec.opticsGround)
    : (FALLBACK_GROUND_OPTICS_WU[unit.model] ?? 600);
  const radarRange = spec
    ? (spec.isAirDefenseRadar ? worldUnitsFromMeters(spec.radarLowAlt) : 0)
    : (FALLBACK_RADAR_WU[unit.model] ?? 0);
  const selectedRadarRange = spec && spec.radarLowAlt > 0
    ? worldUnitsFromMeters(spec.radarLowAlt)
    : radarRange;
  return {
    groundOptics,
    radarRange,
    selectedRadarRange,
    fixedWingNonRecon: unit.model === "jet" || unit.model === "attackJet" || unit.model === "bomber" || unit.model === "transportPlane",
  };
}

/** 将所有真实 3D 建筑与机库占地光栅化到 N×N 遮挡高程网格，保证通视射线被每一栋实体楼房挡住。 */
export function rasterizeBuildings(
  spec: { size: number; bounds: Bounds; occluders: Float32Array; built: Uint8Array },
  buildings: readonly BuildingFootprint[],
) {
  const { size, bounds, occluders, built } = spec;
  const w = Math.max(1, bounds.xmax - bounds.xmin);
  const d = Math.max(1, bounds.zmax - bounds.zmin);
  const cellW = w / size;
  const cellD = d / size;
  const pad = Math.min(cellW, cellD) * 0.36;

  for (const b of buildings) {
    const reach = Math.hypot(b.hx, b.hz) + pad;
    const minGx = Math.max(0, Math.floor(((b.x - reach - bounds.xmin) / w) * size));
    const maxGx = Math.min(size - 1, Math.ceil(((b.x + reach - bounds.xmin) / w) * size));
    const minGz = Math.max(0, Math.floor(((b.z - reach - bounds.zmin) / d) * size));
    const maxGz = Math.min(size - 1, Math.ceil(((b.z + reach - bounds.zmin) / d) * size));
    const bTop = b.rawTop ?? b.top;
    for (let gz = minGz; gz <= maxGz; gz++) {
      const cz = bounds.zmin + ((gz + 0.5) / size) * d;
      const dz = cz - b.z;
      const row = gz * size;
      for (let gx = minGx; gx <= maxGx; gx++) {
        const cx = bounds.xmin + ((gx + 0.5) / size) * w;
        const dx = cx - b.x;
        const projU = Math.abs(dx * b.ux + dz * b.uz);
        const projV = Math.abs(dx * b.vx + dz * b.vz);
        if (projU <= b.hx + pad && projV <= b.hz + pad) {
          const idx = row + gx;
          if (bTop > occluders[idx]) occluders[idx] = bTop;
          built[idx] = 255;
        }
      }
    }
  }
}

/** 预采样原始地形高程、实体建筑屋顶高程与 3m 林地密度到 384×384 网格。 */
export function buildVisionGridSpec(terrain: ReplayTerrain, size = GRID_SIZE): VisionGridSpec {
  const { bounds } = terrain;
  const heights = new Float32Array(size * size);
  const occluders = new Float32Array(size * size);
  const forests = new Uint8Array(size * size);
  const built = new Uint8Array(size * size);
  const w = bounds.xmax - bounds.xmin;
  const d = bounds.zmax - bounds.zmin;
  const cover = terrain.cover;

  for (let gz = 0; gz < size; gz++) {
    const z = bounds.zmin + ((gz + 0.5) / size) * d;
    const row = gz * size;
    for (let gx = 0; gx < size; gx++) {
      const x = bounds.xmin + ((gx + 0.5) / size) * w;
      const h = terrain.rawHeight(x, z);
      heights[row + gx] = h;
      occluders[row + gx] = h;
      if (cover) {
        forests[row + gx] = Math.round(cover.forest(x, z) * 255);
        if (cover.classAt(x, z) === TerrainClass.built) built[row + gx] = 180;
      }
    }
  }
  rasterizeBuildings({ size, bounds, occluders, built }, terrain.occluders);
  return { size, bounds, heights, occluders, forests, built };
}

/** 在预采样遮挡高程图上 O(1) 查询含建筑屋顶的原始物理遮挡高度。 */
export function sampleOccluderHeight(spec: VisionGridSpec, x: number, z: number): number {
  const { size, bounds, occluders } = spec;
  const gx = Math.floor(((x - bounds.xmin) / Math.max(1, bounds.xmax - bounds.xmin)) * size);
  const gz = Math.floor(((z - bounds.zmin) / Math.max(1, bounds.zmax - bounds.zmin)) * size);
  if (gx < 0 || gx >= size || gz < 0 || gz >= size) return -Infinity;
  return occluders[gz * size + gx];
}

/** 轻量 3×3 抗锯齿平滑，抹平单格射线锯齿与孤立毛刺，同时保持建筑/山脊硬阴影不泄光。 */
function smoothChannels(rgba: Uint8Array, scratch: Uint8Array, size: number, channels: number, preserveZero = true) {
  scratch.set(rgba);
  for (let gz = 1; gz < size - 1; gz++) {
    const row = gz * size;
    const up = (gz - 1) * size;
    const dn = (gz + 1) * size;
    for (let gx = 1; gx < size - 1; gx++) {
      const c = (row + gx) * 4;
      const l = (row + gx - 1) * 4;
      const r = (row + gx + 1) * 4;
      const u = (up + gx) * 4;
      const d = (dn + gx) * 4;
      for (let ch = 0; ch < channels; ch++) {
        const cv = scratch[c + ch];
        const avg = (cv * 4 + scratch[l + ch] + scratch[r + ch] + scratch[u + ch] + scratch[d + ch]) >> 3;
        rgba[c + ch] = preserveZero && cv === 0 && avg < 44 ? 0 : avg;
      }
    }
  }
}

/**
 * 384×384 逐格 3D 地平线射线通视与双阵营防空雷达解算：
 * - `rgbaOut`（uMap）：
 *   - R = Alpha 阵营三档光学通视（0 盲区 / 1..138 林地与建成区隐蔽衰减 / 155..255 敞开直视）
 *   - G = Bravo 阵营三档光学通视
 *   - B = 选中单单位敞开外线通视扇面（Main Line）
 *   - A = 传入 `radarOut` 时写选中单单位隐蔽内线（Green Line）；未传入 `radarOut` 时回退写合并防空雷达（兼容旧单测）
 * - `radarOut`（可选 uRadarMap，双阵营独立雷达与死角通道）：
 *   - R = Alpha 防空雷达探测包络（冷青电光点阵）
 *   - G = Bravo 防空雷达探测包络（暖琥珀金点阵）
 *   - B = 选中单单位自身雷达包络
 *   - A = 选中单单位的高地/直升机俯视盲区阴影（_lowAngleMesh 语义）
 */
export function computeVisionGrid(
  spec: VisionGridSpec,
  units: readonly VisionUnitInput[],
  rgbaOut: Uint8Array,
  scratchOut?: Uint8Array,
  radarOut?: Uint8Array,
  radarScratchOut?: Uint8Array,
) {
  const { size, bounds, heights, occluders, forests, built } = spec;
  const w = Math.max(1, bounds.xmax - bounds.xmin);
  const d = Math.max(1, bounds.zmax - bounds.zmin);
  const cellW = w / size;
  const cellD = d / size;
  const stepM = Math.min(cellW, cellD) * 0.86;
  const invW = size / w;
  const invD = size / d;

  const canopyH = FOW_CONFIG.forest.heightWu; // 15 wu
  const minDetect = FOW_CONFIG.minDetectionDistWu; // 45 wu

  rgbaOut.fill(0);
  if (radarOut) radarOut.fill(0);

  for (const u of units) {
    const channel = u.team === "alpha" ? 0 : 1;
    const writeTeam = !u.selectedOnly;
    const writeSelected = !!u.selected;
    const eyeY = u.y;
    const sgx0 = Math.floor((u.x - bounds.xmin) * invW);
    const sgz0 = Math.floor((u.z - bounds.zmin) * invD);
    const obsGround = (sgx0 >= 0 && sgx0 < size && sgz0 >= 0 && sgz0 < size)
      ? heights[sgz0 * size + sgx0]
      : eyeY - 3;
    const eyeAgl = Math.max(1.8, eyeY - obsGround);

    // 1. 防空雷达包络：写入独立阵营通道（Alpha->R / Bravo->G，选中单位自身雷达->B）
    const teamRadarR = writeTeam ? u.radarRange : 0;
    const selRadarR = writeSelected ? Math.max(u.radarRange, u.selectedRadarRange ?? 0) : 0;
    const maxRadarR = Math.max(teamRadarR, selRadarR);
    if (maxRadarR > 0) {
      const rStep = stepM * 1.12;
      const rSteps = Math.max(2, Math.ceil(maxRadarR / rStep));
      const rSoftTeam = teamRadarR * 0.84;
      const rSoftSel = selRadarR * 0.84;
      if (sgx0 >= 0 && sgx0 < size && sgz0 >= 0 && sgz0 < size) {
        const o0 = (sgz0 * size + sgx0) * 4;
        if (radarOut) {
          if (teamRadarR > 0) radarOut[o0 + channel] = 255;
          if (selRadarR > 0) radarOut[o0 + 2] = 255;
        } else if (teamRadarR > 0) {
          rgbaOut[o0 + 3] = 255;
        }
      }
      for (let r = 0; r < RADAR_RAYS; r++) {
        const dx = RADAR_COS[r] * rStep;
        const dz = RADAR_SIN[r] * rStep;
        let maxSlope = -1e9;
        for (let s = 1; s <= rSteps; s++) {
          const dist = s * rStep;
          const wx = u.x + dx * s;
          const wz = u.z + dz * s;
          const gx = Math.floor((wx - bounds.xmin) * invW);
          const gz = Math.floor((wz - bounds.zmin) * invD);
          if (gx < 0 || gx >= size || gz < 0 || gz >= size) break;
          const idx = gz * size + gx;
          const gY = heights[idx];
          // 低空直升机巡航净空（地表 + 35 wu）若高于山脊地平线，则落在防空雷达探测包络内
          const airSlope = (gY + 35 - (eyeY + 3)) / dist;
          const terrainSlope = (gY - (eyeY + 3)) / dist;
          if (airSlope >= maxSlope - 0.002) {
            const off = idx * 4;
            if (teamRadarR > 0 && dist <= teamRadarR) {
              const fade = dist <= rSoftTeam ? 1 : Math.max(0, 1 - (dist - rSoftTeam) / Math.max(1, teamRadarR - rSoftTeam));
              const rv = Math.round(fade * 255);
              if (radarOut) {
                if (rv > radarOut[off + channel]) radarOut[off + channel] = rv;
              } else if (rv > rgbaOut[off + 3]) {
                rgbaOut[off + 3] = rv;
              }
            }
            if (radarOut && selRadarR > 0 && dist <= selRadarR) {
              const fade = dist <= rSoftSel ? 1 : Math.max(0, 1 - (dist - rSoftSel) / Math.max(1, selRadarR - rSoftSel));
              const rv = Math.round(fade * 255);
              if (rv > radarOut[off + 2]) radarOut[off + 2] = rv;
            }
          }
          if (s >= 2 && terrainSlope > maxSlope) maxSlope = terrainSlope;
        }
      }
    }

    // 2. 地面/空中光学通视：过境战斗机/轰炸机除非被选中，否则不在地面画光学扇面（仍参与真实点亮计算）
    if (u.fixedWingNonRecon && !writeSelected) continue;
    const opticsR = u.groundOptics;
    if (opticsR <= 0) continue;

    const stealthR = opticsR * 0.5; // 目标 Cover=2.0 或典型隐蔽 2.0 时的有效发现预算
    const maxSteps = Math.max(2, Math.ceil(opticsR / stepM));

    // 先照亮自身脚下 1 格
    if (sgx0 >= 0 && sgx0 < size && sgz0 >= 0 && sgz0 < size) {
      const o0 = (sgz0 * size + sgx0) * 4;
      if (writeTeam) rgbaOut[o0 + channel] = 255;
      if (writeSelected) {
        rgbaOut[o0 + 2] = 255;
        if (radarOut) rgbaOut[o0 + 3] = 255;
      }
    }

    // 真实 3D 射线高度与 15 wu 林冠层判定：
    // - 地面单位 / 低空贴地直升机（eyeAgl <= 26 wu）：射线长时间贴地掠过 15 wu 树冠层，中途林带按真实二次方公式耗尽视距，高楼直接硬遮挡；
    // - 中高空直升机（eyeAgl 35–65 wu）与高空无人机（eyeAgl > 90 wu）：大俯角越过中途林地与低矮建筑，仅在临近地面目标的末段斜穿 15 wu 树冠，并在高楼/陡坡背侧投下真实俯视死角阴影。
    const lowSkim = !u.air || eyeAgl <= canopyH + 11;
    const canopyPenetrationWeight = lowSkim
      ? (u.air ? Math.max(0.45, Math.min(1.0, (canopyH + 4) / Math.max(canopyH, eyeAgl))) : 1.0)
      : 0;

    for (let r = 0; r < NUM_RAYS; r++) {
      const dx = RAY_COS[r] * stepM;
      const dz = RAY_SIN[r] * stepM;
      let maxSlope = -1e9;
      let forestDepth = 0;
      let opticalDist = 0;
      let hitWall = false;

      for (let s = 1; s <= maxSteps; s++) {
        const dist = s * stepM;
        const wx = u.x + dx * s;
        const wz = u.z + dz * s;
        const gx = Math.floor((wx - bounds.xmin) * invW);
        const gz = Math.floor((wz - bounds.zmin) * invD);
        if (gx < 0 || gx >= size || gz < 0 || gz >= size) break;

        const idx = gz * size + gx;
        const groundY = heights[idx];
        const occY = occluders[idx];
        const targetY = groundY + 1.8;
        const targetSlope = (targetY - eyeY) / dist;
        const occSlope = (occY - eyeY) / dist;
        const isBuildingCell = occY > groundY + 2.0;
        const forestDensity = forests[idx] / 255;
        const inForest = forests[idx] > 90;
        const inCoverCell = inForest || built[idx] > 140;

        const blockedByHorizon = hitWall || targetSlope < maxSlope - 0.0012;

        if (blockedByHorizon) {
          // 高地/直升机俯视被山肩或高楼遮挡产生的死角阴影，写入选中单位的死角通道
          if (writeSelected && radarOut && dist <= opticsR && (eyeAgl > 8 || u.air)) {
            const o = idx * 4 + 3;
            if (200 > radarOut[o]) radarOut[o] = 200;
          }
        } else {
          // 计算当前格的真实光学消耗：
          // 1) 低空/地面：使用沿途累计 15 wu 树冠穿越光学距离 opticalDist
          // 2) 高空直升机/无人机：越过中途树冠（中途成本 = dist），仅计算末段斜穿 15 wu 树冠长度
          let effOptical = dist;
          if (lowSkim) {
            effOptical = dist <= minDetect ? dist : Math.max(dist, opticalDist);
          } else if (inForest && dist > minDetect) {
            const dropSin = Math.max(0.12, (eyeY - groundY) / dist);
            const slantInCanopy = Math.min(dist, (canopyH / dropSin) * forestDensity);
            const canopyExtra = Math.max(0, forestOpticalIntegral(slantInCanopy) - slantInCanopy);
            effOptical = dist + canopyExtra;
          }

          if (effOptical <= opticsR || dist <= minDetect) {
            const openBudget = opticsR;
            const openSoft = openBudget * 0.78;
            const distFactor = effOptical <= openSoft
              ? 1
              : Math.max(0, 1 - (effOptical - openSoft) / Math.max(1, openBudget - openSoft));

            // 编码三档语义：敞开直视 168..255，林地/建筑隐蔽衰减区 48..134
            let val: number;
            if (inCoverCell || (lowSkim && forestDepth > 20)) {
              const coverRatio = Math.max(0, 1 - effOptical / Math.max(1, stealthR * 1.15));
              const coverAtten = Math.max(0.26, 0.35 + 0.65 * coverRatio);
              val = Math.round(distFactor * coverAtten * 134);
            } else {
              val = Math.round(distFactor > 0.32 ? 168 + ((distFactor - 0.32) / 0.68) * 87 : (distFactor / 0.32) * 132);
            }

            const off = idx * 4;
            if (writeTeam && val > rgbaOut[off + channel]) rgbaOut[off + channel] = val;
            if (writeSelected) {
              if (val > rgbaOut[off + 2]) rgbaOut[off + 2] = val;
              // 选中单位隐蔽内线（Green Line）：对应 Cover=2.0 或隐蔽 2.0 目标的最大可发现范围
              if (radarOut && (effOptical <= stealthR || dist <= minDetect)) {
                const sSoft = stealthR * 0.78;
                const sFactor = effOptical <= sSoft ? 1 : Math.max(0, 1 - (effOptical - sSoft) / Math.max(1, stealthR - sSoft));
                const sv = Math.round(130 + sFactor * 125);
                if (sv > rgbaOut[off + 3]) rgbaOut[off + 3] = sv;
              }
            }
          }
        }

        // 更新地平线最大仰角与建筑硬墙截断（室内/出发前 28 wu 豁免自身建筑）
        if (s >= 2 && occSlope > maxSlope) maxSlope = occSlope;
        if (dist > 28 && isBuildingCell && occY > eyeY + 0.8) hitWall = true;

        // 累加低空/地面射线在 15 wu 树冠层内的真实光学消耗（闭式积分精确对齐游戏 1 wu 步进）
        if (lowSkim) {
          let stepCost = stepM;
          const rayYHere = eyeY + Math.min(0, targetSlope) * dist;
          const underCanopy = (rayYHere - groundY) <= canopyH || !u.air;
          if (dist > minDetect && inForest && underCanopy) {
            const prevDepth = forestDepth;
            const added = forestDensity * stepM * canopyPenetrationWeight;
            forestDepth += added;
            const forestCost = forestOpticalIntegral(forestDepth) - forestOpticalIntegral(prevDepth);
            stepCost = stepM * (1 - forestDensity * canopyPenetrationWeight) + forestCost;
          }
          opticalDist += stepCost;
          if (opticalDist > opticsR * 1.12 && dist > minDetect) break;
        }
      }
    }
  }

  if (scratchOut && scratchOut.length === rgbaOut.length) {
    smoothChannels(rgbaOut, scratchOut, size, radarOut ? 4 : 3, true);
  }
  if (radarOut && radarScratchOut && radarScratchOut.length === radarOut.length) {
    smoothChannels(radarOut, radarScratchOut, size, 4, false);
  }
}

function overlayMaterial(tex: DataTexture, radarTex: DataTexture, theme: ReplayTheme, gridSize: number) {
  return new ShaderMaterial({
    uniforms: {
      uMap: { value: tex },
      uRadarMap: { value: radarTex },
      uMode: { value: 0 },
      uShowRadar: { value: 1 },
      uTexel: { value: 1 / gridSize },
      uAlphaColor: { value: new Color(theme.objective.alpha) },
      uBravoColor: { value: new Color(theme.objective.bravo) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec2 vWorldXZ;
      void main() {
        vUv = uv;
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorldXZ = world.xz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform sampler2D uRadarMap;
      uniform int uMode;
      uniform float uShowRadar;
      uniform float uTexel;
      uniform vec3 uAlphaColor;
      uniform vec3 uBravoColor;
      varying vec2 vUv;
      varying vec2 vWorldXZ;

      // 5-tap 柔和采样，消除离散网格锯齿台阶感
      vec4 sampleSmooth(sampler2D map, vec2 uv) {
        vec4 c = texture2D(map, uv) * 0.44;
        c += texture2D(map, uv + vec2(uTexel, 0.0)) * 0.14;
        c += texture2D(map, uv - vec2(uTexel, 0.0)) * 0.14;
        c += texture2D(map, uv + vec2(0.0, uTexel)) * 0.14;
        c += texture2D(map, uv - vec2(0.0, uTexel)) * 0.14;
        return c;
      }

      // 屏幕空间锐利战术等值线（不随视距变粗或起锯齿晕边）
      float hairline(float field, float threshold, float pxWidth) {
        float w = max(fwidth(field), 0.004) * pxWidth;
        return 1.0 - smoothstep(0.0, w, abs(field - threshold));
      }

      // 精致可控的战术防空雷达微点阵（抗锯齿圆点，按屏幕像素密度平滑淡出，绝无莫尔纹闪烁）
      float radarDots(vec2 worldXZ, vec2 phaseOffset, float spacing) {
        vec2 g = worldXZ / spacing + phaseOffset;
        vec2 fw = fwidth(g);
        float pxPerCell = 1.0 / max(max(fw.x, fw.y), 1e-4);
        float fade = smoothstep(2.2, 5.5, pxPerCell);
        vec2 cell = fract(g) - 0.5;
        float r = length(cell);
        float aa = max(max(fw.x, fw.y) * 1.15, 0.04);
        return (1.0 - smoothstep(0.13 - aa, 0.13 + aa, r)) * fade;
      }

      void main() {
        if (uMode == 0) discard;
        float edgeQ = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
        float edgeFade = smoothstep(0.007, 0.028, edgeQ);
        if (edgeFade < 0.01) discard;

        vec4 s = sampleSmooth(uMap, vUv);
        vec4 r = sampleSmooth(uRadarMap, vUv);

        float aVis = s.r;
        float bVis = s.g;
        float selVis = s.b;
        float selStealth = s.a;

        float aRadar = r.r * uShowRadar;
        float bRadar = r.g * uShowRadar;
        float selRadar = r.b * uShowRadar;
        float selDead = r.a;

        // 隐蔽区大尺度战术斜纹（近景清晰、远景平滑为均一隐蔽薄雾）
        float stripeCoord = (vWorldXZ.x + vWorldXZ.y) * 0.018;
        float hatchFade = 1.0 - smoothstep(0.06, 0.22, fwidth(stripeCoord));
        float hatch = smoothstep(0.38, 0.72, sin(stripeCoord * 6.28318)) * hatchFade;

        // 精致雷达虚线外弧与微点阵（Alpha 冷青点阵 vs Bravo 暖琥珀点阵，双方重叠时交错相位绝不混色）
        float dashCoord = (vWorldXZ.x - vWorldXZ.y) * 0.022;
        float radarDash = smoothstep(-0.15, 0.15, sin(dashCoord * 6.28318));
        float dotA = radarDots(vWorldXZ, vec2(0.0, 0.0), 74.0);
        float dotB = radarDots(vWorldXZ, vec2(0.5, 0.5), 74.0);
        vec3 alphaRadarCol = vec3(0.18, 0.96, 0.88);
        vec3 bravoRadarCol = vec3(1.0, 0.66, 0.20);

        if (uMode == 1 || uMode == 2) {
          float vis = uMode == 1 ? aVis : bVis;
          float teamRadar = uMode == 1 ? aRadar : bRadar;
          vec3 teamCol = uMode == 1 ? vec3(0.24, 0.80, 1.0) : vec3(1.0, 0.30, 0.36);
          vec3 rCol = uMode == 1 ? alphaRadarCol : bravoRadarCol;

          float openMask = smoothstep(0.52, 0.64, vis);
          float coverMask = smoothstep(0.14, 0.24, vis) * (1.0 - openMask);
          float fogMask = 1.0 - smoothstep(0.12, 0.24, vis);

          float outerEdge = hairline(vis, 0.19, 1.25);
          float openEdge = hairline(vis, 0.58, 0.95) * 0.42;
          // 可见区内缘微弱光晕（类似游戏 FOWTool Skirt 梯度，不糊底图又极显精致）
          float innerSkirt = smoothstep(0.16, 0.28, vis) * (1.0 - smoothstep(0.28, 0.52, vis)) * 0.12;

          vec3 col = vec3(0.012, 0.022, 0.042);
          float alpha = fogMask * 0.42;

          if (coverMask > 0.01) {
            float cAlpha = coverMask * (0.14 + 0.032 * hatch);
            vec3 cCol = mix(vec3(0.04, 0.10, 0.16), teamCol, 0.18 + 0.12 * hatch);
            col = mix(col, cCol, coverMask);
            alpha = max(alpha, cAlpha);
          }

          if (openMask > 0.01) {
            col = mix(col, teamCol, openMask * 0.85);
            alpha = mix(alpha, 0.035 + innerSkirt, openMask);
          } else if (innerSkirt > 0.005) {
            col = mix(col, teamCol, 0.65);
            alpha = max(alpha, innerSkirt);
          }

          float lineA = max(outerEdge * 0.78, openEdge * 0.48);
          if (lineA > 0.01) {
            col = mix(col, mix(teamCol, vec3(1.0), 0.32), clamp(lineA * 1.25, 0.0, 1.0));
            alpha = max(alpha, lineA);
          }

          // 本方防空雷达微点阵 + 虚线外弧（仅在雷达外缘向内渐变，保留核心区清澈）
          if (teamRadar > 0.08) {
            float rRim = hairline(teamRadar, 0.26, 1.45) * radarDash;
            float rBand = smoothstep(0.14, 0.36, teamRadar) * mix(0.42, 1.0, 1.0 - smoothstep(0.45, 0.96, teamRadar));
            float rDots = (uMode == 1 ? dotA : dotB) * rBand * 0.44;
            float rAlpha = max(rRim * 0.72, rDots);
            if (rAlpha > 0.01) {
              col = mix(col, rCol, clamp(rAlpha * 1.4, 0.0, 1.0));
              alpha = max(alpha, rAlpha);
            }
          }

          // 选中单单位：亮金敞开外线 + 翠绿隐蔽内线 + 暗纹俯视死角 + 自身雷达弧
          if (selDead > 0.25 && selVis < 0.18) {
            float deadA = smoothstep(0.25, 0.6, selDead) * (0.16 + 0.07 * hatch);
            col = mix(col, vec3(0.08, 0.04, 0.10), 0.7);
            alpha = max(alpha, deadA);
          }
          if (selVis > 0.14) {
            float selOpen = smoothstep(0.50, 0.62, selVis);
            float selCover = smoothstep(0.14, 0.24, selVis) * (1.0 - selOpen);
            float selOuterRim = hairline(selVis, 0.20, 1.55);
            float selInnerRim = hairline(selStealth, 0.45, 1.15);
            vec3 gold = vec3(1.0, 0.86, 0.32);
            vec3 emerald = vec3(0.32, 0.96, 0.64);
            float selFill = selOpen * 0.13 + selCover * (0.08 + 0.05 * hatch);
            vec3 selCol = mix(vec3(0.95, 0.62, 0.22), gold, selOpen);
            col = mix(col, selCol, clamp(selFill * 3.5 + selOuterRim, 0.0, 1.0));
            alpha = max(alpha, max(selFill, selOuterRim * 0.88));
            if (selInnerRim > 0.02) {
              col = mix(col, emerald, selInnerRim * 0.85);
              alpha = max(alpha, selInnerRim * 0.72);
            }
          }
          if (selRadar > 0.12) {
            float srRim = hairline(selRadar, 0.28, 1.65) * radarDash;
            if (srRim > 0.02) {
              col = mix(col, vec3(1.0, 0.92, 0.48), srRim * 0.9);
              alpha = max(alpha, srRim * 0.78);
            }
          }

          alpha *= edgeFade;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col, alpha);
        } else {
          // 双方对照模式：深邃暗图 + 高对比锐利轮廓线 + 独立分色双阵营防空雷达点阵（Alpha 冷青 vs Bravo 暖橙）
          float aOn = smoothstep(0.16, 0.28, aVis);
          float bOn = smoothstep(0.16, 0.28, bVis);
          float both = aOn * bOn;
          float onlyA = aOn * (1.0 - bOn);
          float onlyB = bOn * (1.0 - aOn);
          float fog = (1.0 - max(aOn, bOn)) * 0.44;

          float rimA = hairline(aVis, 0.22, 1.38) * (1.0 - bOn * 0.42);
          float rimB = hairline(bVis, 0.22, 1.38) * (1.0 - aOn * 0.42);
          float rimBoth = hairline(min(aVis, bVis), 0.22, 1.25);

          // 柔和内缘晕边，内部保持极高透亮度，让立体地形与建筑阴影清晰可见
          float skirtA = onlyA * (0.11 + 0.14 * (1.0 - smoothstep(0.28, 0.62, aVis)));
          float skirtB = onlyB * (0.11 + 0.14 * (1.0 - smoothstep(0.28, 0.62, bVis)));

          vec3 aCol = vec3(0.16, 0.74, 1.0);
          vec3 bCol = vec3(1.0, 0.26, 0.34);
          vec3 bothCol = vec3(1.0, 0.94, 0.74);

          vec3 col = vec3(0.012, 0.022, 0.042) * fog
            + aCol * (skirtA + rimA * 0.80)
            + bCol * (skirtB + rimB * 0.80)
            + bothCol * (both * 0.10 + rimBoth * 0.62);
          float alpha = clamp(max(fog, max(max(skirtA + rimA * 0.72, skirtB + rimB * 0.72), max(both * 0.10, rimBoth * 0.56))), 0.0, 0.80);

          // 双阵营防空雷达完全分色分相：Alpha = 冷青点阵 + 青虚线弧；Bravo = 暖琥珀点阵 + 橙虚线弧；重叠区双色点交错
          float rMaskA = smoothstep(0.16, 0.38, aRadar);
          float rMaskB = smoothstep(0.16, 0.38, bRadar);
          float rBandA = rMaskA * mix(0.48, 1.0, 1.0 - smoothstep(0.45, 0.96, aRadar));
          float rBandB = rMaskB * mix(0.48, 1.0, 1.0 - smoothstep(0.45, 0.96, bRadar));
          float rRimA = hairline(aRadar, 0.26, 1.50) * radarDash;
          float rRimB = hairline(bRadar, 0.26, 1.50) * (1.0 - radarDash * 0.85);
          float rDotsA = dotA * rBandA * 0.50;
          float rDotsB = dotB * rBandB * 0.50;

          float rActA = max(rRimA * 0.76, rDotsA);
          float rActB = max(rRimB * 0.76, rDotsB);
          if (rActA > 0.01 || rActB > 0.01) {
            vec3 baseRgb = col / max(alpha, 0.001);
            vec3 rMix = (alphaRadarCol * rActA + bravoRadarCol * rActB) / max(rActA + rActB, 0.001);
            float rPeak = max(rActA, rActB);
            vec3 blended = mix(baseRgb, rMix, clamp(rPeak * 1.45, 0.0, 1.0));
            alpha = max(alpha, rPeak);
            col = blended * alpha;
          }

          if (selDead > 0.25 && selVis < 0.18) {
            vec3 baseRgb = col / max(alpha, 0.001);
            float deadA = smoothstep(0.25, 0.6, selDead) * (0.16 + 0.06 * hatch);
            alpha = max(alpha, deadA);
            col = mix(baseRgb, vec3(0.07, 0.04, 0.10), 0.65) * alpha;
          }

          if (selVis > 0.14) {
            float selOuterRim = hairline(selVis, 0.20, 1.60);
            float selInnerRim = hairline(selStealth, 0.45, 1.15);
            vec3 baseRgb = col / max(alpha, 0.001);
            vec3 outRgb = mix(baseRgb, vec3(1.0, 0.88, 0.36), clamp(selOuterRim * 0.92 + 0.18, 0.0, 1.0));
            if (selInnerRim > 0.02) outRgb = mix(outRgb, vec3(0.32, 0.96, 0.64), selInnerRim * 0.85);
            float outA = max(alpha, max(0.14, max(selOuterRim * 0.86, selInnerRim * 0.70))) * edgeFade;
            gl_FragColor = vec4(outRgb, outA);
          } else {
            float outA = alpha * edgeFade;
            if (outA < 0.01) discard;
            gl_FragColor = vec4(col / max(alpha, 0.001), outA);
          }
        }
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
}

const MAX_SPOT_RAYS = 28;
const ARC_SEGMENTS = 6;
const MAX_SPOT_RINGS = 96;

/** 3D 沙盘真实点亮单位视野、建筑/林地/地形三档通视阴影、双阵营分色防空雷达、高拱点亮连线与目标锁定环。 */
export class VisionOverlay {
  readonly root = new Group();
  private mode: VisionMode = "off";
  private showRadar = true;
  private assumeRadarWhenMissing = true;
  private showSpotIndicators = true;
  private spec: VisionGridSpec | null = null;
  private mesh: Mesh | null = null;
  private material: ShaderMaterial | null = null;
  private texture: DataTexture | null = null;
  private radarTexture: DataTexture | null = null;
  private pixels = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
  private scratch = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
  private radarPixels = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
  private radarScratch = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
  private lastTime = -Infinity;
  private lastSelected: number | null = null;
  private lastHovered: number | null = null;
  private lastScene: ReplayScene | null = null;
  private teamOfPlayer = new Map<number, "alpha" | "bravo">();
  private camRing: Mesh;
  private camPlayerId: number | null = null;
  private spotLines: LineSegments;
  private spotPositions: Float32BufferAttribute;
  private spotColors: Float32BufferAttribute;
  private spotRings: InstancedMesh;
  private ringMat = new Matrix4();
  private ringColor = new Color();
  private spottingMap = new Map<number, UnitVisibility>();
  private hiddenIds = new Set<number>();
  private summaryCache: VisionSpottingSummary = { spotted: 0, firingExposed: 0, hidden: 0, totalEnemies: 0 };
  private radarSummaryCache: RadarOverlaySummary = { alphaOn: 0, bravoOn: 0, alphaOff: 0, bravoOff: 0, liveTelemetry: false };
  private catalog?: VisibilityCatalog;
  private posA = { x: 0, y: 0, z: 0 };
  private posB = { x: 0, y: 0, z: 0 };

  constructor(scene: Scene, private theme: ReplayTheme) {
    this.root.visible = false;
    const ringGeo = new RingGeometry(140, 185, 36).rotateX(-Math.PI / 2);
    const ringMat = new ShaderMaterial({
      uniforms: { uColor: { value: new Color("#ffd166") } },
      vertexShader: `void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform vec3 uColor; void main() { gl_FragColor = vec4(uColor, 0.82); }`,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    this.camRing = new Mesh(ringGeo, ringMat);
    this.camRing.visible = false;
    this.camRing.renderOrder = 6;
    this.root.add(this.camRing);

    const lineGeo = new BufferGeometry();
    const totalVerts = MAX_SPOT_RAYS * ARC_SEGMENTS * 2;
    this.spotPositions = new Float32BufferAttribute(new Float32Array(totalVerts * 3), 3).setUsage(DynamicDrawUsage);
    this.spotColors = new Float32BufferAttribute(new Float32Array(totalVerts * 3), 3).setUsage(DynamicDrawUsage);
    lineGeo.setAttribute("position", this.spotPositions);
    lineGeo.setAttribute("color", this.spotColors);
    lineGeo.setDrawRange(0, 0);
    this.spotLines = new LineSegments(
      lineGeo,
      new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.88, depthWrite: false, depthTest: false }),
    );
    this.spotLines.renderOrder = 6.2;
    this.spotLines.frustumCulled = false;
    this.root.add(this.spotLines);

    const spotRingGeo = new RingGeometry(0.76, 1.0, 24).rotateX(-Math.PI / 2);
    const spotRingMat = new ShaderMaterial({
      vertexShader: /* glsl */ `
        varying vec3 vColor;
        void main() {
          vColor = instanceColor;
          gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vColor;
        void main() {
          gl_FragColor = vec4(vColor, 0.86);
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    this.spotRings = new InstancedMesh(spotRingGeo, spotRingMat, MAX_SPOT_RINGS);
    this.spotRings.instanceMatrix.setUsage(DynamicDrawUsage);
    this.spotRings.instanceColor = new InstancedBufferAttribute(new Float32Array(MAX_SPOT_RINGS * 3), 3).setUsage(DynamicDrawUsage);
    this.spotRings.count = 0;
    this.spotRings.visible = false;
    this.spotRings.frustumCulled = false;
    this.spotRings.renderOrder = 6.1;
    this.root.add(this.spotRings);

    scene.add(this.root);
  }

  get currentMode(): VisionMode { return this.mode; }
  get radarVisible(): boolean { return this.showRadar; }
  get assumeRadarOnLegacy(): boolean { return this.assumeRadarWhenMissing; }
  get spotIndicatorsVisible(): boolean { return this.showSpotIndicators; }
  get trackedCameraPlayer(): number | null { return this.camPlayerId; }
  get hiddenUnits(): ReadonlySet<number> { return this.hiddenIds; }
  get spotting(): ReadonlyMap<number, UnitVisibility> { return this.spottingMap; }
  get summary(): Readonly<VisionSpottingSummary> { return this.summaryCache; }
  get radarSummary(): Readonly<RadarOverlaySummary> { return this.radarSummaryCache; }

  setCatalog(catalog?: VisibilityCatalog) {
    this.catalog = catalog;
    this.lastTime = -Infinity;
  }

  setShowRadar(on: boolean) {
    this.showRadar = on;
    if (this.material) this.material.uniforms.uShowRadar.value = on ? 1 : 0;
  }

  setAssumeRadarWhenMissing(on: boolean) {
    if (this.assumeRadarWhenMissing === on) return;
    this.assumeRadarWhenMissing = on;
    this.lastTime = -Infinity;
  }

  setShowSpotIndicators(on: boolean) {
    this.showSpotIndicators = on;
    this.syncVisibility();
  }

  occluderHeight(x: number, z: number): number {
    return this.spec ? sampleOccluderHeight(this.spec, x, z) : -Infinity;
  }

  setMode(mode: VisionMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.lastTime = -Infinity;
    if (this.material) {
      this.material.uniforms.uMode.value = mode === "alpha" ? 1 : mode === "bravo" ? 2 : mode === "both" ? 3 : 0;
    }
    if (mode !== "alpha" && mode !== "bravo") {
      this.spottingMap.clear();
      this.hiddenIds.clear();
      this.summaryCache = { spotted: 0, firingExposed: 0, hidden: 0, totalEnemies: 0 };
      this.spotLines.geometry.setDrawRange(0, 0);
      this.spotRings.count = 0;
    }
    this.syncVisibility();
  }

  setTrackedCamera(playerId: number | null) {
    this.camPlayerId = playerId;
    if (playerId === null) this.camRing.visible = false;
    this.syncVisibility();
  }

  private syncVisibility() {
    if (this.mesh) this.mesh.visible = this.mode !== "off";
    const singleTeam = (this.mode === "alpha" || this.mode === "bravo") && this.showSpotIndicators;
    this.spotLines.visible = singleTeam;
    this.spotRings.visible = singleTeam && this.spotRings.count > 0;
    this.root.visible = this.mode !== "off" || this.camPlayerId !== null;
  }

  setTheme(theme: ReplayTheme) {
    this.theme = theme;
    if (this.material) {
      this.material.uniforms.uAlphaColor.value.set(theme.objective.alpha);
      this.material.uniforms.uBravoColor.value.set(theme.objective.bravo);
    }
  }

  /** 地形起伏滑块变化时实时重贴视野平面顶点高度，不重算网格，耗时 <1ms。 */
  syncTerrainHeights(terrain: ReplayTerrain) {
    if (!this.mesh) return;
    const pos = this.mesh.geometry.getAttribute("position");
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, terrain.height(pos.getX(i), pos.getZ(i)) + 1.4);
    }
    pos.needsUpdate = true;
  }

  setTerrain(terrain: ReplayTerrain) {
    this.clearMesh();
    const spec = buildVisionGridSpec(terrain, GRID_SIZE);
    this.spec = spec;
    const { bounds } = spec;
    const w = bounds.xmax - bounds.xmin;
    const d = bounds.zmax - bounds.zmin;
    const geo = new PlaneGeometry(w, d, 160, 160).rotateX(-Math.PI / 2).translate(bounds.xmin + w / 2, 0, bounds.zmin + d / 2);
    const pos = geo.getAttribute("position");
    const uv = geo.getAttribute("uv");
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      pos.setY(i, terrain.height(x, z) + 1.4);
      uv.setXY(i, (x - bounds.xmin) / w, (z - bounds.zmin) / d);
    }
    const tex = new DataTexture(this.pixels, spec.size, spec.size, RGBAFormat, UnsignedByteType);
    tex.magFilter = LinearFilter;
    tex.minFilter = LinearFilter;
    tex.needsUpdate = true;

    const radarTex = new DataTexture(this.radarPixels, spec.size, spec.size, RGBAFormat, UnsignedByteType);
    radarTex.magFilter = LinearFilter;
    radarTex.minFilter = LinearFilter;
    radarTex.needsUpdate = true;

    const mat = overlayMaterial(tex, radarTex, this.theme, spec.size);
    mat.uniforms.uMode.value = this.mode === "alpha" ? 1 : this.mode === "bravo" ? 2 : this.mode === "both" ? 3 : 0;
    mat.uniforms.uShowRadar.value = this.showRadar ? 1 : 0;
    const mesh = new Mesh(geo, mat);
    mesh.renderOrder = 0.5;
    mesh.frustumCulled = false;
    mesh.visible = this.mode !== "off";
    this.mesh = mesh;
    this.material = mat;
    this.texture = tex;
    this.radarTexture = radarTex;
    this.lastTime = -Infinity;
    this.root.add(mesh);
    this.syncVisibility();
  }

  update(
    scene: ReplayScene,
    terrain: ReplayTerrain,
    time: number,
    selectedId: number | null = null,
    hoveredId: number | null = null,
    worldPerPixel = 4,
  ) {
    if (this.lastScene !== scene) {
      this.lastScene = scene;
      this.teamOfPlayer = new Map(scene.players.map(p => [p.id, p.team]));
      this.lastTime = -Infinity;
    }

    if (this.camPlayerId !== null) {
      const cam = scene.cameras.find(c => c.player === this.camPlayerId);
      if (cam && sampleTrack(cam.track, time, this.posA)) {
        const gy = terrain.height(this.posA.x, this.posA.z);
        this.camRing.position.set(this.posA.x, gy + 5, this.posA.z);
        this.camRing.visible = true;
      } else {
        this.camRing.visible = false;
      }
    }

    if (this.mode === "off" || !this.spec || !this.texture || !this.radarTexture) return;
    const selectionChanged = selectedId !== this.lastSelected;
    const hoverChanged = hoveredId !== this.lastHovered;
    let radarCrossed = false;
    if (scene.hasRadarTelemetry && Number.isFinite(this.lastTime) && time !== this.lastTime) {
      const tLo = Math.min(this.lastTime, time);
      const tHi = Math.max(this.lastTime, time);
      for (const u of scene.units) {
        if (!u.radar?.length) continue;
        for (let i = 0; i < u.radar.length; i += 2) {
          if (u.radar[i] > tLo && u.radar[i] <= tHi) { radarCrossed = true; break; }
        }
        if (radarCrossed) break;
      }
    }
    const timeChanged = Math.abs(time - this.lastTime) >= 0.45 || radarCrossed;

    if (timeChanged || selectionChanged) {
      this.lastTime = time;
      this.lastSelected = selectedId;
      const active: VisionUnitInput[] = [];
      let alphaOn = 0, bravoOn = 0, alphaOff = 0, bravoOff = 0;
      for (const u of scene.units) {
        const team = this.teamOfPlayer.get(u.player);
        if (!team) continue;
        if (unitPhase(u, time).phase !== "alive") continue;
        const specs = unitVisionSpecs(u);
        const hasRadarHw = specs.radarRange > 0 || (u.radar?.length ?? 0) > 0;
        const radarOn = hasRadarHw && isRadarActiveAt(u, hasRadarHw, time, scene.hasRadarTelemetry, this.assumeRadarWhenMissing);
        if (hasRadarHw) {
          if (team === "alpha") { if (radarOn) alphaOn++; else alphaOff++; }
          else { if (radarOn) bravoOn++; else bravoOff++; }
        }
        const belongsToMode = this.mode === "both" || team === this.mode;
        if (!belongsToMode && u.id !== selectedId) continue;
        if (!sampleTrack(u.track, time, this.posA)) continue;
        const ground = terrain.rawHeight(this.posA.x, this.posA.z);
        const optDmg = u.status?.components.length ? (statusAt(u.status, u.foot, time).components?.[3] ?? 0) : 0;
        const optScale = optDmg === 2 ? 0.45 : optDmg === 1 ? 0.7 : 1;
        const bId = u.foot ? terrain.buildingAt(this.posA.x, this.posA.y, this.posA.z) : -1;
        const bFoot = bId >= 0 ? terrain.building(bId) : undefined;
        // 空中单位保留真实离地高度（低飞直升机 ~15–22 wu、高飞 ~40–58 wu），精准体现不同高度视野差异；
        // 驻守高楼的步兵/侦察兵使用真实楼顶高程 + 1.5 wu 作为眼高
        const eyeY = u.air
          ? Math.max(this.posA.y, ground + 6)
          : bFoot
            ? Math.max(ground + 5, (bFoot.rawTop ?? bFoot.top) + 1.5)
            : ground + (u.foot ? 1.8 : 2.6);
        const liveRadarR = radarOn ? (specs.radarRange || worldUnitsFromMeters(4000)) : 0;
        const liveSelRadarR = radarOn ? (specs.selectedRadarRange || liveRadarR) : 0;
        active.push({
          id: u.id,
          team,
          x: this.posA.x,
          y: eyeY,
          z: this.posA.z,
          groundOptics: specs.groundOptics * optScale,
          radarRange: liveRadarR,
          selectedRadarRange: liveSelRadarR,
          air: u.air,
          fixedWingNonRecon: specs.fixedWingNonRecon,
          selected: u.id === selectedId,
          selectedOnly: !belongsToMode,
        });
      }
      this.radarSummaryCache = { alphaOn, bravoOn, alphaOff, bravoOff, liveTelemetry: scene.hasRadarTelemetry };
      computeVisionGrid(this.spec, active, this.pixels, this.scratch, this.radarPixels, this.radarScratch);
      this.texture.needsUpdate = true;
      this.radarTexture.needsUpdate = true;

      this.spottingMap.clear();
      this.hiddenIds.clear();
      let spotted = 0, firingExposed = 0, hidden = 0;
      if (this.mode === "alpha" || this.mode === "bravo") {
        const spec = this.spec;
        const vTerrain: VisibilityTerrain = {
          height: (x, z) => terrain.rawHeight(x, z),
          occluderHeight: (x, z) => sampleOccluderHeight(spec, x, z),
          forestAt: (x, z) => terrain.cover?.forest(x, z) ?? 0,
          inBuilding: (x, y, z) => terrain.buildingAt(x, y, z) >= 0,
          buildingTop: (x, y, z) => {
            const id = terrain.buildingAt(x, y, z);
            const f = id >= 0 ? terrain.building(id) : undefined;
            return f ? (f.rawTop ?? f.top) : null;
          },
        };
        const vis = estimateTeamVisibility(
          scene,
          vTerrain,
          this.mode,
          time,
          this.catalog,
          { ...DEFAULT_VISIBILITY_RULES, assumeRadarWhenMissing: this.assumeRadarWhenMissing },
        );
        for (const [uid, info] of vis) {
          this.spottingMap.set(uid, info);
          if (info.state === "hidden") {
            this.hiddenIds.add(uid);
            hidden++;
          } else if (info.state === "firing_exposed") {
            firingExposed++;
          } else {
            spotted++;
          }
        }
      }
      this.summaryCache = { spotted, firingExposed, hidden, totalEnemies: spotted + firingExposed + hidden };
    }

    this.lastHovered = hoveredId;
    if (timeChanged || selectionChanged || hoverChanged || this.mode === "alpha" || this.mode === "bravo") {
      this.updateSpotIndicators(scene, terrain, time, selectedId, hoveredId, worldPerPixel);
    }
  }

  private updateSpotIndicators(
    scene: ReplayScene,
    terrain: ReplayTerrain,
    time: number,
    selectedId: number | null,
    hoveredId: number | null,
    worldPerPixel: number,
  ) {
    if (!this.showSpotIndicators || (this.mode !== "alpha" && this.mode !== "bravo")) {
      this.spotLines.geometry.setDrawRange(0, 0);
      this.spotRings.count = 0;
      this.spotRings.visible = false;
      return;
    }

    const candidates: { info: UnitVisibility; prio: number }[] = [];
    let ringCount = 0;
    const ringRadius = Math.max(22, Math.min(95, 16 * worldPerPixel));

    for (const info of this.spottingMap.values()) {
      if (info.state === "hidden" || info.spotterId === null) continue;
      const target = scene.byId.get(info.unitId);
      if (target && ringCount < MAX_SPOT_RINGS && sampleTrack(target.track, time, this.posB)) {
        const ty = target.air ? terrain.liftY(this.posB.x, this.posB.y, this.posB.z) : terrain.height(this.posB.x, this.posB.z) + 2.2;
        this.ringMat.makeScale(ringRadius, 1, ringRadius).setPosition(this.posB.x, ty, this.posB.z);
        this.spotRings.setMatrixAt(ringCount, this.ringMat);
        if (info.state === "firing_exposed") this.ringColor.setRGB(1.0, 0.72, 0.22);
        else this.ringColor.setRGB(0.26, 0.94, 1.0);
        this.spotRings.setColorAt(ringCount, this.ringColor);
        ringCount++;
      }
      const isFocus = info.unitId === selectedId || info.unitId === hoveredId || info.spotterId === selectedId || info.spotterId === hoveredId;
      const prio = isFocus ? 10000 : (info.state === "firing_exposed" ? 500 : 220) - (info.distance ?? 2000) * 0.04;
      candidates.push({ info, prio });
    }

    this.spotRings.count = ringCount;
    this.spotRings.visible = ringCount > 0;
    if (ringCount > 0) {
      this.spotRings.instanceMatrix.needsUpdate = true;
      this.spotRings.instanceColor!.needsUpdate = true;
    }

    candidates.sort((a, b) => b.prio - a.prio);
    let rayCount = 0;
    const posArr = this.spotPositions.array as Float32Array;
    const colArr = this.spotColors.array as Float32Array;

    for (const { info, prio } of candidates) {
      if (rayCount >= MAX_SPOT_RAYS) break;
      if (prio < 1000 && rayCount >= 14) break;
      const spotter = scene.byId.get(info.spotterId!);
      const target = scene.byId.get(info.unitId);
      if (!spotter || !target) continue;
      if (!sampleTrack(spotter.track, time, this.posA) || !sampleTrack(target.track, time, this.posB)) continue;

      const ax = this.posA.x, az = this.posA.z;
      const bx = this.posB.x, bz = this.posB.z;
      const ay = spotter.air ? terrain.liftY(ax, this.posA.y, az) : terrain.height(ax, az) + 10;
      const by = target.air ? terrain.liftY(bx, this.posB.y, bz) : terrain.height(bx, bz) + 10;
      const dist = Math.hypot(bx - ax, bz - az);
      const lift = Math.min(75, Math.max(18, dist * 0.045));

      const isFocus = prio >= 1000;
      const r0 = info.state === "firing_exposed" ? 1.0 : isFocus ? 1.0 : 0.22;
      const g0 = info.state === "firing_exposed" ? 0.68 : isFocus ? 0.90 : 0.88;
      const b0 = info.state === "firing_exposed" ? 0.16 : isFocus ? 0.36 : 1.0;

      for (let seg = 0; seg < ARC_SEGMENTS; seg++) {
        const t0 = seg / ARC_SEGMENTS;
        const t1 = (seg + 1) / ARC_SEGMENTS;
        const x0 = ax + (bx - ax) * t0, z0 = az + (bz - az) * t0;
        const x1 = ax + (bx - ax) * t1, z1 = az + (bz - az) * t1;
        const y0 = ay + (by - ay) * t0 + Math.sin(t0 * Math.PI) * lift;
        const y1 = ay + (by - ay) * t1 + Math.sin(t1 * Math.PI) * lift;
        const o = (rayCount * ARC_SEGMENTS + seg) * 6;
        posArr[o] = x0; posArr[o + 1] = y0; posArr[o + 2] = z0;
        posArr[o + 3] = x1; posArr[o + 4] = y1; posArr[o + 5] = z1;
        const w0 = 0.48 + 0.52 * t0;
        const w1 = 0.48 + 0.52 * t1;
        colArr[o] = r0 * w0; colArr[o + 1] = g0 * w0; colArr[o + 2] = b0 * w0;
        colArr[o + 3] = r0 * w1; colArr[o + 4] = g0 * w1; colArr[o + 5] = b0 * w1;
      }
      rayCount++;
    }
    this.spotPositions.needsUpdate = true;
    this.spotColors.needsUpdate = true;
    this.spotLines.geometry.setDrawRange(0, rayCount * ARC_SEGMENTS * 2);
  }

  private clearMesh() {
    if (this.mesh) {
      this.root.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.material?.dispose();
      this.texture?.dispose();
      this.radarTexture?.dispose();
      this.mesh = null;
      this.material = null;
      this.texture = null;
      this.radarTexture = null;
    }
  }

  dispose() {
    this.clearMesh();
    this.camRing.geometry.dispose();
    (this.camRing.material as ShaderMaterial).dispose();
    this.spotLines.geometry.dispose();
    (this.spotLines.material as LineBasicMaterial).dispose();
    this.spotRings.geometry.dispose();
    (this.spotRings.material as ShaderMaterial).dispose();
    this.root.removeFromParent();
  }
}
