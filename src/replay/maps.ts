// 地图资源：tools/replay-maps/pack_maps.py 打包的 index.json 与每张图的目录。
// Airbase 整图由 GLB 加载；其余正式地图在烘焙高度场上按游戏坐标绘制建筑与大型地物。
// 地表分类图两种都读，缺失时照常显示，只是没有林地淡化与地物着色。

import { SRGBColorSpace, TextureLoader } from "three";

import { loadCoverMap } from "./cover";
import type { LightUniforms } from "./materials";
import { glbTerrain, heightfieldTerrain, loadBuildingTemplates, type Bounds, type ReplayTerrain } from "./terrain";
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

/** 高度场的网格数：9 公里见方的地图每格约 35 米，山脊、河岸与高地坡折清晰立体。 */
const SEGMENTS = 256;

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

/** 双线性取样的高度网格；网格外取最近的边。 */
function gridSampler(info: MapInfo, grid: Int16Array) {
  const { cols, rows, step, origin, scale } = info.heights;
  return (x: number, z: number) => {
    const u = Math.min(Math.max((x - origin[0]) / step, 0), cols - 1.0001);
    const v = Math.min(Math.max((z - origin[1]) / step, 0), rows - 1.0001);
    const i = Math.floor(u), j = Math.floor(v), fx = u - i, fz = v - j;
    const at = (c: number, r: number) => grid[r * cols + c] * scale;
    const top = at(i, j) + (at(i + 1, j) - at(i, j)) * fx;
    const bottom = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * fx;
    return top + (bottom - top) * fz;
  };
}

export async function loadReplayMap(base: string, entry: MapEntry, light: LightUniforms, theme: ReplayTheme): Promise<ReplayMap> {
  const dir = url(base, `${entry.slug}/`);
  const info = await (await fetchOk(dir + "map.json")).json() as MapInfo;
  let terrain: ReplayTerrain;
  if (info.terrain) {
    terrain = await glbTerrain(light, theme, await (await fetchOk(dir + info.terrain)).arrayBuffer());
  } else {
    const [heights, map, templates] = await Promise.all([
      fetchOk(dir + "terrain-heights.bin").then(r => r.arrayBuffer()),
      new TextureLoader().loadAsync(dir + "minimap.jpg"),
      info.buildings ? fetchOk(dir + info.buildings).then(r => r.arrayBuffer()).then(loadBuildingTemplates) : [],
    ]);
    const grid = new Int16Array(heights);
    if (grid.length !== info.heights.cols * info.heights.rows) throw new Error("高度网格大小与 map.json 不符");
    map.colorSpace = SRGBColorSpace;
    map.anisotropy = 4;
    terrain = heightfieldTerrain(light, theme, { bounds: info.bounds, segments: SEGMENTS, heightAt: gridSampler(info, grid), map, templates });
  }
  let vectorRoads = false;
  if (info.roads) {
    try {
      await terrain.addRoads(await (await fetchOk(dir + info.roads)).arrayBuffer());
      vectorRoads = true;
    } catch (error) {
      console.warn("道路几何载入失败，使用地表分类道路。", error);
    }
  }
  terrain.setCover(await loadCoverMap(dir, vectorRoads).catch(() => null));
  return { entry, info, terrain };
}
