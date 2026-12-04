// 3D 沙盘真实点亮单位视野层 v2（384×384 600 射线 3 档通视 + 防空雷达包络 + 高拱点亮连线 + 目标定位环）：
// 1. 将地形高程、实体建筑/机库顶高（occluders）与 3m 林地掩体光栅化到 384×384（~23m/格）通视网格；
// 2. 用 600 射线极坐标地平线追踪 + 抗锯齿平滑计算三档视野：
//    - R/G 通道 0 = 山脊/建筑/深林硬遮挡盲区；1..138 = 林地/建成区隐蔽衰减区（步兵/侦察难被点亮）；155..255 = 敞开直视区；
//    - B 通道 = 选中单单位的精确 Alt 式通视扇面；
//    - A 通道 = 防空单位（SAM / SHORAD）的地形遮蔽雷达包络（着色器绘成虚线战术雷达弧，与地面光学视野清晰区分）；
// 3. 同步计算全图敌方单位真实点亮状态（spotted / firing_exposed / hidden），驱动 3D 模型与兵牌真幽灵化、
//    高拱 3D 点亮通视线（不穿地形）与被点亮目标地面锁定环。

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
  estimateTeamVisibility,
  type UnitVisibility,
  type VisibilityCatalog,
  type VisibilityTerrain,
} from "../analysis/visibility";
import { TerrainClass } from "./cover";
import { sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "./scene";
import type { Bounds, BuildingFootprint, ReplayTerrain } from "./terrain";
import type { ReplayTheme } from "./theme";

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
  groundOptics: number;
  radarRange: number;
  air: boolean;
  /** 高空固定翼（非专用侦察无人机）不画全图透视地面圆，仅用于点亮判定。 */
  fixedWingNonRecon?: boolean;
  selected?: boolean;
}

export interface VisionSpottingSummary {
  spotted: number;
  firingExposed: number;
  hidden: number;
  totalEnemies: number;
}

const GROUND_OPTICS: Record<string, number> = {
  drone: 2900,
  rotorDrone: 2150,
  jet: 1350,
  attackJet: 1650,
  bomber: 1200,
  transportPlane: 1100,
  attackHeli: 1850,
  helicopter: 1550,
  heavyTransportHeli: 1400,
  sniperTeam: 2400,
  reconFoot: 2200,
  recon: 2250,
  reconIfv: 2100,
  reconTank: 1950,
  specOps: 1950,
  atgmCarrier: 1600,
  ifv: 1550,
  tank: 1450,
  shorad: 1450,
  airDefense: 1350,
  atgmTeam: 1550,
  manpadsTeam: 1450,
  assaultInfantry: 1300,
  infantry: 1250,
  artillery: 1050,
  mlrs: 1050,
  mortar: 1050,
  tacticalMissile: 1000,
  transport: 1100,
  supply: 950,
  other: 1100,
};

