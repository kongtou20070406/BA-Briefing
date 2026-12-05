// 地图资源：tools/replay-maps/pack_maps.py 打包的 index.json 与每张图的目录。
// Airbase 整图由 GLB 加载；其余正式地图在烘焙高度场上按游戏坐标绘制建筑与大型地物。
// 地表分类图两种都读，缺失时照常显示，只是没有林地淡化与地物着色。

import { SRGBColorSpace, TextureLoader, Vector3 } from "three";

import { coverMap, loadCoverMap, type CoverMap, type RawCoverGrid } from "./cover";
import type { LightUniforms } from "./materials";
import { glbTerrain, heightfieldTerrain, loadBuildingTemplates, type Bounds, type BuildingTemplate, type ReplayTerrain } from "./terrain";
import type { ReplayTheme } from "./theme";
import type { MapObjective } from "./zones";

export { matchZones, type MapObjective } from "./zones";

export interface MapEntry {
  /** 游戏里的场景名，与回放元数据的 mapSceneName 相同。 */
  scene: string;
  slug: string;
  size: [number, number];
  /** 地形和建筑在同一个 GLB 中。 */
  terrain: boolean;
  /** 地图包含房区模型（整图或独立 GLB）。 */
  buildings?: boolean;
}

export interface MapInfo {
  scene: string;
  size: [number, number];
  bounds: Bounds;
  objectives: MapObjective[];
  /** 开局布局：matchmaking 为排位，其余按双方人数（"2v3"）。值为目标区编号。 */
  layouts: Record<string, number[]>;
  heights: { cols: number; rows: number; step: number; origin: [number, number]; scale: number };
  terrain: string | null;
  /** 高度场地图独立的建筑与地物实例。 */
  buildings?: string;
  roads?: string;
}

export interface ReplayMap { entry: MapEntry; info: MapInfo; terrain: ReplayTerrain }

/** 高度场的网格数：384×384（9 公里图每格 ~23.4 米），高于 301×301 原始网格，配合双三次插值消除 30m 平面棱角。 */
const SEGMENTS = 384;

const url = (base: string, path: string) => (base.endsWith("/") ? base : `${base}/`) + path;

async function fetchOk(target: string) {
  const r = await fetch(target);
  if (!r.ok) throw new Error(`${target.split("/").slice(-2).join("/")} ${r.status}`);
  return r;
}

export async function loadMapIndex(base: string): Promise<MapEntry[]> {
  return (await fetchOk(url(base, "index.json"))).json();
}

/** 按回放元数据里的场景名找地图；大小写和空格不敏感。 */
export function findMap(index: MapEntry[], scene: string | null | undefined) {
  if (!scene) return undefined;
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return index.find(m => key(m.scene) === key(scene));
}

