// 地形与建筑。两种来源共用同一套材质：
// - 烘焙高度场与独立的建筑模型包，或预览用的虚构地图；
// - 地图导出工具生成的低多边形 GLB（docs/validation/replay-map-assets.md），坐标为 (Unity X, Unity Y, −Unity Z)。
// 建筑按模板实例化，同一模板一次绘制；地形是一张网格。
// 每栋建筑记下占地矩形，用来判断步兵是否驻守在里面；驻守的建筑染上玩家色并描边。
// 大型地物（油罐、储气球罐等）和建筑同样画法，但进不去，不记占地。

import {
  BoxGeometry,
  BufferGeometry,
  Color,
  DataTexture,
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  LinearFilter,
  Matrix4,
  Mesh,
  PlaneGeometry,
  Quaternion,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector3,
  type Texture,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

import type { CoverMap } from "./cover";
import { buildingMaterial, buildingOutlineMaterial, terrainMaterial, type LightUniforms } from "./materials";
import { roadGeometry } from "./roads";
import { edgeDirections } from "./models";
import type { ReplayTheme } from "./theme";

export interface Bounds { xmin: number; xmax: number; zmin: number; zmax: number }

/** 一栋建筑的占地：中心、两条水平轴（单位向量）与半长，视觉底/顶高度及原始游戏世界底/顶高度。 */
export interface BuildingFootprint {
  x: number; z: number; ux: number; uz: number; vx: number; vz: number; hx: number; hz: number;
  base: number; top: number;
  rawBase?: number; rawTop?: number;
}

export interface ReplayTerrain {
  root: Group;
  bounds: Bounds;
  /** 视觉渲染高度（含自适应地形起伏增强，供地形/道路/地面单位/光斑/选中圈统一贴合）。 */
  height(x: number, z: number): number;
  /** 原始游戏物理高程（未夸大，供建筑驻守、通视 LOS 射线与反外挂检测使用）。 */
  rawHeight(x: number, z: number): number;
  /** 将原始游戏世界 Y 坐标按同一地表起伏增量抬升到视觉空间，确保空中单位与导弹绝不穿山。 */
  liftY(x: number, rawY: number, z: number): number;
  /** 本张地图采用的高程视觉夸张倍率。 */
  readonly reliefScale: number;
  /** 动态调节地形立体起伏倍率（默认 1.0；同步更新地形、建筑、道路与烘焙光影，保持原始物理高程不变）。 */
  setReliefMultiplier?(multiplier: number): void;
  /** 开关或调节烘焙山体/建筑软阴影与接触 AO 强度（0..1）。 */
  setShadowStrength?(strength: number): void;
  /** 开关战术坐标网格与地形等高线。 */
  setOverlays?(opts: { grid?: boolean; contours?: boolean }): void;
  buildings: number;
  triangles: number;
  /** 点落在某栋建筑的占地内、并且高出地面（驻守的步兵被放在楼层上）时返回建筑编号，否则 −1。 */
  buildingAt(x: number, y: number, z: number): number;
  building(id: number): BuildingFootprint | undefined;
  /** 全部实体建筑与大型机库/地物的占地与顶高，供真实通视（LOS）阴影计算使用。 */
  readonly occluders: readonly BuildingFootprint[];
  /** 本帧有人驻守的建筑及驻守方颜色；与上一帧相同时不改缓冲。 */
  setGarrisons(garrisons: Map<number, Color>): void;
  /** 每帧调用：描边按屏幕像素换算。 */
  frame(worldPerPixel: number): void;
  setBuildingDestructions(events: [number, number][]): void;
  sampleBuildings(time: number): void;
  addRoads(bytes: ArrayBuffer): Promise<void>;
  setCover(cover: CoverMap | null): void;
  readonly cover: CoverMap | null;
  setTheme(theme: ReplayTheme): void;
  dispose(): void;
}

export interface BuildingBox { x: number; z: number; w: number; l: number; h: number; yaw: number }

export interface BuildingTemplate { geometry: BufferGeometry; matrices: Matrix4[]; enterable: boolean }

/** 每个模板在 GLB 里只有一个节点，位置、旋转和缩放来自游戏的实例表。 */
export async function loadBuildingTemplates(bytes: ArrayBuffer): Promise<BuildingTemplate[]> {
  const { scene } = await new GLTFLoader().parseAsync(bytes, "");
  scene.updateMatrixWorld(true);
  const templates: BuildingTemplate[] = [];
  scene.traverse(obj => {
    if (!(obj instanceof Mesh)) return;
    if (!(obj instanceof InstancedMesh)) throw new Error(`建筑模型缺少实例数据：${obj.name}`);
    const matrices: Matrix4[] = [];
    for (let i = 0; i < obj.count; i++) {
      const matrix = new Matrix4();
      obj.getMatrixAt(i, matrix);
      matrices.push(matrix.premultiply(obj.matrixWorld));
    }
    templates.push({ geometry: obj.geometry, matrices, enterable: !obj.name.startsWith("decor_") });
  });
  return templates;
}

/** 规则网格上的双线性高度查询。 */
function gridHeight(bounds: Bounds, n: number, samples: Float32Array, triangular = false) {
  const dx = (bounds.xmax - bounds.xmin) / n, dz = (bounds.zmax - bounds.zmin) / n;
  return (x: number, z: number) => {
    const u = Math.min(Math.max((x - bounds.xmin) / dx, 0), n - 1e-4);
    const v = Math.min(Math.max((z - bounds.zmin) / dz, 0), n - 1e-4);
    const i = Math.floor(u), j = Math.floor(v), fx = u - i, fz = v - j;
    const at = (a: number, b: number) => samples[a + b * (n + 1)];
    if (triangular) {
      const nw = at(i, j), ne = at(i + 1, j), sw = at(i, j + 1), se = at(i + 1, j + 1);
      return fx + fz <= 1 ? nw + fx * (ne - nw) + fz * (sw - nw)
        : se + (1 - fx) * (sw - se) + (1 - fz) * (ne - se);
    }
    const top = at(i, j) + (at(i + 1, j) - at(i, j)) * fx;
    const bottom = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * fx;
    return top + (bottom - top) * fz;
  };
}

function flatNormals(g: BufferGeometry) {
  const out = g.index ? g.toNonIndexed() : g.clone();
  for (const name of Object.keys(out.attributes)) if (name !== "position") out.deleteAttribute(name);
  out.computeVertexNormals();
  return out;
}

const triangles = (g: BufferGeometry) => (g.index ? g.index.count : g.getAttribute("position").count) / 3;

/**
 * 分位感知软膝非线性地形起伏雕刻：
 * - 真实战场图常因地图四角孤立山崖拉大 min..max（如 Central Village 边峰 268m，而 90% 交战区仅 100..145m；
 *   River / Baltiisk / Coal Mountain 交战区核心高差更仅 3..18m），线性压缩会把交战区压扁成纸片。
 * - 在核心可玩高程带（p5..p95）内采用充沛且忠于比例的线性雕刻（目标视觉高差 ~130–240m），
 *   超出 p95 的边角孤峰与低于 p5 的深槽用 C1 平滑双曲正切软膝（tanh）自然收束，既无折点又绝不刺出尖峰；
 * - 返回 shadeMin / shadeMax 供着色器将明暗高程渐变聚焦于交战区（p5..p95），显著拉开丘陵与河谷层次。
 */
export function computeReliefTransform(
  samples: Float32Array,
  multiplier = 1.0,
  seaMask?: Uint8Array,
) {
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    const y = samples[i];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const span = maxY - minY;
  if (!Number.isFinite(span) || span < 0.5) {
    const base = Number.isFinite(minY) ? minY : 0;
    return { baseY: base, scale: 1, minVis: base, maxVis: base, shadeMin: base, shadeMax: base, p5: base, p95: base, mapY: (y: number) => y };
  }
  // 采样约 4096 点估计陆地可玩核心高差（p5..p95）；沿海图剔除 class 5 海面，防止 69% 平海拉低 p95 导致陆地过度放大
  const hasSea = !!seaMask && seaMask.length === samples.length;
  const sub: number[] = [];
  if (hasSea) {
    let landCount = 0;
    for (let i = 0; i < samples.length; i++) if (!seaMask[i]) landCount++;
    if (landCount >= 32) {
      const step = Math.max(1, Math.floor(landCount / 4096));
      let seen = 0;
      for (let i = 0; i < samples.length; i++) {
        if (seaMask[i]) continue;
        if (seen % step === 0) sub.push(samples[i]);
        seen++;
      }
    }
  }
  if (sub.length < 32) {
    sub.length = 0;
    const step = Math.max(1, Math.floor(samples.length / 4096));
    for (let i = 0; i < samples.length; i += step) sub.push(samples[i]);
  }
  sub.sort((a, b) => a - b);
  const p5 = sub[Math.floor(sub.length * 0.05)] ?? minY;
  const p95 = sub[Math.floor(sub.length * 0.95)] ?? maxY;
  const coreSpan = Math.max(1.5, p95 - p5);

  const mult = Math.max(0, Math.min(2.5, multiplier));
  if (mult <= 0.05) {
    return {
      baseY: minY,
      scale: 1,
      minVis: minY,
      maxVis: maxY,
      shadeMin: p5,
      shadeMax: Math.max(p95, p5 + 1),
      p5,
      p95,
      mapY: (y: number) => y,
    };
  }

  // 核心区视觉高差目标：平坦/河谷图给足雕刻倍率（5.5–7.5×），丘陵图给 3.5–4.1×（视觉核心 ~175–205m），立体而自然无峭壁拉扯
  const targetCore = Math.min(205, 105 + coreSpan * 1.95);
  const baseCoreScale = Math.max(2.5, Math.min(7.5, targetCore / Math.max(coreSpan, 2.2)));
  const scale = Math.max(1.0, Math.min(11.0, baseCoreScale * mult));

  const visP95 = p5 + (p95 - p5) * scale;
  const highCap = Math.max(135, 225 * Math.max(0.55, mult));
  const lowCap = Math.max(65, 110 * Math.max(0.55, mult));

  const mapY = (y: number) => {
    if (y > p95) {
      return visP95 + highCap * Math.tanh(((y - p95) * scale) / highCap);
    }
    if (y < p5) {
      return p5 - lowCap * Math.tanh(((p5 - y) * scale) / lowCap);
    }
    return p5 + (y - p5) * scale;
  };
  const minVis = mapY(minY);
  const maxVis = mapY(maxY);
  return {
    baseY: minY,
    scale,
    minVis,
    maxVis,
    shadeMin: minVis + (p5 - minVis) * 0.45,
    shadeMax: visP95 + Math.min(45, (maxVis - visP95) * 0.28),
    p5,
    p95,
    mapY,
  };
}

/**
 * 载入期一次性烘焙 768×768 高清地形/建筑光影细节贴图（约 20ms，运行期仅 1 次 texture2D 零额外通道开销）：
 * - R/G：高分辨率 Sobel 平滑地表法线（~11.7m/像素，微丘、堤岸与山脊坡折丝滑细腻）
 * - B  ：三尺度地形凹凸环境遮蔽（近距沟壑微曲率 + 中距坡脚/山谷 AO + 建筑群街道接触 AO，山脊略提亮）
 * - A  ：沿太阳方向的 13 点地形山脊 + 实体建筑软投射阴影
 */
export function bakeTerrainDetailTexture(
  bounds: Bounds,
  visHeight: (x: number, z: number) => number,
  occluders: readonly BuildingFootprint[],
  size = 768,
): DataTexture {
  const w = Math.max(1, bounds.xmax - bounds.xmin);
  const d = Math.max(1, bounds.zmax - bounds.zmin);
  const cellX = w / size;
  const cellZ = d / size;
  const n = size * size;
  const resRatio = size / 512;
  const hGrid = new Float32Array(n);
  const occGrid = new Float32Array(n);
  const bldgMask = new Float32Array(n);

  for (let gz = 0; gz < size; gz++) {
    const z = bounds.zmin + ((gz + 0.5) / size) * d;
    const row = gz * size;
    for (let gx = 0; gx < size; gx++) {
      const x = bounds.xmin + ((gx + 0.5) / size) * w;
      const h = visHeight(x, z);
      hGrid[row + gx] = h;
      occGrid[row + gx] = h;
    }
  }

  // 光栅化所有建筑屋顶视觉高程，供接触 AO 与方向软阴影使用
  const pad = Math.min(cellX, cellZ) * 0.42;
  for (const b of occluders) {
    const reach = Math.hypot(b.hx, b.hz) + pad;
    const minGx = Math.max(0, Math.floor(((b.x - reach - bounds.xmin) / w) * size));
    const maxGx = Math.min(size - 1, Math.ceil(((b.x + reach - bounds.xmin) / w) * size));
    const minGz = Math.max(0, Math.floor(((b.z - reach - bounds.zmin) / d) * size));
    const maxGz = Math.min(size - 1, Math.ceil(((b.z + reach - bounds.zmin) / d) * size));
    const bh = Math.max(0, b.top - b.base);
    if (bh < 2) continue;
    const density = Math.min(1, bh / 14);
    for (let gz = minGz; gz <= maxGz; gz++) {
      const cz = bounds.zmin + ((gz + 0.5) / size) * d;
      const dz = cz - b.z;
      const row = gz * size;
      for (let gx = minGx; gx <= maxGx; gx++) {
        const cx = bounds.xmin + ((gx + 0.5) / size) * w;
        const dx = cx - b.x;
        if (Math.abs(dx * b.ux + dz * b.uz) <= b.hx + pad && Math.abs(dx * b.vx + dz * b.vz) <= b.hz + pad) {
          const idx = row + gx;
          if (b.top > occGrid[idx]) occGrid[idx] = b.top;
          if (density > bldgMask[idx]) bldgMask[idx] = density;
        }
      }
    }
  }

  // 2 趟分离式盒滤，将建筑占地扩散为柔和街道/底座接触 AO（半径随贴图分辨率等比缩放保持恒定世界宽度）
  const aoRad = Math.max(2, Math.round(2 * resRatio));
  const aoNorm = 1 / (aoRad * 2 + 1);
  const tmpMask = new Float32Array(n);
  const aoMask = new Float32Array(n);
  for (let gz = 0; gz < size; gz++) {
    const row = gz * size;
    for (let gx = 0; gx < size; gx++) {
      let sum = 0;
      for (let k = -aoRad; k <= aoRad; k++) {
        const xk = gx + k < 0 ? 0 : gx + k >= size ? size - 1 : gx + k;
        sum += bldgMask[row + xk];
      }
      tmpMask[row + gx] = sum * aoNorm;
    }
  }
  for (let gz = 0; gz < size; gz++) {
    const row = gz * size;
    for (let gx = 0; gx < size; gx++) {
      let sum = 0;
      for (let k = -aoRad; k <= aoRad; k++) {
        const zk = gz + k < 0 ? 0 : gz + k >= size ? size - 1 : gz + k;
        sum += tmpMask[zk * size + gx];
      }
      aoMask[row + gx] = sum * aoNorm;
    }
  }

  const rgba = new Uint8Array(n * 4);
  // 与 terrainFragment 的 reliefSun = normalize(-0.62, 0.42, 0.66) 保持完全一致
  const sunLenXZ = Math.hypot(-0.62, 0.66);
  const sdx = -0.62 / sunLenXZ;
  const sdz = 0.66 / sunLenXZ;
  const sunSlope = 0.40 / sunLenXZ; // 略低太阳仰角（~21.8°），让微丘、河堤与街区拉出更立体的雕塑明暗
  const stepDist = (cellX + cellZ) * 0.5;
  const baseTaps = [0.65, 1.2, 1.9, 2.8, 4.0, 5.6, 7.8, 10.5, 14, 18.5, 24, 31, 40];
  const shadowTaps = baseTaps.map(s => s * resRatio);
  const rMicro = Math.max(1, Math.round(1.2 * resRatio));
  const rNear = Math.max(2, Math.round(3.0 * resRatio));
  const rFar = Math.max(5, Math.round(8.5 * resRatio));

  for (let gz = 0; gz < size; gz++) {
    const zm = gz > 0 ? gz - 1 : 0;
    const zp = gz < size - 1 ? gz + 1 : size - 1;
    const row = gz * size;
    for (let gx = 0; gx < size; gx++) {
      const xm = gx > 0 ? gx - 1 : 0;
      const xp = gx < size - 1 ? gx + 1 : size - 1;
      const idx = row + gx;
      const hc = hGrid[idx];

      // 1. 3×3 Sobel 平滑法线
      const tl = hGrid[zm * size + xm], tc = hGrid[zm * size + gx], tr = hGrid[zm * size + xp];
      const ml = hGrid[row + xm], mr = hGrid[row + xp];
      const bl = hGrid[zp * size + xm], bc = hGrid[zp * size + gx], br = hGrid[zp * size + xp];
      const dhdx = ((tr + 2 * mr + br) - (tl + 2 * ml + bl)) / (8 * cellX);
      const dhdz = ((bl + 2 * bc + br) - (tl + 2 * tc + tr)) / (8 * cellZ);
      const invLen = 1 / Math.hypot(dhdx, 1, dhdz);
      const nx = -dhdx * invLen;
      const nz = -dhdz * invLen;

      // 2. 三尺度地形凹凸 AO（微沟壑 + 坡脚/河谷 + 宏观山谷微暗，山脊脊线微亮）+ 建筑群接触 AO
      const hMicro = (
        hGrid[Math.max(0, gz - rMicro) * size + gx] + hGrid[Math.min(size - 1, gz + rMicro) * size + gx]
        + hGrid[row + Math.max(0, gx - rMicro)] + hGrid[row + Math.min(size - 1, gx + rMicro)]
      ) * 0.25;
      const hNear = (
        hGrid[Math.max(0, gz - rNear) * size + gx] + hGrid[Math.min(size - 1, gz + rNear) * size + gx]
        + hGrid[row + Math.max(0, gx - rNear)] + hGrid[row + Math.min(size - 1, gx + rNear)]
      ) * 0.25;
      const hFar = (
        hGrid[Math.max(0, gz - rFar) * size + gx] + hGrid[Math.min(size - 1, gz + rFar) * size + gx]
        + hGrid[row + Math.max(0, gx - rFar)] + hGrid[row + Math.min(size - 1, gx + rFar)]
      ) * 0.25;
      const laplacian = (hMicro - hc) * 0.45 + (hNear - hc) * 0.35 + (hFar - hc) * 0.20;
      const concavity = Math.max(-0.34, Math.min(0.92, laplacian / 14));
      const terrainAo = Math.max(0.34, Math.min(1.0, 0.87 - concavity * 0.56));
      const buildingAo = 1.0 - Math.min(0.70, aoMask[idx] * 0.68 + bldgMask[idx] * 0.24);
      const ao = Math.max(0.20, Math.min(1.0, terrainAo * buildingAo));

      // 3. 13 点方向软投射阴影（近距建筑群街区投影 + 远距山脊轮廓投影）
      let maxShadow = 0;
      for (let t = 0; t < shadowTaps.length; t++) {
        const s = shadowTaps[t];
        const sx = Math.round(gx + sdx * s);
        const sz = Math.round(gz + sdz * s);
        if (sx < 0 || sx >= size || sz < 0 || sz >= size) break;
        const distM = s * stepDist;
        const sIdx = sz * size + sx;
        const isBuildingCast = bldgMask[sIdx] > 0.08 && bldgMask[idx] < 0.15;
        const effSlope = isBuildingCast ? sunSlope * 0.66 : sunSlope;
        const over = occGrid[sIdx] - (hc + distM * effSlope);
        if (over > 0) {
          const penumbra = Math.min(1, over / Math.max(isBuildingCast ? 4.2 : 7.5, distM * (isBuildingCast ? 0.085 : 0.13)));
          const atten = isBuildingCast ? (1 - t * 0.025) : (1 - t * 0.042);
          const sh = penumbra * atten;
          if (sh > maxShadow) maxShadow = sh;
        }
      }
      const lightVis = 1.0 - Math.min(0.80, maxShadow * 0.80);

      const o = idx * 4;
      rgba[o] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      rgba[o + 1] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      rgba[o + 2] = Math.max(0, Math.min(255, Math.round(ao * 255)));
      rgba[o + 3] = Math.max(0, Math.min(255, Math.round(lightVis * 255)));
    }
  }

  const tex = new DataTexture(rgba, size, size, RGBAFormat, UnsignedByteType);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** 沙盘四边底座裙墙：消除超低视角下薄片边缘漏底，顶边紧贴地形、底边淡入背景，支持起伏变化实时贴合。 */
function buildTerrainSkirt(bounds: Bounds, n: number, samples: Float32Array, minVis: number, maxVis: number, theme: ReplayTheme) {
  const dx = (bounds.xmax - bounds.xmin) / n, dz = (bounds.zmax - bounds.zmin) / n;
  const fillPositions = (target: Float32Array, src: Float32Array, minV: number, maxV: number) => {
    const drop = Math.max(70, (maxV - minV) * 0.42);
    const bottomY = minV - drop;
    const at = (i: number, j: number) => src[i + j * (n + 1)];
    let k = 0;
    const pushQuad = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
      target[k++] = x0; target[k++] = y0; target[k++] = z0;
      target[k++] = x1; target[k++] = y1; target[k++] = z1;
      target[k++] = x1; target[k++] = bottomY; target[k++] = z1;
      target[k++] = x0; target[k++] = y0; target[k++] = z0;
      target[k++] = x1; target[k++] = bottomY; target[k++] = z1;
      target[k++] = x0; target[k++] = bottomY; target[k++] = z0;
    };
    for (let i = 0; i < n; i++) {
      const x0 = bounds.xmin + i * dx, x1 = x0 + dx;
      pushQuad(x0, at(i, 0), bounds.zmin, x1, at(i + 1, 0), bounds.zmin);
      pushQuad(x1, at(i + 1, n), bounds.zmax, x0, at(i, n), bounds.zmax);
    }
    for (let j = 0; j < n; j++) {
      const z0 = bounds.zmin + j * dz, z1 = z0 + dz;
      pushQuad(bounds.xmax, at(n, j), z0, bounds.xmax, at(n, j + 1), z1);
      pushQuad(bounds.xmin, at(0, j + 1), z1, bounds.xmin, at(0, j), z0);
    }
  };
  const vertCount = n * 4 * 6;
  const posArr = new Float32Array(vertCount * 3);
  const fracArr = new Float32Array(vertCount);
  fillPositions(posArr, samples, minVis, maxVis);
  for (let q = 0; q < n * 4; q++) {
    const o = q * 6;
    fracArr[o] = 1; fracArr[o + 1] = 1; fracArr[o + 2] = 0;
    fracArr[o + 3] = 1; fracArr[o + 4] = 0; fracArr[o + 5] = 0;
  }
  const geo = new BufferGeometry();
  const posAttr = new InstancedBufferAttribute(posArr, 3);
  geo.setAttribute("position", posAttr);
  geo.setAttribute("aTop", new InstancedBufferAttribute(fracArr, 1));
  const mat = new ShaderMaterial({
    uniforms: {
      uTop: { value: new Color(theme.terrain.low) },
      uBottom: { value: new Color(theme.background) },
    },
    vertexShader: /* glsl */ `
      attribute float aTop;
      varying float vTop;
      void main() {
        vTop = aTop;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uTop;
      uniform vec3 uBottom;
      varying float vTop;
      void main() {
        vec3 col = mix(uBottom, uTop * 0.72, pow(vTop, 1.4));
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }`,
    side: 2,
  });
  const mesh = new Mesh(geo, mat);
  mesh.renderOrder = -3;
  return {
    mesh,
    update(nextSamples: Float32Array, nextMin: number, nextMax: number) {
      fillPositions(posArr, nextSamples, nextMin, nextMax);
      posAttr.needsUpdate = true;
    },
    setTheme(t: ReplayTheme) {
      mat.uniforms.uTop.value.set(t.terrain.low);
      mat.uniforms.uBottom.value.set(t.background);
    },
    dispose() { geo.dispose(); mat.dispose(); },
  };
}

// ---------------------------------------------------------------- 建筑

const CELL = 64;
const float = new Float32Array(1), bits = new Int32Array(float.buffer);
function floatHash(value: number) {
  float[0] = value || 0;
  return bits[0];
}

/** BuildingService.InitBuildingSegment hashes the Unity root position and its Euler Y
 * angle as float32. glTF uses the opposite Z axis. */
function networkBuildingId(matrix: Matrix4) {
  const e = matrix.elements;
  const position = floatHash(e[12]) ^ (floatHash(e[13]) << 2) ^ (floatHash(-e[14]) >> 2);
  let yaw = Math.atan2(-e[8], e[10]) * 180 / Math.PI;
  if (yaw < -0.0001 * 180 / Math.PI) yaw += 360; // Unity Quaternion.Internal_MakePositive
  return (Math.imul(position, 31) + floatHash(yaw) + 0x5657) | 0;
}

interface Batch {
  geometry: BufferGeometry;
  mesh: InstancedMesh;
  garrison: InstancedBufferAttribute;
  destroyedAt: InstancedBufferAttribute;
  rawMatrices: Matrix4[];
  rawLowY: number[];
  matrices: Matrix4[];
  outline: InstancedMesh | null;
  outlineIndices: number[];
}

/** 建筑实例、占地索引和驻守高亮。 */
class BuildingSet {
  readonly footprints: BuildingFootprint[] = [];
  readonly occluders: BuildingFootprint[] = [];
  private refs: { batch: number; index: number }[] = [];
  private grid = new Map<number, number[]>();
  private batches: Batch[] = [];
  private outlineMaterial = buildingOutlineMaterial();
  private lit = new Set<number>();
  private networkIds = new Map<number, number>();
  private signature = "";
  triangles = 0;

  constructor(
    private root: Group,
    private materials: ShaderMaterial[],
    private bounds: Bounds,
    private mapY: (y: number) => number,
  ) {}

  /** 一种建筑模板的全部实例；先裁剪地图边界外的悬浮背景建筑，再按统一地形起伏抬升并保留原始高程用于驻守与 LOS。 */
  add(template: BufferGeometry, matrices: Matrix4[], enterable = true) {
    const geometry = flatNormals(template);
    geometry.computeBoundingBox();
    const box = geometry.boundingBox!;
    const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
    const center = new Vector3(), low = new Vector3(), high = new Vector3();

    // 剔除所有落在可玩地图边界之外的远景建筑，杜绝黑底区域出现悬浮噪点建筑。
    const kept: Matrix4[] = [];
    for (const m of matrices) {
      center.set(cx, 0, cz).applyMatrix4(m);
      if (center.x < this.bounds.xmin || center.x > this.bounds.xmax || center.z < this.bounds.zmin || center.z > this.bounds.zmax) continue;
      kept.push(m);
    }
    if (!kept.length) {
      geometry.dispose();
      return;
    }

    const garrison = new InstancedBufferAttribute(new Float32Array(kept.length * 4), 4).setUsage(DynamicDrawUsage);
    const destroyedAt = new InstancedBufferAttribute(new Float32Array(kept.length).fill(Infinity), 1);
    geometry.setAttribute("garrison", garrison);
    geometry.setAttribute("destroyedAt", destroyedAt);
    // 只有含摧毁事件的批次会用到第二遍绘制。同一份几何和实例矩阵供两遍共用。
    geometry.clearGroups();
    geometry.addGroup(0, geometry.getAttribute("position").count, 0);
    geometry.addGroup(0, geometry.getAttribute("position").count, 1);
    const mesh = new InstancedMesh(geometry, this.materials[0], kept.length);
    mesh.renderOrder = -2;
    const batch = this.batches.length;
    const rawMatrices: Matrix4[] = [];
    const rawLowY: number[] = [];
    const visMatrices: Matrix4[] = [];
    kept.forEach((m, index) => {
      const e = m.elements;
      const sx = Math.hypot(e[0], e[1], e[2]), sz = Math.hypot(e[8], e[9], e[10]);
      center.set(cx, 0, cz).applyMatrix4(m);
      low.set(cx, box.min.y, cz).applyMatrix4(m);
      high.set(cx, box.max.y, cz).applyMatrix4(m);
      const deltaY = this.mapY(low.y) - low.y;
      const visM = m.clone();
      visM.elements[13] += deltaY;
      rawMatrices.push(m);
      rawLowY.push(low.y);
      visMatrices.push(visM);
      mesh.setMatrixAt(index, visM);
      const ul = Math.hypot(e[0], e[2]) || 1, vl = Math.hypot(e[8], e[10]) || 1;
      const fp: BuildingFootprint = {
        x: center.x, z: center.z, ux: e[0] / ul, uz: e[2] / ul, vx: e[8] / vl, vz: e[10] / vl,
        hx: (box.max.x - box.min.x) / 2 * sx, hz: (box.max.z - box.min.z) / 2 * sz,
        base: low.y + deltaY, top: high.y + deltaY,
        rawBase: low.y, rawTop: high.y,
      };
      if (high.y - low.y >= 2.5 && fp.hx >= 2 && fp.hz >= 2) this.occluders.push(fp);
      if (!enterable) return;
      const id = this.footprints.length;
      this.footprints.push(fp);
      this.refs.push({ batch, index });
      // 建筑摧毁哈希始终按原始 Unity 坐标计算，不受高程夸张影响
      const networkId = networkBuildingId(m);
      this.networkIds.set(networkId, this.networkIds.has(networkId) ? -1 : id);
      const reach = Math.hypot(this.footprints[id].hx, this.footprints[id].hz);
      for (let gx = Math.floor((center.x - reach) / CELL); gx <= Math.floor((center.x + reach) / CELL); gx++) {
        for (let gz = Math.floor((center.z - reach) / CELL); gz <= Math.floor((center.z + reach) / CELL); gz++) {
          const key = gx * 100003 + gz;
          const list = this.grid.get(key);
          if (list) list.push(id); else this.grid.set(key, [id]);
        }
      }
    });
    mesh.computeBoundingSphere();
    this.root.add(mesh);
    this.batches.push({ geometry, mesh, garrison, destroyedAt, rawMatrices, rawLowY, matrices: visMatrices, outline: null, outlineIndices: [] });
    this.triangles += triangles(geometry) * kept.length;
  }

  /** 地形起伏滑块变化时同步抬升全部建筑与驻守描边，并刷新视觉底/顶高度（原始物理高度不变）。 */
  updateRelief(nextMapY: (y: number) => number) {
    this.mapY = nextMapY;
    for (const b of this.batches) {
      for (let i = 0; i < b.rawMatrices.length; i++) {
        const ly = b.rawLowY[i];
        const deltaY = nextMapY(ly) - ly;
        const visM = b.matrices[i];
        visM.copy(b.rawMatrices[i]);
        visM.elements[13] += deltaY;
        b.mesh.setMatrixAt(i, visM);
      }
      b.mesh.instanceMatrix.needsUpdate = true;
      if (b.outline && b.outline.visible) {
        for (let k = 0; k < b.outlineIndices.length; k++) {
          b.outline.setMatrixAt(k, b.matrices[b.outlineIndices[k]]);
        }
        b.outline.instanceMatrix.needsUpdate = true;
      }
    }
    for (const fp of this.occluders) {
      if (fp.rawBase !== undefined && fp.rawTop !== undefined) {
        const deltaY = nextMapY(fp.rawBase) - fp.rawBase;
        fp.base = fp.rawBase + deltaY;
        fp.top = fp.rawTop + deltaY;
      }
    }
    for (const fp of this.footprints) {
      if (fp.rawBase !== undefined && fp.rawTop !== undefined) {
        const deltaY = nextMapY(fp.rawBase) - fp.rawBase;
        fp.base = fp.rawBase + deltaY;
        fp.top = fp.rawTop + deltaY;
      }
    }
  }

  at(x: number, y: number, z: number) {
    const list = this.grid.get(Math.floor(x / CELL) * 100003 + Math.floor(z / CELL));
    if (!list) return -1;
    for (const id of list) {
      const f = this.footprints[id];
      const fBase = f.rawBase ?? f.base;
      const fTop = f.rawTop ?? f.top;
      if (y < fBase + 1.5 || y > fTop + 3) continue;
      const dx = x - f.x, dz = z - f.z;
      if (Math.abs(dx * f.ux + dz * f.uz) <= f.hx + 0.5 && Math.abs(dx * f.vx + dz * f.vz) <= f.hz + 0.5) return id;
    }
    return -1;
  }

  setDestructions(events: [number, number][]) {
    // 同一张地形可以载入另一场对局。没有摧毁事件的实例始终显示原色。
    for (const { destroyedAt, mesh } of this.batches) {
      mesh.material = this.materials[0];
      destroyedAt.array.fill(Infinity);
      destroyedAt.needsUpdate = true;
    }
    for (const [t, hash] of events) {
      // Rotation normalization in the GLB and Unity's float trig can differ by three
      // float32 ULPs. Accept only a unique placement across the entire interval.
      let id: number | undefined;
      for (let delta = -3; delta <= 3; delta++) {
        const candidate = this.networkIds.get((hash + delta) | 0);
        if (candidate === undefined) continue;
        if (candidate < 0 || id !== undefined) { id = undefined; break; }
        id = candidate;
      }
      if (id === undefined) continue;
      const { batch, index } = this.refs[id];
      this.batches[batch].mesh.material = this.materials;
      const times = this.batches[batch].destroyedAt;
      times.setX(index, Math.min(t, times.getX(index)));
    }
  }

  set(garrisons: Map<number, Color>) {
    let signature = "";
    for (const [id, c] of garrisons) signature += `${id}:${c.getHex()},`;
    if (signature === this.signature) return;
    this.signature = signature;
    const touched = new Set<Batch>();
    for (const id of this.lit) {
      const ref = this.refs[id], b = this.batches[ref.batch];
      b.garrison.setXYZW(ref.index, 0, 0, 0, 0);
      touched.add(b);
    }
    this.lit.clear();
    const outlines = new Map<Batch, { index: number; color: Color }[]>();
    for (const [id, color] of garrisons) {
      const ref = this.refs[id];
      if (!ref) continue;
      const b = this.batches[ref.batch];
      b.garrison.setXYZW(ref.index, color.r, color.g, color.b, 1);
      touched.add(b);
      this.lit.add(id);
      const list = outlines.get(b) ?? [];
      list.push({ index: ref.index, color });
      outlines.set(b, list);
    }
    for (const b of touched) b.garrison.needsUpdate = true;
    for (const b of this.batches) {
      const list = outlines.get(b) ?? [];
      if (b.outline) b.outline.count = 0;
      if (!list.length) { if (b.outline) b.outline.visible = false; continue; }
      if (!b.outline || b.outline.instanceMatrix.count < list.length) {
        if (b.outline) { this.root.remove(b.outline); b.outline.dispose(); }
        const g = b.outline?.geometry ?? b.geometry.clone();
        if (!g.getAttribute("edge")) g.setAttribute("edge", edgeDirections(g));
        b.outline = new InstancedMesh(g, this.outlineMaterial, Math.max(8, list.length * 2));
        b.outline.instanceColor = new InstancedBufferAttribute(new Float32Array(b.outline.instanceMatrix.count * 3), 3);
        // 楼体先写入深度，背面扩张出的玩家色只会出现在轮廓上。
        b.outline.renderOrder = -1;
        b.outline.frustumCulled = false;
        this.root.add(b.outline);
      }
      b.outlineIndices = list.map(item => item.index);
      list.forEach(({ index, color }, k) => {
        b.outline!.setMatrixAt(k, b.matrices[index]);
        b.outline!.setColorAt(k, color);
      });
      b.outline.count = list.length;
      b.outline.visible = true;
      b.outline.instanceMatrix.needsUpdate = true;
      b.outline.instanceColor!.needsUpdate = true;
    }
  }

  frame(worldPerPixel: number, outlinePx: number) {
    this.outlineMaterial.uniforms.uOutline.value = outlinePx * worldPerPixel;
  }

  dispose() {
    for (const b of this.batches) {
      b.mesh.dispose();
      b.geometry.dispose();
      b.outline?.dispose();
      b.outline?.geometry.dispose();
    }
    this.outlineMaterial.dispose();
  }
}

/** 两种来源共用：建筑、驻守、地表分类、烘焙光影与动态起伏控制。 */
function finishTerrain(
  root: Group,
  bounds: Bounds,
  height: (x: number, z: number) => number,
  rawHeight: (x: number, z: number) => number,
  initialReliefScale: number,
  ground: ReturnType<typeof terrainMaterial>,
  houses: ReturnType<typeof buildingMaterial>,
  skirt: ReturnType<typeof buildTerrainSkirt> | null,
  set: BuildingSet,
  theme: ReplayTheme,
  groundTriangles: number,
  surfaceHeight: (x: number, z: number) => number,
  owned: { dispose(): void }[],
  onReliefChange?: (multiplier: number) => { scale: number; minVis: number; maxVis: number; shadeMin: number; shadeMax: number; mapY: (y: number) => number },
): ReplayTerrain {
  let roadTriangles = 0;
  let roadGeo: BufferGeometry | null = null;
  let current = theme;
  let cover: CoverMap | null = null;
  let reliefScale = initialReliefScale;
  let detailTex: DataTexture | null = null;

  const rebakeDetail = () => {
    detailTex?.dispose();
    detailTex = bounds.xmax - bounds.xmin > 10 && groundTriangles > 10
      ? bakeTerrainDetailTexture(bounds, height, set.occluders)
      : null;
    ground.setDetail(detailTex);
  };
  rebakeDetail();

  return {
    root,
    bounds,
    height,
    rawHeight,
    liftY: (x, rawY, z) => rawY + (height(x, z) - rawHeight(x, z)),
    get reliefScale() { return reliefScale; },
    setReliefMultiplier(multiplier: number) {
      if (!onReliefChange) return;
      const next = onReliefChange(multiplier);
      reliefScale = next.scale;
      ground.setElevationSpan(next.shadeMin, next.shadeMax);
      ground.setContourScale(Math.max(1, next.scale * 0.82));
      set.updateRelief(next.mapY);
      if (roadGeo) {
        const rPos = roadGeo.getAttribute("position");
        for (let i = 0; i < rPos.count; i++) {
          rPos.setY(i, surfaceHeight(rPos.getX(i), rPos.getZ(i)));
        }
        rPos.needsUpdate = true;
      }
      rebakeDetail();
    },
    setShadowStrength(strength: number) {
      const clamped = Math.max(0, Math.min(1, strength));
      ground.setShadowStrength(clamped);
      houses.setShadowStrength(clamped);
    },
    setOverlays(opts) {
      if (opts.grid !== undefined) ground.setShowGrid(opts.grid);
      if (opts.contours !== undefined) ground.setShowContours(opts.contours);
    },
    buildings: set.footprints.length,
    get triangles() { return groundTriangles + roadTriangles + set.triangles; },
    setBuildingDestructions: events => set.setDestructions(events),
    sampleBuildings: time => { houses.material.uniforms.uReplayTime.value = time; },
    async addRoads(bytes) {
      const geometry = await roadGeometry(bytes, bounds, surfaceHeight);
      const material = ground.roadMaterial();
      const mesh = new Mesh(geometry, material);
      mesh.name = "Roads";
      mesh.renderOrder = 1;
      root.add(mesh);
      roadGeo = geometry;
      roadTriangles = triangles(geometry);
      owned.push(geometry, material);
    },
    buildingAt: (x, y, z) => set.at(x, y, z),
    building: id => set.footprints[id],
    get occluders() { return set.occluders; },
    setGarrisons: g => set.set(g),
    frame: wpp => set.frame(wpp, current.garrison.outlinePx),
    get cover() { return cover; },
    setCover(next) {
      cover?.dispose();
      cover = next;
      ground.setCover(next?.texture ?? null, next?.uv);
    },
    setTheme(t) { current = t; ground.setTheme(t); houses.setTheme(t); skirt?.setTheme(t); },
    dispose() {
      for (const o of owned) o.dispose();
      detailTex?.dispose();
      skirt?.dispose();
      set.dispose();
      cover?.dispose();
      ground.material.dispose();
      houses.material.dispose();
      houses.destroyed.dispose();
    },
  };
}

/** 由高度函数和底图生成地形；底图像素 (0, 0) 对应 (xmin, zmin)。 */
export function heightfieldTerrain(
  light: LightUniforms,
  theme: ReplayTheme,
  opts: { bounds: Bounds; segments: number; heightAt: (x: number, z: number) => number; map: Texture;
    buildings?: BuildingBox[]; templates?: BuildingTemplate[]; isSeaAt?: (x: number, z: number) => boolean },
): ReplayTerrain {
  const { bounds, segments: n } = opts;
  const w = bounds.xmax - bounds.xmin, d = bounds.zmax - bounds.zmin;
  const geo = new PlaneGeometry(w, d, n, n).rotateX(-Math.PI / 2).translate(bounds.xmin + w / 2, 0, bounds.zmin + d / 2);
  const pos = geo.getAttribute("position");
  const rawSamples = new Float32Array((n + 1) * (n + 1));
  const seaMask = opts.isSeaAt ? new Uint8Array(rawSamples.length) : undefined;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const y = opts.heightAt(x, z);
    const gx = Math.round((x - bounds.xmin) / w * n), gz = Math.round((z - bounds.zmin) / d * n);
    const cell = gx + gz * (n + 1);
    rawSamples[cell] = y;
    if (seaMask && opts.isSeaAt) seaMask[cell] = opts.isSeaAt(x, z) ? 1 : 0;
  }
  const relief = computeReliefTransform(rawSamples, 1.0, seaMask);
  const visSamples = new Float32Array(rawSamples.length);
  const vertIndex = new Int32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const gx = Math.round((x - bounds.xmin) / w * n), gz = Math.round((z - bounds.zmin) / d * n);
    vertIndex[i] = gx + gz * (n + 1);
  }
  const applyRelief = (next: ReturnType<typeof computeReliefTransform>) => {
    for (let i = 0; i < rawSamples.length; i++) visSamples[i] = next.mapY(rawSamples[i]);
    for (let i = 0; i < pos.count; i++) pos.setY(i, visSamples[vertIndex[i]]);
    pos.needsUpdate = true;
  };
  applyRelief(relief);
  const rawHeight = gridHeight(bounds, n, rawSamples);
  const height = gridHeight(bounds, n, visSamples);
  const ground = terrainMaterial(light, theme, opts.map, bounds, [relief.shadeMin, relief.shadeMax]);
  ground.setContourScale(Math.max(1, relief.scale * 0.82));
  const root = new Group();
  root.add(new Mesh(geo, ground.material));
  const skirt = buildTerrainSkirt(bounds, n, visSamples, relief.minVis, relief.maxVis, theme);
  root.add(skirt.mesh);

  const houses = buildingMaterial(light, theme, bounds);
  const set = new BuildingSet(root, [houses.material, houses.destroyed], bounds, relief.mapY);
  const unit = new BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const q = new Quaternion(), s = new Vector3(), p = new Vector3(), up = new Vector3(0, 1, 0);
  if (opts.buildings?.length) {
    set.add(unit, opts.buildings.map(b => new Matrix4().compose(p.set(b.x, rawHeight(b.x, b.z) - 0.5, b.z), q.setFromAxisAngle(up, b.yaw), s.set(b.w, b.h, b.l))));
  }
  for (const t of opts.templates ?? []) set.add(t.geometry, t.matrices, t.enterable);
  return finishTerrain(
    root, bounds, height, rawHeight, relief.scale, ground, houses, skirt, set, theme,
    triangles(geo), gridHeight(bounds, n, visSamples, true), [geo, unit, opts.map],
    mult => {
      const next = computeReliefTransform(rawSamples, mult, seaMask);
      applyRelief(next);
      skirt.update(visSamples, next.minVis, next.maxVis);
      return next;
    },
  );
}