const RADAR_RANGE: Record<string, number> = {
  airDefense: 3600,
  shorad: 2400,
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

const RADAR_RAYS = 240;
const RADAR_COS = new Float32Array(RADAR_RAYS);
const RADAR_SIN = new Float32Array(RADAR_RAYS);
for (let i = 0; i < RADAR_RAYS; i++) {
  const a = (i / RADAR_RAYS) * Math.PI * 2;
  RADAR_COS[i] = Math.cos(a);
  RADAR_SIN[i] = Math.sin(a);
}

export function unitVisionSpecs(unit: SceneUnit): { groundOptics: number; radarRange: number; fixedWingNonRecon: boolean } {
  return {
    groundOptics: GROUND_OPTICS[unit.model] ?? 1250,
    radarRange: RADAR_RANGE[unit.model] ?? 0,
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

/** 轻量 3×3 抗锯齿平滑，抹平单格射线锯齿与毛刺，同时保持建筑/山脊硬阴影不泄光。 */
function smoothChannels(rgba: Uint8Array, scratch: Uint8Array, size: number) {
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
      for (let ch = 0; ch < 3; ch++) {
        const cv = scratch[c + ch];
        // 保留真正完全遮挡的核心阴影，避免把建筑背后的黑影糊亮；其余边界做十字柔化去锯齿
        const avg = (cv * 4 + scratch[l + ch] + scratch[r + ch] + scratch[u + ch] + scratch[d + ch]) >> 3;
        rgba[c + ch] = cv === 0 && avg < 48 ? 0 : avg;
      }
    }
  }
}

/**
 * 384×384 逐格极坐标地平线射线通视解算（Polar Horizon Raycast）：
 * - R = Alpha 阵营三档光学通视（0 盲区 / 1..138 林地与建成区隐蔽衰减 / 155..255 敞开直视）
 * - G = Bravo 阵营三档光学通视
 * - B = 当前选中单单位精确 Alt 式通视扇面
 * - A = 防空单位（SAM/SHORAD）地形遮蔽雷达探测包络（用于虚线雷达环）
 */
export function computeVisionGrid(
  spec: VisionGridSpec,
  units: readonly VisionUnitInput[],
  rgbaOut: Uint8Array,
  scratchOut?: Uint8Array,
) {
  const { size, bounds, heights, occluders, forests, built } = spec;
  const w = Math.max(1, bounds.xmax - bounds.xmin);
  const d = Math.max(1, bounds.zmax - bounds.zmin);
  const cellW = w / size;
  const cellD = d / size;
  const stepM = Math.min(cellW, cellD) * 0.88;
  const invW = size / w;
  const invD = size / d;

  rgbaOut.fill(0);

  for (const u of units) {
    const channel = u.team === "alpha" ? 0 : 1;
    const writeSelected = !!u.selected;
    const eyeY = u.y;

    // 1. 防空雷达包络写入 A 通道（仅针对 35m 以上低空直升机/战机受大山脊遮蔽，不与地面光学混在一起）
    if (u.radarRange > 0) {
      const rMax = u.radarRange;
      const rStep = stepM * 1.45;
      const rSteps = Math.max(2, Math.ceil(rMax / rStep));
      const rSoft = rMax * 0.82;
      const sgx = Math.floor((u.x - bounds.xmin) * invW);
      const sgz = Math.floor((u.z - bounds.zmin) * invD);
      if (sgx >= 0 && sgx < size && sgz >= 0 && sgz < size) {
        rgbaOut[(sgz * size + sgx) * 4 + 3] = 255;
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
          // 低空直升机巡航高度（地表 + 45m）若高于山脊地平线，则落在防空雷达覆盖内
          const airSlope = (gY + 45 - (eyeY + 3)) / dist;
          const terrainSlope = (gY - (eyeY + 3)) / dist;
          if (airSlope >= maxSlope - 0.002) {
            const fade = dist <= rSoft ? 1 : Math.max(0, 1 - (dist - rSoft) / Math.max(1, rMax - rSoft));
            const rv = Math.round(fade * 255);
            const off = idx * 4 + 3;
            if (rv > rgbaOut[off]) rgbaOut[off] = rv;
          }
          if (s >= 2 && terrainSlope > maxSlope) maxSlope = terrainSlope;
        }
      }
    }

    // 过境战斗机/轰炸机除非被选中，否则不在地面画光学扇面（仍参与真实点亮计算）
    if (u.fixedWingNonRecon && !u.selected) continue;
    const opticsR = u.groundOptics;
    if (opticsR <= 0) continue;

    const opticsOpenEnd = opticsR * 0.80;
    const maxSteps = Math.max(2, Math.ceil(opticsR / stepM));

    // 先照亮自身脚下 1 格
    const sgx0 = Math.floor((u.x - bounds.xmin) * invW);
    const sgz0 = Math.floor((u.z - bounds.zmin) * invD);
    if (sgx0 >= 0 && sgx0 < size && sgz0 >= 0 && sgz0 < size) {
      const o0 = (sgz0 * size + sgx0) * 4;
      rgbaOut[o0 + channel] = 255;
      if (writeSelected) rgbaOut[o0 + 2] = 255;
    }

    // 600 条射线逐格追踪山脊/楼顶最大仰角（maxSlope）与林地穿透深度（forestDepth）
    for (let r = 0; r < NUM_RAYS; r++) {
      const dx = RAY_COS[r] * stepM;
      const dz = RAY_SIN[r] * stepM;
      let maxSlope = -1e9;
      let forestDepth = 0;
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
        const targetSlope = (groundY + 2.2 - eyeY) / dist;
        const occSlope = (occY - eyeY) / dist;
        const isBuildingCell = occY > groundY + 2.2;
        const inCoverCell = forests[idx] > 95 || built[idx] > 140;

        if (!u.air) {
          if (!hitWall && targetSlope >= maxSlope - 0.0014) {
            const distFactor = dist <= opticsOpenEnd ? 1 : Math.max(0, 1 - (dist - opticsOpenEnd) / Math.max(1, opticsR - opticsOpenEnd));
            // 编码三档语义：敞开区 168..255，林地/建成区隐蔽衰减或近距边缘 64..132
            let val: number;
            if (inCoverCell || forestDepth > 22) {
              const coverAtten = Math.max(0.28, 1 - (forestDepth / 135) * 0.72);
              val = Math.round(distFactor * coverAtten * 132);
            } else {
              val = Math.round(distFactor > 0.35 ? 168 + (distFactor - 0.35) / 0.65 * 87 : distFactor / 0.35 * 130);
            }
            const off = idx * 4;
            if (val > rgbaOut[off + channel]) rgbaOut[off + channel] = val;
            if (writeSelected && val > rgbaOut[off + 2]) rgbaOut[off + 2] = val;
          }
          if (s >= 2 && occSlope > maxSlope) maxSlope = occSlope;
          if (s >= 2 && isBuildingCell && occY > eyeY + 1.2) hitWall = true;
          if (s >= 2 && forests[idx] > 90 && (groundY + 14 > eyeY + maxSlope * dist || groundY + 14 > eyeY)) {
            forestDepth += (forests[idx] / 255) * stepM;
            if (forestDepth >= 135) break;
          }
        } else {
          // 空中单位（直升机/侦察无人机）：可越过矮楼，但仍受高大山脊遮挡，且林地/建成区落入隐蔽衰减档
          if (targetSlope >= maxSlope - 0.001) {
            const coverPenalty = forests[idx] > 110 ? 0.45 : built[idx] > 140 ? 0.58 : 1.0;
            const effR = opticsR * coverPenalty;
            if (dist <= effR) {
              const effSoft = effR * 0.76;
              const distFactor = dist <= effSoft ? 1 : Math.max(0, 1 - (dist - effSoft) / Math.max(1, effR - effSoft));
              const val = inCoverCell
                ? Math.round(distFactor * 128)
                : Math.round(distFactor > 0.35 ? 170 + (distFactor - 0.35) / 0.65 * 85 : distFactor / 0.35 * 130);
              const off = idx * 4;
              if (val > rgbaOut[off + channel]) rgbaOut[off + channel] = val;
              if (writeSelected && val > rgbaOut[off + 2]) rgbaOut[off + 2] = val;
            }
          }
          if (s >= 2 && occSlope > maxSlope) maxSlope = occSlope;
        }
      }
    }
  }

  if (scratchOut && scratchOut.length === rgbaOut.length) {
    smoothChannels(rgbaOut, scratchOut, size);
  }
}