/** 单调钳位 Catmull-Rom 三次插值：保留 C1 平滑坡面，同时阻止陡坎处出现过冲尖刺。 */
function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  const v = 0.5 * (
    (2 * p1)
    + (-p0 + p2) * t
    + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2
    + (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
  const lo = Math.min(p1, p2);
  const hi = Math.max(p1, p2);
  const pad = (hi - lo) * 0.08;
  return v < lo - pad ? lo - pad : v > hi + pad ? hi + pad : v;
}

export interface BuildingGroundRecord {
  cx: number;
  cz: number;
  rawBase: number;
  rawTop: number;
  pivotY: number;
  radius: number;
  enterable: boolean;
}

/** 从已解析的 buildings.glb 模板中提取每个实例的占地半径、原始底/顶高度与 Unity 根锚点高度（pivotY）。 */
export function extractBuildingGroundRecords(templates: readonly BuildingTemplate[]): BuildingGroundRecord[] {
  const out: BuildingGroundRecord[] = [];
  const center = new Vector3();
  const low = new Vector3();
  const high = new Vector3();
  for (const t of templates) {
    if (!t.geometry.boundingBox) t.geometry.computeBoundingBox();
    const box = t.geometry.boundingBox;
    if (!box) continue;
    const cxLocal = (box.min.x + box.max.x) * 0.5;
    const czLocal = (box.min.z + box.max.z) * 0.5;
    const baseHx = (box.max.x - box.min.x) * 0.5;
    const baseHz = (box.max.z - box.min.z) * 0.5;
    for (const m of t.matrices) {
      const e = m.elements;
      const sx = Math.hypot(e[0], e[1], e[2]);
      const sz = Math.hypot(e[8], e[9], e[10]);
      center.set(cxLocal, 0, czLocal).applyMatrix4(m);
      low.set(cxLocal, box.min.y, czLocal).applyMatrix4(m);
      high.set(cxLocal, box.max.y, czLocal).applyMatrix4(m);
      out.push({
        cx: center.x,
        cz: center.z,
        rawBase: low.y,
        rawTop: high.y,
        pivotY: e[13],
        radius: Math.hypot(baseHx * sx, baseHz * sz),
        enterable: t.enterable,
      });
    }
  }
  return out;
}

/**
 * 去除 30m 高度场打包时射线误打到高楼屋顶/烟囱形成的孤立单格尖峰（无建筑/地表分类掩码时的兜底退路）。
 */
function despikeHeightGrid(cols: number, rows: number, grid: Int16Array, scale: number): Float32Array {
  let cur = new Float32Array(cols * rows);
  for (let i = 0; i < cur.length; i++) cur[i] = grid[i] * scale;
  const nbrs = new Float32Array(8);
  for (let pass = 0; pass < 2; pass++) {
    const next = new Float32Array(cur);
    for (let r = 1; r < rows - 1; r++) {
      const row = r * cols;
      for (let c = 1; c < cols - 1; c++) {
        const val = cur[row + c];
        nbrs[0] = cur[row - cols + c - 1];
        nbrs[1] = cur[row - cols + c];
        nbrs[2] = cur[row - cols + c + 1];
        nbrs[3] = cur[row + c - 1];
        nbrs[4] = cur[row + c + 1];
        nbrs[5] = cur[row + cols + c - 1];
        nbrs[6] = cur[row + cols + c];
        nbrs[7] = cur[row + cols + c + 1];
        nbrs.sort();
        const med = 0.5 * (nbrs[3] + nbrs[4]);
        if (val - med > 5.5 && val - nbrs[5] > 4.5) next[row + c] = med;
      }
    }
    cur = next;
  }
  return cur;
}

/**
 * 四阶段裸地高程（DTM）提取（<15ms 纯 TypedArray，彻底消除 terrain-heights.bin 中经 30m 盒滤烘焙的成片建筑/吊车/船体屋顶隆起）：
 * 1. 从 3m 地表分类图（class 3 建成区 + class 5 海面）识别建成区污染格并膨胀 1 格；
 * 2. 将全部 buildings.glb 建筑与大型地物（含 decor_ 吊车/船只）按 30m 盒滤外扩记入污染掩码，同时仅采信陆地可进建筑的根锚点 pivotY 作为 0m 精确裸地锚点（自动排除船体水下龙骨与任意原点地物）；
 * 3. 未污染格原样锁定（天然山脊、林地丘陵与河谷 0.000m 失真），污染格按同域（陆地↔陆地、海面↔海面）多源 BFS 初始化，防止海面拉低码头；
 * 4. 仅在未锁定污染格上执行 16 轮同域 SOR 拉普拉斯松弛，并钳位 <= 原始表层高程。
 */
export function extractBareEarthGrid(
  info: MapInfo["heights"],
  grid: Int16Array,
  cover?: RawCoverGrid | null,
  buildings?: readonly BuildingGroundRecord[] | null,
): { heights: Float32Array; seaMask: Uint8Array } {
  const { cols, rows, step, origin: [ox, oz], scale } = info;
  const n = cols * rows;
  const seaCell = new Uint8Array(n);
  if (!cover && (!buildings || buildings.length === 0)) {
    return { heights: despikeHeightGrid(cols, rows, grid, scale), seaMask: seaCell };
  }

  const raw = new Float32Array(n);
  for (let i = 0; i < n; i++) raw[i] = grid[i] * scale;

  const builtRaw = new Uint8Array(n);
  if (cover) {
    const { pixels, width, height, sceneToPixel: [a, b, c, d] } = cover;
    const halfPix = Math.max(1, Math.round(step * 0.5 * Math.abs(a)));
    for (let r = 0; r < rows; r++) {
      const pr = Math.round((oz + r * step) * c + d);
      const r0 = Math.max(0, pr - halfPix), r1 = Math.min(height - 1, pr + halfPix);
      const rowOff = r * cols;
      for (let col = 0; col < cols; col++) {
        const pc = Math.round((ox + col * step) * a + b);
        const c0 = Math.max(0, pc - halfPix), c1 = Math.min(width - 1, pc + halfPix);
        let builtHits = 0, seaHits = 0, tot = 0;
        for (let y = r0; y <= r1; y += 2) {
          const yOff = y * width;
          for (let x = c0; x <= c1; x += 2) {
            const v = pixels[yOff + x];
            if (v === 3) builtHits++;
            else if (v === 5) seaHits++;
            tot++;
          }
        }
        if (builtHits > 0) builtRaw[rowOff + col] = 1;
        if (tot > 0 && seaHits * 2 > tot) seaCell[rowOff + col] = 1;
      }
    }
  }

  // 1. 建成区掩码 3×3 膨胀 1 格，覆盖 30m 盒滤溢出
  const dirty = new Uint8Array(n);
  for (let r = 0; r < rows; r++) {
    const r0 = r > 0 ? r - 1 : 0, r1 = r + 1 < rows ? r + 1 : rows - 1;
    const rowOff = r * cols;
    for (let col = 0; col < cols; col++) {
      if (!builtRaw[rowOff + col]) continue;
      const c0 = col > 0 ? col - 1 : 0, c1 = col + 1 < cols ? col + 1 : cols - 1;
      for (let rr = r0; rr <= r1; rr++) {
        const off = rr * cols;
        for (let cc = c0; cc <= c1; cc++) dirty[off + cc] = 1;
      }
    }
  }

  // 2. 光栅化建筑/大型地物污染区 + 提取经校验的陆地可进建筑根锚点 pivotY
  const anchorSum = new Float32Array(n);
  const anchorCnt = new Uint16Array(n);
  const cPix = cover?.pixels ?? null;
  const cW = cover?.width ?? 0, cH = cover?.height ?? 0;
  const [sa, sb, sc, sd] = cover?.sceneToPixel ?? [0, 0, 0, 0];
  if (buildings) {
    for (let i = 0; i < buildings.length; i++) {
      const bl = buildings[i];
      if (bl.rawTop - bl.rawBase < 1.5) continue;
      const reach = bl.radius + step;
      const c0 = Math.max(0, Math.floor((bl.cx - reach - ox) / step));
      const c1 = Math.min(cols - 1, Math.ceil((bl.cx + reach - ox) / step));
      const r0 = Math.max(0, Math.floor((bl.cz - reach - oz) / step));
      const r1 = Math.min(rows - 1, Math.ceil((bl.cz + reach - oz) / step));
      for (let r = r0; r <= r1; r++) {
        const off = r * cols;
        for (let col = c0; col <= c1; col++) dirty[off + col] = 1;
      }
      if (bl.enterable && bl.pivotY - bl.rawBase >= -0.5 && bl.pivotY - bl.rawBase <= 5.0 && bl.rawTop - bl.pivotY >= 1.5) {
        if (cPix) {
          const pr = Math.max(0, Math.min(cH - 1, Math.round(bl.cz * sc + sd)));
          const pc = Math.max(0, Math.min(cW - 1, Math.round(bl.cx * sa + sb)));
          if (cPix[pr * cW + pc] === 5) continue; // 跳过港口水面船体
        }
        const gc = Math.round((bl.cx - ox) / step);
        const gr = Math.round((bl.cz - oz) / step);
        if (gc >= 0 && gc < cols && gr >= 0 && gr < rows) {
          const idx = gr * cols + gc;
          anchorSum[idx] += bl.pivotY;
          anchorCnt[idx]++;
        }
      }
    }
  }

  // 3. 锁定未污染格与陆地建筑锚点格，收集紧凑未锁定格列表并执行同域多源 BFS 初始化
  const dtm = new Float32Array(raw);
  const fixed = new Uint8Array(n);
  const seen = new Uint8Array(n);
  let unfixedCount = 0;
  for (let i = 0; i < n; i++) {
    if (!dirty[i]) {
      fixed[i] = 1;
      seen[i] = 1;
    } else if (anchorCnt[i] > 0) {
      const avg = anchorSum[i] / anchorCnt[i];
      dtm[i] = avg < raw[i] ? avg : raw[i];
      fixed[i] = 1;
      seen[i] = 1;
    } else {
      unfixedCount++;
    }
  }
  if (unfixedCount === 0) return { heights: dtm, seaMask: seaCell };

  const unfixed = new Int32Array(unfixedCount);
  const queue = new Int32Array(n);
  let uPos = 0, qHead = 0, qTail = 0;
  for (let r = 0; r < rows; r++) {
    const off = r * cols;
    for (let col = 0; col < cols; col++) {
      const idx = off + col;
      if (!fixed[idx]) {
        unfixed[uPos++] = idx;
      } else if (
        (r > 0 && !fixed[idx - cols])
        || (r + 1 < rows && !fixed[idx + cols])
        || (col > 0 && !fixed[idx - 1])
        || (col + 1 < cols && !fixed[idx + 1])
      ) {
        queue[qTail++] = idx;
      }
    }
  }

  while (qHead < qTail) {
    const idx = queue[qHead++];
    const r = (idx / cols) | 0, col = idx - r * cols;
    const val = dtm[idx], isS = seaCell[idx];
    if (r > 0) {
      const ni = idx - cols;
      if (!seen[ni] && seaCell[ni] === isS) { seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
    }
    if (r + 1 < rows) {
      const ni = idx + cols;
      if (!seen[ni] && seaCell[ni] === isS) { seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
    }
    if (col > 0) {
      const ni = idx - 1;
      if (!seen[ni] && seaCell[ni] === isS) { seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
    }
    if (col + 1 < cols) {
      const ni = idx + 1;
      if (!seen[ni] && seaCell[ni] === isS) { seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
    }
  }

  // 跨域兜底（仅处理四面环海且无同域锚点的孤立污染格）
  qHead = 0; qTail = 0;
  for (let k = 0; k < unfixedCount; k++) {
    const idx = unfixed[k];
    if (seen[idx]) continue;
    const r = (idx / cols) | 0, col = idx - r * cols;
    if (r > 0 && seen[idx - cols]) queue[qTail++] = idx - cols;
    else if (r + 1 < rows && seen[idx + cols]) queue[qTail++] = idx + cols;
    else if (col > 0 && seen[idx - 1]) queue[qTail++] = idx - 1;
    else if (col + 1 < cols && seen[idx + 1]) queue[qTail++] = idx + 1;
  }
  while (qHead < qTail) {
    const idx = queue[qHead++];
    const r = (idx / cols) | 0, col = idx - r * cols;
    const val = dtm[idx];
    if (r > 0 && !seen[idx - cols]) { const ni = idx - cols; seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
    if (r + 1 < rows && !seen[idx + cols]) { const ni = idx + cols; seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
    if (col > 0 && !seen[idx - 1]) { const ni = idx - 1; seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
    if (col + 1 < cols && !seen[idx + 1]) { const ni = idx + 1; seen[ni] = 1; dtm[ni] = val < raw[ni] ? val : raw[ni]; queue[qTail++] = ni; }
  }

  // 4. 仅在未锁定污染格上执行 16 轮同域 SOR 拉普拉斯松弛（保持码头与海面陡坎锐利，消除屋顶隆起）
  const omega = 1.6;
  for (let iter = 0; iter < 16; iter++) {
    for (let k = 0; k < unfixedCount; k++) {
      const idx = unfixed[k];
      const r = (idx / cols) | 0, col = idx - r * cols;
      const isS = seaCell[idx];
      let sum = 0, cnt = 0;
      if (r > 0 && seaCell[idx - cols] === isS) { sum += dtm[idx - cols]; cnt++; }
      if (r + 1 < rows && seaCell[idx + cols] === isS) { sum += dtm[idx + cols]; cnt++; }
      if (col > 0 && seaCell[idx - 1] === isS) { sum += dtm[idx - 1]; cnt++; }
      if (col + 1 < cols && seaCell[idx + 1] === isS) { sum += dtm[idx + 1]; cnt++; }
      if (cnt === 0) {
        if (r > 0) { sum += dtm[idx - cols]; cnt++; }
        if (r + 1 < rows) { sum += dtm[idx + cols]; cnt++; }
        if (col > 0) { sum += dtm[idx - 1]; cnt++; }
        if (col + 1 < cols) { sum += dtm[idx + 1]; cnt++; }
      }
      const avg = sum / cnt;
      const nv = dtm[idx] + omega * (avg - dtm[idx]);
      dtm[idx] = nv < raw[idx] ? nv : raw[idx];
    }
  }
  return { heights: dtm, seaMask: seaCell };
}

/** 双三次 Catmull-Rom 取样的裸地高度网格；网格外钳位到边界。 */
function gridSampler(info: MapInfo, cleaned: Float32Array) {
  const { cols, rows, step, origin } = info.heights;
  const maxC = cols - 1, maxR = rows - 1;
  const at = (c: number, r: number) => {
    const cc = c < 0 ? 0 : c > maxC ? maxC : c;
    const rr = r < 0 ? 0 : r > maxR ? maxR : r;
    return cleaned[rr * cols + cc];
  };
  return (x: number, z: number) => {
    const u = Math.min(Math.max((x - origin[0]) / step, 0), maxC - 1e-4);
    const v = Math.min(Math.max((z - origin[1]) / step, 0), maxR - 1e-4);
    const i = Math.floor(u), j = Math.floor(v), fx = u - i, fz = v - j;
    const r0 = catmullRom(at(i - 1, j - 1), at(i, j - 1), at(i + 1, j - 1), at(i + 2, j - 1), fx);
    const r1 = catmullRom(at(i - 1, j), at(i, j), at(i + 1, j), at(i + 2, j), fx);
    const r2 = catmullRom(at(i - 1, j + 1), at(i, j + 1), at(i + 1, j + 1), at(i + 2, j + 1), fx);
    const r3 = catmullRom(at(i - 1, j + 2), at(i, j + 2), at(i + 1, j + 2), at(i + 2, j + 2), fx);
    return catmullRom(r0, r1, r2, r3, fz);
  };
}

export async function loadReplayMap(base: string, entry: MapEntry, light: LightUniforms, theme: ReplayTheme): Promise<ReplayMap> {
  const dir = url(base, `${entry.slug}/`);
  const info = await (await fetchOk(dir + "map.json")).json() as MapInfo;
  let terrain: ReplayTerrain;
  let cover: CoverMap | null = null;
  let vectorRoads = false;
  if (info.terrain) {
    const [glbBytes, roadBytes] = await Promise.all([
      fetchOk(dir + info.terrain).then(r => r.arrayBuffer()),
      info.roads ? fetchOk(dir + info.roads).then(r => r.arrayBuffer()).catch(() => null) : Promise.resolve(null),
    ]);
    terrain = await glbTerrain(light, theme, glbBytes);
    if (roadBytes) {
      try {
        await terrain.addRoads(roadBytes);
        vectorRoads = true;
      } catch (error) {
        console.warn("道路几何载入失败，使用地表分类道路。", error);
      }
    }
    cover = await loadCoverMap(dir, vectorRoads).catch(() => null);
  } else {
    // 并行拉取高度网格、底图、建筑模板、矢量道路与地表分类图，使裸地高程（DTM）提取在建网前即可使用全部锚点与掩码
    const [heights, map, templates, roadBytes, loadedCover] = await Promise.all([
      fetchOk(dir + "terrain-heights.bin").then(r => r.arrayBuffer()),
      new TextureLoader().loadAsync(dir + "minimap.jpg"),
      info.buildings ? fetchOk(dir + info.buildings).then(r => r.arrayBuffer()).then(loadBuildingTemplates) : Promise.resolve([]),
      info.roads ? fetchOk(dir + info.roads).then(r => r.arrayBuffer()).catch(() => null) : Promise.resolve(null),
      loadCoverMap(dir, !!info.roads).catch(() => null),
    ]);
    cover = loadedCover;
    const grid = new Int16Array(heights);
    if (grid.length !== info.heights.cols * info.heights.rows) throw new Error("高度网格大小与 map.json 不符");
    map.colorSpace = SRGBColorSpace;
    map.anisotropy = 8;
    const buildingRecords = extractBuildingGroundRecords(templates);
    const { heights: cleaned } = extractBareEarthGrid(info.heights, grid, cover?.raw, buildingRecords);
    terrain = heightfieldTerrain(light, theme, {
      bounds: info.bounds,
      segments: SEGMENTS,
      heightAt: gridSampler(info, cleaned),
      map,
      templates,
      isSeaAt: loadedCover ? (x, z) => loadedCover.classAt(x, z) === 5 : undefined,
    });
    if (roadBytes) {
      try {
        await terrain.addRoads(roadBytes);
        vectorRoads = true;
      } catch (error) {
        console.warn("道路几何载入失败，使用地表分类道路。", error);
      }
    }
    if (!vectorRoads && info.roads && cover) {
      const raw = cover.raw;
      cover.dispose();
      cover = raw
        ? coverMap(raw.pixels, raw.width, raw.height, raw.sceneToPixel, false)
        : await loadCoverMap(dir, false).catch(() => null);
    }
  }
  terrain.setCover(cover);
  return { entry, info, terrain };
}