/**
 * 读取地图导出工具生成的 GLB：唯一一块带 UV 的网格是地形，其余网格按几何模板实例化为建筑。
 * 节点名以 decor_ 开头的是大型地物（导出工具按尺寸挑出），不能驻守。
 */
export async function glbTerrain(light: LightUniforms, theme: ReplayTheme, bytes: ArrayBuffer): Promise<ReplayTerrain> {
  const gltf = await new GLTFLoader().parseAsync(bytes, "");
  gltf.scene.updateMatrixWorld(true);
  const tiles: Mesh[] = [];
  const templates = new Map<BufferGeometry, { matrices: Matrix4[]; enterable: boolean }>();
  gltf.scene.traverse(obj => {
    if (!(obj instanceof Mesh)) return;
    if (obj.geometry.getAttribute("uv")) { tiles.push(obj); return; }
    const entry = templates.get(obj.geometry) ?? { matrices: [], enterable: !obj.name.startsWith("decor_") };
    entry.matrices.push(obj.matrixWorld.clone());
    templates.set(obj.geometry, entry);
  });
  if (tiles.length !== 1) throw new Error(`地图 GLB 应有一块地形网格，实际 ${tiles.length} 块`);
  const tile = tiles[0];
  const geo = (tile.geometry as BufferGeometry).clone().applyMatrix4(tile.matrixWorld);
  const map = (tile.material as { map?: Texture }).map;
  if (!map) throw new Error("地图 GLB 的地形没有底图");

  const pos = geo.getAttribute("position");
  let xmin = Infinity, xmax = -Infinity, zmin = Infinity, zmax = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    xmin = Math.min(xmin, pos.getX(i)); xmax = Math.max(xmax, pos.getX(i));
    zmin = Math.min(zmin, pos.getZ(i)); zmax = Math.max(zmax, pos.getZ(i));
  }
  const bounds = { xmin, xmax, zmin, zmax };
  const n = Math.round(Math.sqrt(pos.count)) - 1;
  const rawSamples = new Float32Array((n + 1) * (n + 1));
  const vertIndex = new Int32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const gx = Math.round((pos.getX(i) - xmin) / (xmax - xmin) * n), gz = Math.round((pos.getZ(i) - zmin) / (zmax - zmin) * n);
    const cell = gx + gz * (n + 1);
    vertIndex[i] = cell;
    rawSamples[cell] = pos.getY(i);
  }
  // 同样去除 GLB 地形网格里射线误中机库/高楼屋顶的孤立尖峰
  if (n >= 4) {
    const stride = n + 1;
    const nbrs = new Float32Array(8);
    for (let pass = 0; pass < 2; pass++) {
      const next = new Float32Array(rawSamples);
      for (let gz = 1; gz < n; gz++) {
        const row = gz * stride;
        for (let gx = 1; gx < n; gx++) {
          const val = rawSamples[row + gx];
          nbrs[0] = rawSamples[row - stride + gx - 1];
          nbrs[1] = rawSamples[row - stride + gx];
          nbrs[2] = rawSamples[row - stride + gx + 1];
          nbrs[3] = rawSamples[row + gx - 1];
          nbrs[4] = rawSamples[row + gx + 1];
          nbrs[5] = rawSamples[row + stride + gx - 1];
          nbrs[6] = rawSamples[row + stride + gx];
          nbrs[7] = rawSamples[row + stride + gx + 1];
          nbrs.sort();
          const med = 0.5 * (nbrs[3] + nbrs[4]);
          if (val - med > 5.5 && val - nbrs[5] > 4.5) next[row + gx] = med;
        }
      }
      rawSamples.set(next);
    }
  }
  const relief = computeReliefTransform(rawSamples);
  const visSamples = new Float32Array(rawSamples.length);
  const applyRelief = (next: ReturnType<typeof computeReliefTransform>) => {
    for (let i = 0; i < rawSamples.length; i++) visSamples[i] = next.mapY(rawSamples[i]);
    for (let i = 0; i < pos.count; i++) pos.setY(i, visSamples[vertIndex[i]]);
    pos.needsUpdate = true;
  };
  applyRelief(relief);

  const ground = terrainMaterial(light, theme, map, bounds, [relief.shadeMin, relief.shadeMax]);
  ground.setContourScale(Math.max(1, relief.scale * 0.82));
  const houses = buildingMaterial(light, theme, bounds);
  const root = new Group();
  root.add(new Mesh(geo, ground.material));
  const skirt = buildTerrainSkirt(bounds, n, visSamples, relief.minVis, relief.maxVis, theme);
  root.add(skirt.mesh);
  const set = new BuildingSet(root, [houses.material, houses.destroyed], bounds, relief.mapY);
  for (const [template, { matrices, enterable }] of templates) set.add(template, matrices, enterable);
  return finishTerrain(
    root, bounds, gridHeight(bounds, n, visSamples), gridHeight(bounds, n, rawSamples), relief.scale,
    ground, houses, skirt, set, theme, triangles(geo), gridHeight(bounds, n, visSamples, true), [geo, map],
    mult => {
      const next = computeReliefTransform(rawSamples, mult);
      applyRelief(next);
      skirt.update(visSamples, next.minVis, next.maxVis);
      return next;
    },
  );
}

