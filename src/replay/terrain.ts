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
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  PlaneGeometry,
  Quaternion,
  ShaderMaterial,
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

/** 一栋建筑的占地：中心、两条水平轴（单位向量）与半长，底面和顶面高度。 */
export interface BuildingFootprint { x: number; z: number; ux: number; uz: number; vx: number; vz: number; hx: number; hz: number; base: number; top: number }

export interface ReplayTerrain {
  root: Group;
  bounds: Bounds;
  height(x: number, z: number): number;
  rawHeight?(x: number, z: number): number;
  liftY?(x: number, rawY: number, z: number): number;
  buildings: number;
  triangles: number;
  /** 点落在某栋建筑的占地内、并且高出地面（驻守的步兵被放在楼层上）时返回建筑编号，否则 −1。 */
  buildingAt(x: number, y: number, z: number): number;
  building(id: number): BuildingFootprint | undefined;
  /** 全部实体建筑与大型遮挡地物（含不可驻守机库、工业设施），用于通视 LOS 遮蔽。 */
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

interface BuildingTemplate { geometry: BufferGeometry; matrices: Matrix4[]; enterable: boolean }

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
  matrices: Matrix4[];
  outline: InstancedMesh | null;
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

  constructor(private root: Group, private materials: ShaderMaterial[]) {}

