// 3D 沙盘真实点亮单位视野层（Terrain + Building + Forest 256×256 逐格射线通视 + 点亮连线 + 敌军迷雾状态）：
// 1. 将 30m 地形高程、全部实体建筑/机库顶高（occluders）与 3m 林地掩体光栅化到 256×256（~35m）通视网格；
// 2. 用 240 射线极坐标地平线追踪（Polar Horizon Raycast）计算每栋建筑、山脊、林带投下的真实遮挡阴影扇，彻底取代假大圆；
// 3. 同步计算全图每个敌方单位的精确点亮状态（spotted / firing_exposed / hidden），驱动 3D 模型幽灵化、兵牌点亮标记与 3D 点亮通视线；
// 4. 选中单个单位时在地面高亮该单单位自己的精确通视扇面（类似游戏内按 Alt 查看单单位通视线）。

import {
  BufferGeometry,
  Color,
  DataTexture,
  DynamicDrawUsage,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  LinearFilter,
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
  /** 地表高程（不含建筑） */
  heights: Float32Array;
  /** 含建筑/机库屋顶高度的真实遮挡高程 */
  occluders: Float32Array;
  /** 0..255 林地密度（3m CoverMap 采样） */
  forests: Uint8Array;
  /** 0..255 建成区/屋顶标记（供对空遮蔽衰减） */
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

const GRID_SIZE = 256;
const NUM_RAYS = 480;
const RAY_COS = new Float32Array(NUM_RAYS);
const RAY_SIN = new Float32Array(NUM_RAYS);
for (let i = 0; i < NUM_RAYS; i++) {
  const a = (i / NUM_RAYS) * Math.PI * 2;
  RAY_COS[i] = Math.cos(a);
  RAY_SIN[i] = Math.sin(a);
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
  // 给细窄楼体略留半格光栅化裕量，防止 15m 宽长楼落在两格之间漏光
  const pad = Math.min(cellW, cellD) * 0.42;

  for (const b of buildings) {
    const reach = Math.hypot(b.hx, b.hz) + pad;
    const minGx = Math.max(0, Math.floor(((b.x - reach - bounds.xmin) / w) * size));
    const maxGx = Math.min(size - 1, Math.ceil(((b.x + reach - bounds.xmin) / w) * size));
    const minGz = Math.max(0, Math.floor(((b.z - reach - bounds.zmin) / d) * size));
    const maxGz = Math.min(size - 1, Math.ceil(((b.z + reach - bounds.zmin) / d) * size));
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
          const bTop = b.rawTop ?? b.top;
          if (bTop > occluders[idx]) occluders[idx] = bTop;
          built[idx] = 255;
        }
      }
    }
  }
}

/** 预采样地形高程、实体建筑屋顶高程与 3m 林地密度到 256×256 网格。 */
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

/** 在预采样 256×256 遮挡高程图上 O(1) 查询含建筑屋顶的遮挡高度。 */
export function sampleOccluderHeight(spec: VisionGridSpec, x: number, z: number): number {
  const { size, bounds, occluders } = spec;
  const gx = Math.floor(((x - bounds.xmin) / Math.max(1, bounds.xmax - bounds.xmin)) * size);
  const gz = Math.floor(((z - bounds.zmin) / Math.max(1, bounds.zmax - bounds.zmin)) * size);
  if (gx < 0 || gx >= size || gz < 0 || gz >= size) return -Infinity;
  return occluders[gz * size + gx];
}

/**
 * 256×256 逐格极坐标地平线射线通视解算（Polar Horizon Raycast）：
 * R = Alpha 阵营共享视野，G = Bravo 阵营共享视野，B = 当前选中单单位精确通视扇面（Alt 式检视）。
 */
