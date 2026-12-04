// 3D 沙盘阵营视野覆盖层（Terrain-Draped Vision & Fog-of-War Overlay）：
// 结合地形高度场（30m）与 3m 林地遮蔽实时计算 Alpha / Bravo 阵营共享光学视野与防空雷达包络，
// 直接贴合地形渲染迷雾阴影、发光视野边界与可选的实录玩家镜头（PlayerCamera）视线落点标记。

import {
  Color,
  DataTexture,
  Group,
  LinearFilter,
  Mesh,
  PlaneGeometry,
  RGBAFormat,
  RingGeometry,
  ShaderMaterial,
  UnsignedByteType,
  type Scene,
} from "three";

import { sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "./scene";
import type { Bounds, ReplayTerrain } from "./terrain";
import type { ReplayTheme } from "./theme";

export type VisionMode = "off" | "alpha" | "bravo" | "both";

export interface VisionGridSpec {
  size: number;
  bounds: Bounds;
  heights: Float32Array;
  forests: Uint8Array;
}

export interface VisionUnitInput {
  team: "alpha" | "bravo";
  x: number;
  y: number;
  z: number;
  groundOptics: number;
  radarRange: number;
  air: boolean;
}

const GROUND_OPTICS: Record<string, number> = {
  drone: 3400,
  rotorDrone: 2500,
  jet: 2400,
  attackJet: 2300,
  bomber: 2100,
  transportPlane: 1800,
  attackHeli: 2250,
  helicopter: 1950,
  heavyTransportHeli: 1750,
  sniperTeam: 2600,
  reconFoot: 2400,
  recon: 2450,
  reconIfv: 2300,
  reconTank: 2150,
  specOps: 2100,
  atgmCarrier: 1750,
  ifv: 1650,
  tank: 1550,
  shorad: 1550,
  airDefense: 1450,
  atgmTeam: 1600,
  manpadsTeam: 1550,
  assaultInfantry: 1400,
  infantry: 1350,
  artillery: 1150,
  mlrs: 1150,
  mortar: 1150,
  tacticalMissile: 1100,
  transport: 1200,
  supply: 1050,
  other: 1200,
};

const RADAR_RANGE: Record<string, number> = {
  airDefense: 3600,
  shorad: 2400,
};

export function unitVisionSpecs(unit: SceneUnit): { groundOptics: number; radarRange: number } {
  return {
    groundOptics: GROUND_OPTICS[unit.model] ?? 1350,
    radarRange: RADAR_RANGE[unit.model] ?? 0,
  };
}

/** 预采样地形高程与 3m 林地密度到 N×N 网格，供高频视野更新实现 <1ms LOS 光线步进。 */
export function buildVisionGridSpec(terrain: ReplayTerrain, size = 128): VisionGridSpec {
  const { bounds } = terrain;
  const heights = new Float32Array(size * size);
  const forests = new Uint8Array(size * size);
  const w = bounds.xmax - bounds.xmin;
  const d = bounds.zmax - bounds.zmin;
  const cover = terrain.cover;

  for (let gz = 0; gz < size; gz++) {
    const z = bounds.zmin + ((gz + 0.5) / size) * d;
    const row = gz * size;
    for (let gx = 0; gx < size; gx++) {
      const x = bounds.xmin + ((gx + 0.5) / size) * w;
      heights[row + gx] = terrain.height(x, z);
      forests[row + gx] = cover ? Math.round(cover.forest(x, z) * 255) : 0;
    }
  }
  return { size, bounds, heights, forests };
}

/**
 * 纯函数视野网格解算：向 RGBA 纹理写入
 * R = Alpha 阵营共享地面视野，G = Bravo 阵营共享地面视野，B = 双方防空雷达包络。
 */
export function computeVisionGrid(
  spec: VisionGridSpec,
  units: readonly VisionUnitInput[],
  rgbaOut: Uint8Array,
) {
  const { size, bounds, heights, forests } = spec;
  const w = Math.max(1, bounds.xmax - bounds.xmin);
  const d = Math.max(1, bounds.zmax - bounds.zmin);
  const cellW = w / size;
  const cellD = d / size;
  const cellStep = Math.min(cellW, cellD);

  for (let i = 0; i < size * size; i++) {
    const o = i * 4;
    rgbaOut[o] = 0;
    rgbaOut[o + 1] = 0;
    rgbaOut[o + 2] = 0;
    rgbaOut[o + 3] = 255;
  }

  for (const u of units) {
    const channel = u.team === "alpha" ? 0 : 1;
    const maxR = Math.max(u.groundOptics, u.radarRange);
    if (maxR <= 0) continue;

    const minGx = Math.max(0, Math.floor(((u.x - maxR - bounds.xmin) / w) * size));
    const maxGx = Math.min(size - 1, Math.ceil(((u.x + maxR - bounds.xmin) / w) * size));
    const minGz = Math.max(0, Math.floor(((u.z - maxR - bounds.zmin) / d) * size));
    const maxGz = Math.min(size - 1, Math.ceil(((u.z + maxR - bounds.zmin) / d) * size));

    const ugx = ((u.x - bounds.xmin) / w) * size - 0.5;
    const ugz = ((u.z - bounds.zmin) / d) * size - 0.5;
    const eyeY = u.y;
    const opticsR = u.groundOptics;
    const radarR = u.radarRange;
    const opticsSoft = opticsR * 0.72;

    for (let gz = minGz; gz <= maxGz; gz++) {
      const cz = bounds.zmin + ((gz + 0.5) / size) * d;
      const dz = cz - u.z;
      const dz2 = dz * dz;
      const row = gz * size;
      for (let gx = minGx; gx <= maxGx; gx++) {
        const cx = bounds.xmin + ((gx + 0.5) / size) * w;
        const dx = cx - u.x;
        const dist = Math.sqrt(dx * dx + dz2);
        if (dist > maxR) continue;
        const idx = row + gx;
        const off = idx * 4;

        if (radarR > 0 && dist <= radarR) {
          const edge = Math.abs(dist - radarR);
          if (edge < 52) {
            const rv = Math.round((1 - edge / 52) * 255);
            if (rv > rgbaOut[off + 2]) rgbaOut[off + 2] = rv;
          }
        }

        if (dist > opticsR) continue;
        const fade = dist <= opticsSoft ? 1 : Math.max(0, 1 - (dist - opticsSoft) / Math.max(1, opticsR - opticsSoft));
        const val = Math.round(fade * 255);
        if (val <= rgbaOut[off + channel]) continue;

        if (!u.air && dist > 150) {
          const targetY = heights[idx] + 2.2;
          const steps = Math.min(8, Math.max(3, Math.floor(dist / (cellStep * 2.2))));
          let blocked = false;
          let forestHits = 0;
          for (let s = 1; s < steps; s++) {
            const k = s / steps;
            const sgx = Math.min(size - 1, Math.max(0, Math.round(ugx + (gx - ugx) * k)));
            const sgz = Math.min(size - 1, Math.max(0, Math.round(ugz + (gz - ugz) * k)));
            const sIdx = sgz * size + sgx;
            const rayY = eyeY + (targetY - eyeY) * k;
            if (heights[sIdx] > rayY + 2.0) {
              blocked = true;
              break;
            }
            if (rayY - heights[sIdx] < 14 && forests[sIdx] > 110) {
              forestHits += forests[sIdx] / 255;
              if (forestHits >= 2.1) {
                blocked = true;
                break;
              }
            }
          }
          if (blocked) continue;
        }
        rgbaOut[off + channel] = val;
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
        vec4 s = texture2D(uMap, vUv);
        float aVis = s.r;
        float bVis = s.g;
        float radar = s.b;

        if (uMode == 1 || uMode == 2) {
          float vis = uMode == 1 ? aVis : bVis;
          vec3 teamCol = uMode == 1 ? vec3(0.32, 0.78, 1.0) : vec3(1.0, 0.38, 0.38);
          // 战争迷雾阴影：视野外压暗 72%，视野边界勾勒清晰亮边，视野内微亮便于一眼区分明暗
          float fog = (1.0 - smoothstep(0.16, 0.44, vis)) * 0.72;
          float rim = smoothstep(0.13, 0.0, abs(vis - 0.32));
          float lift = smoothstep(0.42, 0.78, vis) * 0.11;
          vec3 col = mix(vec3(0.015, 0.025, 0.055), teamCol, clamp(rim * 0.95 + lift * 2.2, 0.0, 1.0));
          float alpha = max(fog, max(rim * 0.72, lift));
          if (radar > 0.25) {
            float rLine = smoothstep(0.25, 0.85, radar);
            col = mix(col, vec3(0.55, 0.96, 1.0), rLine * 0.85);
            alpha = max(alpha, rLine * 0.46);
          }
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col, alpha);
        } else {
          // 双方对照模式：高对比蓝(仅Alpha) / 红(仅Bravo) / 金白(共同视野) / 深暗(双方盲区)
          float aOn = smoothstep(0.18, 0.46, aVis);
          float bOn = smoothstep(0.18, 0.46, bVis);
          float both = aOn * bOn;
          float onlyA = aOn * (1.0 - bOn);
          float onlyB = bOn * (1.0 - aOn);
          float rimA = smoothstep(0.12, 0.0, abs(aVis - 0.32)) * (1.0 - bOn * 0.5);
          float rimB = smoothstep(0.12, 0.0, abs(bVis - 0.32)) * (1.0 - aOn * 0.5);
          float fog = (1.0 - max(aOn, bOn)) * 0.62;
          vec3 aCol = vec3(0.24, 0.74, 1.0);
          vec3 bCol = vec3(1.0, 0.34, 0.34);
          vec3 bothCol = vec3(0.96, 0.88, 0.56);
          vec3 col = vec3(0.015, 0.025, 0.055) * fog
            + aCol * (onlyA * 0.38 + rimA * 0.55)
            + bCol * (onlyB * 0.38 + rimB * 0.55)
            + bothCol * (both * 0.24);
          float alpha = clamp(max(fog, max(max(onlyA * 0.38 + rimA * 0.45, onlyB * 0.38 + rimB * 0.45), both * 0.24)), 0.0, 0.82);
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(col / max(alpha, 0.001), alpha);
        }
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
  });
}

/** 3D 沙盘阵营视野与玩家镜头视线叠加层。 */
export class VisionOverlay {
  readonly root = new Group();
  private mode: VisionMode = "off";
  private spec: VisionGridSpec | null = null;
  private mesh: Mesh | null = null;
  private material: ShaderMaterial | null = null;
  private texture: DataTexture | null = null;
  private pixels = new Uint8Array(128 * 128 * 4);
  private lastTime = -Infinity;
  private lastScene: ReplayScene | null = null;
  private teamOfPlayer = new Map<number, "alpha" | "bravo">();
  private camRing: Mesh;
  private camPlayerId: number | null = null;
  private pos = { x: 0, y: 0, z: 0 };

  constructor(scene: Scene, private theme: ReplayTheme) {
    this.root.visible = false;
    const ringGeo = new RingGeometry(140, 185, 36).rotateX(-Math.PI / 2);
    const ringMat = new ShaderMaterial({
      uniforms: { uColor: { value: new Color("#ffd166") } },
      vertexShader: `void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform vec3 uColor; void main() { gl_FragColor = vec4(uColor, 0.78); }`,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    this.camRing = new Mesh(ringGeo, ringMat);
    this.camRing.visible = false;
    this.camRing.renderOrder = 6;
    this.root.add(this.camRing);
    scene.add(this.root);
  }

  get currentMode(): VisionMode { return this.mode; }
  get trackedCameraPlayer(): number | null { return this.camPlayerId; }

  setMode(mode: VisionMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.lastTime = -Infinity;
    if (this.material) {
      this.material.uniforms.uMode.value = mode === "alpha" ? 1 : mode === "bravo" ? 2 : mode === "both" ? 3 : 0;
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
    const spec = buildVisionGridSpec(terrain, 128);
    this.spec = spec;
    const { bounds } = spec;
    const w = bounds.xmax - bounds.xmin;
    const d = bounds.zmax - bounds.zmin;
    const geo = new PlaneGeometry(w, d, 96, 96).rotateX(-Math.PI / 2).translate(bounds.xmin + w / 2, 0, bounds.zmin + d / 2);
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

  update(scene: ReplayScene, terrain: ReplayTerrain, time: number) {
    if (this.lastScene !== scene) {
      this.lastScene = scene;
      this.teamOfPlayer = new Map(scene.players.map(p => [p.id, p.team]));
      this.lastTime = -Infinity;
    }

    if (this.camPlayerId !== null) {
      const cam = scene.cameras.find(c => c.player === this.camPlayerId);
      if (cam && sampleTrack(cam.track, time, this.pos)) {
        const gy = terrain.height(this.pos.x, this.pos.z);
        this.camRing.position.set(this.pos.x, gy + 5, this.pos.z);
        this.camRing.visible = true;
      } else {
        this.camRing.visible = false;
      }
    }

    if (this.mode === "off" || !this.spec || !this.texture) return;
    if (Math.abs(time - this.lastTime) < 0.45) return;
    this.lastTime = time;

    const active: VisionUnitInput[] = [];
    for (const u of scene.units) {
      const team = this.teamOfPlayer.get(u.player);
      if (!team) continue;
      if (this.mode === "alpha" && team !== "alpha") continue;
      if (this.mode === "bravo" && team !== "bravo") continue;
      if (unitPhase(u, time).phase !== "alive") continue;
      if (!sampleTrack(u.track, time, this.pos)) continue;
      const ground = terrain.height(this.pos.x, this.pos.z);
      const specs = unitVisionSpecs(u);
      active.push({
        team,
        x: this.pos.x,
        y: u.air ? Math.max(this.pos.y, ground + 25) : ground + (u.foot ? 2.2 : 3.2),
        z: this.pos.z,
        groundOptics: specs.groundOptics,
        radarRange: specs.radarRange,
        air: u.air,
      });
    }
    computeVisionGrid(this.spec, active, this.pixels);
    this.texture.needsUpdate = true;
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
    this.root.removeFromParent();
  }
}