  /** 一种建筑模板的全部实例；enterable 为 false 的大型地物只画出来，不参与驻守判定。 */
  add(template: BufferGeometry, matrices: Matrix4[], enterable = true) {
    const geometry = flatNormals(template);
    geometry.computeBoundingBox();
    const box = geometry.boundingBox!;
    const garrison = new InstancedBufferAttribute(new Float32Array(matrices.length * 4), 4).setUsage(DynamicDrawUsage);
    const destroyedAt = new InstancedBufferAttribute(new Float32Array(matrices.length).fill(Infinity), 1);
    geometry.setAttribute("garrison", garrison);
    geometry.setAttribute("destroyedAt", destroyedAt);
    // 只有含摧毁事件的批次会用到第二遍绘制。同一份几何和实例矩阵供两遍共用。
    geometry.clearGroups();
    geometry.addGroup(0, geometry.getAttribute("position").count, 0);
    geometry.addGroup(0, geometry.getAttribute("position").count, 1);
    const mesh = new InstancedMesh(geometry, this.materials[0], matrices.length);
    mesh.renderOrder = -2;
    const batch = this.batches.length;
    const center = new Vector3(), low = new Vector3(), high = new Vector3();
    matrices.forEach((m, index) => {
      mesh.setMatrixAt(index, m);
      const e = m.elements;
      const sx = Math.hypot(e[0], e[1], e[2]), sz = Math.hypot(e[8], e[9], e[10]);
      const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2;
      center.set(cx, 0, cz).applyMatrix4(m);
      low.set(cx, box.min.y, cz).applyMatrix4(m);
      high.set(cx, box.max.y, cz).applyMatrix4(m);
      const ul = Math.hypot(e[0], e[2]) || 1, vl = Math.hypot(e[8], e[10]) || 1;
      const fp: BuildingFootprint = {
        x: center.x, z: center.z, ux: e[0] / ul, uz: e[2] / ul, vx: e[8] / vl, vz: e[10] / vl,
        hx: (box.max.x - box.min.x) / 2 * sx, hz: (box.max.z - box.min.z) / 2 * sz, base: low.y, top: high.y,
      };
      if (high.y - low.y >= 2.5 && fp.hx >= 2 && fp.hz >= 2) this.occluders.push(fp);
      if (!enterable) return;
      const id = this.footprints.length;
      this.footprints.push(fp);
      this.refs.push({ batch, index });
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
    this.batches.push({ geometry, mesh, garrison, destroyedAt, matrices, outline: null });
    this.triangles += triangles(geometry) * matrices.length;
  }

  at(x: number, y: number, z: number) {
    const list = this.grid.get(Math.floor(x / CELL) * 100003 + Math.floor(z / CELL));
    if (!list) return -1;
    for (const id of list) {
      const f = this.footprints[id];
      if (y < f.base + 1.5 || y > f.top + 3) continue;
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

/** 两种来源共用：建筑、驻守、地表分类与主题。 */
function finishTerrain(
  root: Group,
  bounds: Bounds,
  height: (x: number, z: number) => number,
  ground: ReturnType<typeof terrainMaterial>,
  houses: ReturnType<typeof buildingMaterial>,
  set: BuildingSet,
  theme: ReplayTheme,
  groundTriangles: number,
  surfaceHeight: (x: number, z: number) => number,
  owned: { dispose(): void }[],
): ReplayTerrain {
  let roadTriangles = 0;
  let current = theme;
  let cover: CoverMap | null = null;
  return {
    root,
    bounds,
    height,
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
      roadTriangles = triangles(geometry);
      owned.push(geometry, material);
    },
    buildingAt: (x, y, z) => set.at(x, y, z),
    building: id => set.footprints[id],
    occluders: set.occluders,
    setGarrisons: g => set.set(g),
    frame: wpp => set.frame(wpp, current.garrison.outlinePx),
    get cover() { return cover; },
    setCover(next) {
      cover?.dispose();
      cover = next;
      ground.setCover(next?.texture ?? null, next?.uv);
    },
    setTheme(t) { current = t; ground.setTheme(t); houses.setTheme(t); },
    dispose() {
      for (const o of owned) o.dispose();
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
    buildings?: BuildingBox[]; templates?: BuildingTemplate[] },
): ReplayTerrain {
  const { bounds, segments: n } = opts;
  const w = bounds.xmax - bounds.xmin, d = bounds.zmax - bounds.zmin;
  const geo = new PlaneGeometry(w, d, n, n).rotateX(-Math.PI / 2).translate(bounds.xmin + w / 2, 0, bounds.zmin + d / 2);
  const pos = geo.getAttribute("position");
  const samples = new Float32Array((n + 1) * (n + 1));
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const y = opts.heightAt(x, z);
    pos.setY(i, y);
    const gx = Math.round((x - bounds.xmin) / w * n), gz = Math.round((z - bounds.zmin) / d * n);
    samples[gx + gz * (n + 1)] = y;
  }
  const height = gridHeight(bounds, n, samples);
  const ground = terrainMaterial(light, theme, opts.map, bounds);
  const root = new Group();
  root.add(new Mesh(geo, ground.material));

  const houses = buildingMaterial(light, theme);
  const set = new BuildingSet(root, [houses.material, houses.destroyed]);
  const unit = new BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const q = new Quaternion(), s = new Vector3(), p = new Vector3(), up = new Vector3(0, 1, 0);
  if (opts.buildings?.length) {
    set.add(unit, opts.buildings.map(b => new Matrix4().compose(p.set(b.x, height(b.x, b.z) - 0.5, b.z), q.setFromAxisAngle(up, b.yaw), s.set(b.w, b.h, b.l))));
  }
  for (const t of opts.templates ?? []) set.add(t.geometry, t.matrices, t.enterable);
  return finishTerrain(root, bounds, height, ground, houses, set, theme, triangles(geo), gridHeight(bounds, n, samples, true), [geo, unit, opts.map]);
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
  const samples = new Float32Array((n + 1) * (n + 1));
  for (let i = 0; i < pos.count; i++) {
    const gx = Math.round((pos.getX(i) - xmin) / (xmax - xmin) * n), gz = Math.round((pos.getZ(i) - zmin) / (zmax - zmin) * n);
    samples[gx + gz * (n + 1)] = pos.getY(i);
  }

  const ground = terrainMaterial(light, theme, map, bounds);
  const houses = buildingMaterial(light, theme);
  const root = new Group();
  root.add(new Mesh(geo, ground.material));
  const set = new BuildingSet(root, [houses.material, houses.destroyed]);
  for (const [template, { matrices, enterable }] of templates) set.add(template, matrices, enterable);
  return finishTerrain(root, bounds, gridHeight(bounds, n, samples), ground, houses, set, theme, triangles(geo), gridHeight(bounds, n, samples, true), [geo, map]);
}