function overlayMaterial(tex: DataTexture, theme: ReplayTheme, gridSize: number) {
  return new ShaderMaterial({
    uniforms: {
      uMap: { value: tex },
      uMode: { value: 0 },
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
      uniform int uMode;
      uniform float uTexel;
      uniform vec3 uAlphaColor;
      uniform vec3 uBravoColor;
      varying vec2 vUv;
      varying vec2 vWorldXZ;

      // 5-tap 柔和采样，彻底消除 23m 网格的锯齿台阶感
      vec4 sampleSmooth(vec2 uv) {
        vec4 c = texture2D(uMap, uv) * 0.44;
        c += texture2D(uMap, uv + vec2(uTexel, 0.0)) * 0.14;
        c += texture2D(uMap, uv - vec2(uTexel, 0.0)) * 0.14;
        c += texture2D(uMap, uv + vec2(0.0, uTexel)) * 0.14;
        c += texture2D(uMap, uv - vec2(0.0, uTexel)) * 0.14;
        return c;
      }

      // 屏幕空间 1.25px 锐利战术等值线（不随视距变粗或起锯齿霓虹晕边）
      float hairline(float field, float threshold, float pxWidth) {
        float w = max(fwidth(field), 0.004) * pxWidth;
        return 1.0 - smoothstep(0.0, w, abs(field - threshold));
      }

      void main() {
        if (uMode == 0) discard;
        // 与地形边缘收边对齐，杜绝顶部/右侧硬裁切
        float edgeQ = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
        float edgeFade = smoothstep(0.008, 0.030, edgeQ);
        if (edgeFade < 0.01) discard;

        vec4 s = sampleSmooth(vUv);
        float aVis = s.r;
        float bVis = s.g;
        float selVis = s.b;
        float radar = s.a;

        // 隐蔽区大尺度战术斜纹（62m 周期 + 严格 fwidth 远距淡出，近景清晰、远景平滑为均一隐蔽薄雾，零颗粒闪烁）
        float stripeCoord = (vWorldXZ.x + vWorldXZ.y) * 0.016;
        float hatchFade = 1.0 - smoothstep(0.06, 0.22, fwidth(stripeCoord));
        float hatch = smoothstep(0.35, 0.72, sin(stripeCoord * 6.28318)) * hatchFade;
        // 防空雷达虚线边界
        float dashCoord = (vWorldXZ.x - vWorldXZ.y) * 0.018;
        float radarDash = step(0.0, sin(dashCoord * 6.28318));
        float radarLine = hairline(radar, 0.34, 1.45) * radarDash;

        if (uMode == 1 || uMode == 2) {
          float vis = uMode == 1 ? aVis : bVis;
          vec3 teamCol = uMode == 1 ? vec3(0.28, 0.82, 1.0) : vec3(1.0, 0.34, 0.38);

          // 三档区分：
          // 1) 硬盲区 (vis < 0.18)：半透明深灰蓝迷雾 (0.43)，保留底图山脊/建筑/林线可读性
          // 2) 林地/城建隐蔽衰减区 (0.18..0.56)：淡灰青薄雾 + 轻斜纹，标明“看得到掩体但隐蔽步兵难被点亮”
          // 3) 敞开直视区 (vis > 0.56)：几乎完全透明还原地图本色，仅在外缘勾一道 1.25px 细亮线
          float openMask = smoothstep(0.52, 0.64, vis);
          float coverMask = smoothstep(0.14, 0.24, vis) * (1.0 - openMask);
          float fogMask = 1.0 - smoothstep(0.12, 0.24, vis);

          float outerEdge = hairline(vis, 0.19, 1.25);
          float openEdge = hairline(vis, 0.58, 1.0) * 0.45;

          vec3 col = vec3(0.014, 0.024, 0.044);
          float alpha = fogMask * 0.43;

          // 林地/掩体隐蔽区叠轻柔斜纹（远距自动平滑为均一隐蔽薄雾）
          if (coverMask > 0.01) {
            float cAlpha = coverMask * (0.15 + 0.032 * hatch);
            vec3 cCol = mix(vec3(0.05, 0.11, 0.17), teamCol, 0.16 + 0.12 * hatch);
            col = mix(col, cCol, coverMask);
            alpha = max(alpha, cAlpha);
          }

          // 敞开区保持清澈通透，仅微提一点战术清亮度
          if (openMask > 0.01) {
            col = mix(col, teamCol, openMask * 0.85);
            alpha = mix(alpha, 0.045, openMask);
          }

          // 锐利细轮廓线
          float lineA = max(outerEdge * 0.72, openEdge * 0.48);
          if (lineA > 0.01) {
            col = mix(col, mix(teamCol, vec3(1.0), 0.28), clamp(lineA * 1.25, 0.0, 1.0));
            alpha = max(alpha, lineA);
          }

          // 防空雷达虚线弧（青/琥珀战术雷达色，明显区别于地面光学视野）
          if (radarLine > 0.05) {
            vec3 rCol = uMode == 1 ? vec3(0.42, 0.96, 0.86) : vec3(1.0, 0.66, 0.30);
            col = mix(col, rCol, 0.85);
            alpha = max(alpha, radarLine * 0.58);
          }

          // 选中单单位的暖金色 Alt 式精确通视扇面
          if (selVis > 0.15) {
            float selOpen = smoothstep(0.50, 0.62, selVis);
            float selCover = smoothstep(0.15, 0.24, selVis) * (1.0 - selOpen);
            float selRim = hairline(selVis, 0.20, 1.55);
            vec3 gold = vec3(1.0, 0.86, 0.32);
            vec3 amberCover = vec3(0.95, 0.62, 0.22);
            float selFill = selOpen * 0.17 + selCover * (0.10 + 0.06 * hatch);
            vec3 selCol = mix(amberCover, gold, selOpen);
            col = mix(col, selCol, clamp(selFill * 3.5 + selRim, 0.0, 1.0));
            alpha = max(alpha, max(selFill, selRim * 0.82));
          }

          alpha *= edgeFade;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col, alpha);
        } else {
          // 双方对照模式：高对比清澈配色（Alpha 亮天蓝 / Bravo 鲜赤红 / 交叠争夺区通透明亮暖白金）
          float aOn = smoothstep(0.16, 0.28, aVis);
          float bOn = smoothstep(0.16, 0.28, bVis);
          float both = aOn * bOn;
          float onlyA = aOn * (1.0 - bOn);
          float onlyB = bOn * (1.0 - aOn);
          float fog = (1.0 - max(aOn, bOn)) * 0.44;

          float rimA = hairline(aVis, 0.22, 1.35) * (1.0 - bOn * 0.45);
          float rimB = hairline(bVis, 0.22, 1.35) * (1.0 - aOn * 0.45);
          float rimBoth = hairline(min(aVis, bVis), 0.22, 1.25);

          vec3 aCol = vec3(0.16, 0.72, 1.0);
          vec3 bCol = vec3(1.0, 0.26, 0.34);
          vec3 bothCol = vec3(1.0, 0.94, 0.72);

          vec3 col = vec3(0.014, 0.024, 0.044) * fog
            + aCol * (onlyA * 0.24 + rimA * 0.72)
            + bCol * (onlyB * 0.24 + rimB * 0.72)
            + bothCol * (both * 0.13 + rimBoth * 0.58);
          float alpha = clamp(max(fog, max(max(onlyA * 0.24 + rimA * 0.65, onlyB * 0.24 + rimB * 0.65), max(both * 0.13, rimBoth * 0.52))), 0.0, 0.78);

          if (radarLine > 0.05) {
            col = mix(col / max(alpha, 0.001), vec3(0.72, 0.92, 1.0), 0.65) * max(alpha, 0.42);
            alpha = max(alpha, radarLine * 0.42);
          }

          if (selVis > 0.15) {
            float selRim = hairline(selVis, 0.20, 1.55);
            vec3 baseRgb = col / max(alpha, 0.001);
            col = mix(baseRgb, vec3(1.0, 0.88, 0.36), clamp(selRim * 0.9 + 0.22, 0.0, 1.0));
            alpha = max(alpha, max(0.18, selRim * 0.82)) * edgeFade;
            gl_FragColor = vec4(col, alpha);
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

/** 3D 沙盘真实点亮单位视野、建筑/林地/地形三档通视阴影、高拱点亮连线与目标锁定环。 */
export class VisionOverlay {
  readonly root = new Group();
  private mode: VisionMode = "off";
  private spec: VisionGridSpec | null = null;
  private mesh: Mesh | null = null;
  private material: ShaderMaterial | null = null;
  private texture: DataTexture | null = null;
  private pixels = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
  private scratch = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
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

    // 6 段微拱 3D 点亮连线（关闭深度测试，绝不被地形起伏或楼房遮断，清晰标示“谁点亮了谁”）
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

    // 被点亮敌军脚下定位环（青色 = 光学点亮，琥珀色 = 开火暴露），一眼区分已点亮目标与迷雾幽灵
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
  get trackedCameraPlayer(): number | null { return this.camPlayerId; }
  get hiddenUnits(): ReadonlySet<number> { return this.hiddenIds; }
  get spotting(): ReadonlyMap<number, UnitVisibility> { return this.spottingMap; }
  get summary(): Readonly<VisionSpottingSummary> { return this.summaryCache; }

  setCatalog(catalog?: VisibilityCatalog) {
    this.catalog = catalog;
    this.lastTime = -Infinity;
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
    const singleTeam = this.mode === "alpha" || this.mode === "bravo";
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

  setTerrain(terrain: ReplayTerrain) {
    this.clearMesh();
    const spec = buildVisionGridSpec(terrain, GRID_SIZE);
    this.spec = spec;
    const { bounds } = spec;
    const w = bounds.xmax - bounds.xmin;
    const d = bounds.zmax - bounds.zmin;
    const geo = new PlaneGeometry(w, d, 144, 144).rotateX(-Math.PI / 2).translate(bounds.xmin + w / 2, 0, bounds.zmin + d / 2);
    const pos = geo.getAttribute("position");
    const uv = geo.getAttribute("uv");
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      pos.setY(i, terrain.height(x, z) + 1.2);
      uv.setXY(i, (x - bounds.xmin) / w, (z - bounds.zmin) / d);
    }
    const tex = new DataTexture(this.pixels, spec.size, spec.size, RGBAFormat, UnsignedByteType);
    tex.magFilter = LinearFilter;
    tex.minFilter = LinearFilter;
    tex.needsUpdate = true;

    const mat = overlayMaterial(tex, this.theme, spec.size);
    mat.uniforms.uMode.value = this.mode === "alpha" ? 1 : this.mode === "bravo" ? 2 : this.mode === "both" ? 3 : 0;
    const mesh = new Mesh(geo, mat);
    mesh.renderOrder = 0.5;
    mesh.frustumCulled = false;
    mesh.visible = this.mode !== "off";
    this.mesh = mesh;
    this.material = mat;
    this.texture = tex;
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

    if (this.mode === "off" || !this.spec || !this.texture) return;
    const selectionChanged = selectedId !== this.lastSelected;
    const hoverChanged = hoveredId !== this.lastHovered;
    const timeChanged = Math.abs(time - this.lastTime) >= 0.45;

    if (timeChanged || selectionChanged) {
      this.lastTime = time;
      this.lastSelected = selectedId;
      const active: VisionUnitInput[] = [];
      for (const u of scene.units) {
        const team = this.teamOfPlayer.get(u.player);
        if (!team) continue;
        if (this.mode === "alpha" && team !== "alpha") continue;
        if (this.mode === "bravo" && team !== "bravo") continue;
        if (unitPhase(u, time).phase !== "alive") continue;
        if (!sampleTrack(u.track, time, this.posA)) continue;
        const ground = terrain.rawHeight(this.posA.x, this.posA.z);
        const specs = unitVisionSpecs(u);
        const bId = u.foot ? terrain.buildingAt(this.posA.x, this.posA.y, this.posA.z) : -1;
        const bFoot = bId >= 0 ? terrain.building(bId) : undefined;
        // 驻守高楼的步兵/侦察兵使用真实楼顶高程 + 1.5m 作为眼高，可越过低矮民房与树冠
        const eyeY = u.air
          ? Math.max(this.posA.y, ground + 25)
          : bFoot
            ? Math.max(ground + 7, (bFoot.rawTop ?? bFoot.top) + 1.5)
            : ground + (u.foot ? 2.2 : 3.2);
        active.push({
          id: u.id,
          team,
          x: this.posA.x,
          y: eyeY,
          z: this.posA.z,
          groundOptics: specs.groundOptics,
          radarRange: specs.radarRange,
          air: u.air,
          fixedWingNonRecon: specs.fixedWingNonRecon,
          selected: u.id === selectedId,
        });
      }
      computeVisionGrid(this.spec, active, this.pixels, this.scratch);
      this.texture.needsUpdate = true;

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
        const vis = estimateTeamVisibility(scene, vTerrain, this.mode, time, this.catalog);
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
    if (this.mode !== "alpha" && this.mode !== "bravo") {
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
        // 从侦察方微柔渐亮至被点亮敌军端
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
      this.mesh = null;
      this.material = null;
      this.texture = null;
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