export function computeVisionGrid(
  spec: VisionGridSpec,
  units: readonly VisionUnitInput[],
  rgbaOut: Uint8Array,
) {
  const { size, bounds, heights, occluders, forests, built } = spec;
  const w = Math.max(1, bounds.xmax - bounds.xmin);
  const d = Math.max(1, bounds.zmax - bounds.zmin);
  const cellW = w / size;
  const cellD = d / size;
  const stepM = Math.min(cellW, cellD) * 0.85;
  const invW = size / w;
  const invD = size / d;

  for (let i = 0; i < size * size; i++) {
    const o = i * 4;
    rgbaOut[o] = 0;
    rgbaOut[o + 1] = 0;
    rgbaOut[o + 2] = 0;
    rgbaOut[o + 3] = 255;
  }

  for (const u of units) {
    // 过境战斗机/轰炸机除非被选中，否则不在地面画全图透视大圆饼（仍参与真实点亮计算）
    if (u.fixedWingNonRecon && !u.selected) continue;
    const opticsR = u.groundOptics;
    if (opticsR <= 0) continue;

    const channel = u.team === "alpha" ? 0 : 1;
    const writeSelected = !!u.selected;
    const opticsSoft = opticsR * 0.76;
    const eyeY = u.y;
    const maxSteps = Math.max(2, Math.ceil(opticsR / stepM));

    // 先照亮自身脚下 1 格
    const sgx0 = Math.floor((u.x - bounds.xmin) * invW);
    const sgz0 = Math.floor((u.z - bounds.zmin) * invD);
    if (sgx0 >= 0 && sgx0 < size && sgz0 >= 0 && sgz0 < size) {
      const o0 = (sgz0 * size + sgx0) * 4;
      rgbaOut[o0 + channel] = 255;
      if (writeSelected) rgbaOut[o0 + 2] = 255;
    }

    // 240 条射线向外逐格推进，精确追踪山脊/楼顶最大仰角（maxSlope）与林地穿透深度（forestDepth）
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

        if (!u.air) {
          // 地面单位：若目标地面在山脊或前排建筑投下的视平线阴影之下，则不可见
          if (!hitWall && targetSlope >= maxSlope - 0.0015) {
            const forestFactor = Math.max(0.2, 1 - (forestDepth / 150) * 0.75);
            const distFade = dist <= opticsSoft ? 1 : Math.max(0, 1 - (dist - opticsSoft) / Math.max(1, opticsR - opticsSoft));
            const val = Math.round(distFade * forestFactor * 255);
            const off = idx * 4;
            if (val > rgbaOut[off + channel]) rgbaOut[off + channel] = val;
            if (writeSelected && val > rgbaOut[off + 2]) rgbaOut[off + 2] = val;
          }
          // 自身所在建筑格（s <= 1）允许从楼里向外看，超出自身楼体后的任何楼房/山脊立刻更新遮挡地平线
          if (s >= 2 && occSlope > maxSlope) {
            maxSlope = occSlope;
          }
          // 撞上实体高楼墙体（非自身驻守楼）：允许看到建筑迎面外墙，其后全部进入建筑阴影
          if (s >= 2 && isBuildingCell && occY > eyeY + 1.2) {
            hitWall = true;
          }
          // 3m 林带累计穿透深度：穿过 ~135m 密林后完全遮断视线
          if (s >= 2 && forests[idx] > 90 && (groundY + 14 > eyeY + maxSlope * dist || groundY + 14 > eyeY)) {
            forestDepth += (forests[idx] / 255) * stepM;
            if (forestDepth >= 135) break;
          }
        } else {
          // 空中单位（直升机/侦察无人机）：可越过矮楼，但仍受高大山脊仰角遮挡，且林地/建成区目标隐蔽强、可见度衰减
          if (targetSlope >= maxSlope - 0.001) {
            const coverPenalty = forests[idx] > 110 ? 0.42 : built[idx] > 140 ? 0.55 : 1.0;
            const effR = opticsR * coverPenalty;
            if (dist <= effR) {
              const effSoft = effR * 0.74;
              const distFade = dist <= effSoft ? 1 : Math.max(0, 1 - (dist - effSoft) / Math.max(1, effR - effSoft));
              const val = Math.round(distFade * 255);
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
}

function overlayMaterial(tex: DataTexture, theme: ReplayTheme) {
  return new ShaderMaterial({
    uniforms: {
      uMap: { value: tex },
      uMode: { value: 0 },
      uAlphaColor: { value: new Color(theme.objective.alpha) },
      uBravoColor: { value: new Color(theme.objective.bravo) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform int uMode;
      uniform vec3 uAlphaColor;
      uniform vec3 uBravoColor;
      varying vec2 vUv;

      void main() {
        if (uMode == 0) discard;
        float edgeQ = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
        float edgeFade = smoothstep(0.0, 0.016, edgeQ);
        if (edgeFade < 0.01) discard;
        vec4 s = texture2D(uMap, vUv);
        float aVis = s.r;
        float bVis = s.g;
        float selVis = s.b;

        if (uMode == 1 || uMode == 2) {
          float vis = uMode == 1 ? aVis : bVis;
          vec3 teamCol = uMode == 1 ? vec3(0.30, 0.78, 1.0) : vec3(1.0, 0.36, 0.36);
          // 战争迷雾阴影：视野外深暗压低，真实建筑/山脊/树林阴影清晰锐利，视野边界勾勒细亮线
          float fog = (1.0 - smoothstep(0.14, 0.40, vis)) * 0.68;
          float rim = smoothstep(0.12, 0.0, abs(vis - 0.30));
          float lift = smoothstep(0.38, 0.76, vis) * 0.09;
          vec3 col = mix(vec3(0.012, 0.022, 0.048), teamCol, clamp(rim * 0.92 + lift * 2.0, 0.0, 1.0));
          float alpha = max(fog, max(rim * 0.65, lift));
          // 若用户选中了单个单位，用明亮暖金色高亮该单位自己的精确通视扇面（类似游戏内 Alt 键）
          if (selVis > 0.16) {
            float selFill = smoothstep(0.16, 0.55, selVis) * 0.22;
            float selRim = smoothstep(0.11, 0.0, abs(selVis - 0.32)) * 0.78;
            col = mix(col, vec3(1.0, 0.88, 0.36), clamp(selFill * 2.6 + selRim, 0.0, 1.0));
            alpha = max(alpha, max(selFill, selRim * 0.72));
          }
          alpha *= edgeFade;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col, alpha);
        } else {
          float aOn = smoothstep(0.16, 0.42, aVis);
          float bOn = smoothstep(0.16, 0.42, bVis);
          float both = aOn * bOn;
          float onlyA = aOn * (1.0 - bOn);
          float onlyB = bOn * (1.0 - aOn);
          float rimA = smoothstep(0.11, 0.0, abs(aVis - 0.30)) * (1.0 - bOn * 0.5);
          float rimB = smoothstep(0.11, 0.0, abs(bVis - 0.30)) * (1.0 - aOn * 0.5);
          float fog = (1.0 - max(aOn, bOn)) * 0.60;
          vec3 aCol = vec3(0.24, 0.74, 1.0);
          vec3 bCol = vec3(1.0, 0.34, 0.34);
          vec3 bothCol = vec3(0.96, 0.88, 0.56);
          vec3 col = vec3(0.012, 0.022, 0.048) * fog
            + aCol * (onlyA * 0.36 + rimA * 0.52)
            + bCol * (onlyB * 0.36 + rimB * 0.52)
            + bothCol * (both * 0.24);
          float alpha = clamp(max(fog, max(max(onlyA * 0.36 + rimA * 0.42, onlyB * 0.36 + rimB * 0.42), both * 0.24)), 0.0, 0.80);
          if (selVis > 0.16) {
            float selRim = smoothstep(0.11, 0.0, abs(selVis - 0.32));
            col = mix(col / max(alpha, 0.001), vec3(1.0, 0.88, 0.36), clamp(selRim * 0.9 + 0.22, 0.0, 1.0));
            alpha = max(alpha, max(0.24, selRim * 0.75)) * edgeFade;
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
  });
}

const MAX_SPOT_RAYS = 24;

/** 3D 沙盘真实点亮单位视野、建筑/林地/地形通视阴影与 3D 点亮连线层。 */
export class VisionOverlay {
  readonly root = new Group();
  private mode: VisionMode = "off";
  private spec: VisionGridSpec | null = null;
  private mesh: Mesh | null = null;
  private material: ShaderMaterial | null = null;
  private texture: DataTexture | null = null;
  private pixels = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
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
  private spottingMap = new Map<number, UnitVisibility>();
  private hiddenIds = new Set<number>();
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
    this.spotPositions = new Float32BufferAttribute(new Float32Array(MAX_SPOT_RAYS * 6), 3).setUsage(DynamicDrawUsage);
    this.spotColors = new Float32BufferAttribute(new Float32Array(MAX_SPOT_RAYS * 6), 3).setUsage(DynamicDrawUsage);
    lineGeo.setAttribute("position", this.spotPositions);
    lineGeo.setAttribute("color", this.spotColors);
    lineGeo.setDrawRange(0, 0);
    this.spotLines = new LineSegments(
      lineGeo,
      new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.78, depthWrite: false }),
    );
    this.spotLines.renderOrder = 5.5;
    this.spotLines.frustumCulled = false;
    this.root.add(this.spotLines);

    scene.add(this.root);
  }

  get currentMode(): VisionMode { return this.mode; }
  get trackedCameraPlayer(): number | null { return this.camPlayerId; }
  /** 当前处于战争迷雾中（未被所选阵营点亮）的敌方单位 ID 集合，供 3D 模型半透明幽灵化。 */
  get hiddenUnits(): ReadonlySet<number> { return this.hiddenIds; }
  /** 当前视角下所有存活敌方单位的精确点亮状态（spotted / firing_exposed / hidden + spotterId + distance）。 */
  get spotting(): ReadonlyMap<number, UnitVisibility> { return this.spottingMap; }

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
      this.spotLines.geometry.setDrawRange(0, 0);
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
    this.spotLines.visible = this.mode === "alpha" || this.mode === "bravo";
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
    const geo = new PlaneGeometry(w, d, 112, 112).rotateX(-Math.PI / 2).translate(bounds.xmin + w / 2, 0, bounds.zmin + d / 2);
    const pos = geo.getAttribute("position");
    const uv = geo.getAttribute("uv");
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      pos.setY(i, terrain.height(x, z) + 2.8);
      uv.setXY(i, (x - bounds.xmin) / w, (z - bounds.zmin) / d);
    }
    const tex = new DataTexture(this.pixels, spec.size, spec.size, RGBAFormat, UnsignedByteType);
    tex.magFilter = LinearFilter;
    tex.minFilter = LinearFilter;
    tex.needsUpdate = true;

    const mat = overlayMaterial(tex, this.theme);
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

  update(scene: ReplayScene, terrain: ReplayTerrain, time: number, selectedId: number | null = null, hoveredId: number | null = null) {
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
    if (!timeChanged && !selectionChanged && !hoverChanged) return;

    this.lastSelected = selectedId;
    this.lastHovered = hoveredId;

    if (timeChanged || selectionChanged) {
      this.lastTime = time;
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
        const inBuilding = u.foot && terrain.buildingAt(this.posA.x, this.posA.y, this.posA.z) >= 0;
        active.push({
          id: u.id,
          team,
          x: this.posA.x,
          y: u.air ? Math.max(this.posA.y, ground + 25) : ground + (u.foot ? (inBuilding ? 9 : 2.2) : 3.2),
          z: this.posA.z,
          groundOptics: specs.groundOptics,
          radarRange: specs.radarRange,
          air: u.air,
          fixedWingNonRecon: specs.fixedWingNonRecon,
          selected: u.id === selectedId,
        });
      }
      computeVisionGrid(this.spec, active, this.pixels);
      this.texture.needsUpdate = true;

      // 单阵营视角下：使用含真实建筑屋顶 + 3m 林地的地形模型计算每个敌方单位的精确点亮状态
      this.spottingMap.clear();
      this.hiddenIds.clear();
      if (this.mode === "alpha" || this.mode === "bravo") {
        const spec = this.spec;
        const vTerrain: VisibilityTerrain = {
          height: (x, z) => terrain.rawHeight(x, z),
          occluderHeight: (x, z) => sampleOccluderHeight(spec, x, z),
          forestAt: (x, z) => terrain.cover?.forest(x, z) ?? 0,
          inBuilding: (x, y, z) => terrain.buildingAt(x, y, z) >= 0,
        };
        const vis = estimateTeamVisibility(scene, vTerrain, this.mode, time, this.catalog);
        for (const [uid, info] of vis) {
          this.spottingMap.set(uid, info);
          if (info.state === "hidden") this.hiddenIds.add(uid);
        }
      }
    }

    // 绘制 3D 点亮通视线（优先画当前选中/悬停敌军的点亮连线，其次画最活跃的前线点亮连线）
    this.updateSpotRays(scene, terrain, time, selectedId, hoveredId);
  }

  private updateSpotRays(
    scene: ReplayScene,
    terrain: ReplayTerrain,
    time: number,
    selectedId: number | null,
    hoveredId: number | null,
  ) {
    if (this.mode !== "alpha" && this.mode !== "bravo") {
      this.spotLines.geometry.setDrawRange(0, 0);
      return;
    }
    const candidates: { info: UnitVisibility; prio: number }[] = [];
    for (const info of this.spottingMap.values()) {
      if (info.state === "hidden" || info.spotterId === null) continue;
      const isFocus = info.unitId === selectedId || info.unitId === hoveredId || info.spotterId === selectedId || info.spotterId === hoveredId;
      const prio = isFocus ? 10000 : (info.state === "firing_exposed" ? 500 : 200) - (info.distance ?? 2000) * 0.05;
      candidates.push({ info, prio });
    }
    candidates.sort((a, b) => b.prio - a.prio);

    let count = 0;
    const posArr = this.spotPositions.array as Float32Array;
    const colArr = this.spotColors.array as Float32Array;

    for (const { info, prio } of candidates) {
      if (count >= MAX_SPOT_RAYS) break;
      // 非选中/悬停时只展示前 10 条最清晰的焦点点亮连线，避免画面变杂乱
      if (prio < 1000 && count >= 10) break;
      const spotter = scene.byId.get(info.spotterId!);
      const target = scene.byId.get(info.unitId);
      if (!spotter || !target) continue;
      if (!sampleTrack(spotter.track, time, this.posA) || !sampleTrack(target.track, time, this.posB)) continue;
      const ay = spotter.air ? terrain.liftY(this.posA.x, this.posA.y, this.posA.z) : terrain.height(this.posA.x, this.posA.z) + 5;
      const by = target.air ? terrain.liftY(this.posB.x, this.posB.y, this.posB.z) : terrain.height(this.posB.x, this.posB.z) + 5;

      const o = count * 6;
      posArr[o] = this.posA.x; posArr[o + 1] = ay; posArr[o + 2] = this.posA.z;
      posArr[o + 3] = this.posB.x; posArr[o + 4] = by; posArr[o + 5] = this.posB.z;

      const isFocus = prio >= 1000;
      const r = info.state === "firing_exposed" ? 1.0 : isFocus ? 0.35 : 0.22;
      const g = info.state === "firing_exposed" ? 0.72 : isFocus ? 0.96 : 0.80;
      const b = info.state === "firing_exposed" ? 0.20 : 1.0;
      colArr[o] = r; colArr[o + 1] = g; colArr[o + 2] = b;
      colArr[o + 3] = r; colArr[o + 4] = g; colArr[o + 5] = b;
      count++;
    }
    this.spotPositions.needsUpdate = true;
    this.spotColors.needsUpdate = true;
    this.spotLines.geometry.setDrawRange(0, count * 2);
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
    this.root.removeFromParent();
  }
}
