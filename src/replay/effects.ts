// 战斗反馈：开火短闪、落点圈、落点预警、击毁扩散圈。各由自己的记录驱动，各占一次绘制。
// 半径与亮度只由“当前时间 − 事件时间”求得，暂停、倒放和逐帧导出落在同一状态。
// 闪光与扩散圈的片元写法取自 BriefingAtlas-Replay 设计预览的 fire-flashes.js、effects.js。

import {
  AdditiveBlending,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  SphereGeometry,
  type Scene,
} from "three";

import type { ReplayTheme } from "./theme";

export const PULSE_SECONDS = 1.65;
export const FLASH_SECONDS = 0.36;
export const IMPACT_SECONDS = 1.2;
export const SUPPLY_BLAST_SECONDS = 1.4;
export const NUCLEAR_SECONDS = 5.5;

interface Point3 { x: number; y: number; z: number }

/** 平放在地面的圆形效果：一组实例，progress 为 0–1 的进度；colored 时每个实例带颜色（vColor）。 */
function groundQuads(scene: Scene, capacity: number, fragment: string, uniforms: Record<string, { value: unknown }>, order: number, colored = false) {
  const quad = new PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  const progress = new InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage);
  quad.setAttribute("progress", progress);
  const mesh = new InstancedMesh(quad, new ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */ `
      attribute float progress;
      varying vec2 vUv;
      varying float vProgress;
      varying vec3 vColor;
      void main() {
        vUv = uv * 2.0 - 1.0;
        vProgress = progress;
        #ifdef USE_INSTANCING_COLOR
        vColor = instanceColor;
        #else
        vColor = vec3(1.0);
        #endif
        gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: fragment,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    blending: AdditiveBlending,
  }), capacity);
  mesh.instanceMatrix.setUsage(DynamicDrawUsage);
  if (colored) mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  scene.add(mesh);
  return { mesh, progress, count: 0 };
}

export class EffectLayer {
  private pulses;
  private impacts;
  private marks;
  private supplyBlasts;
  private nuclearWaves;
  private nuclearDomes: { mesh: InstancedMesh; progress: InstancedBufferAttribute; count: number };
  private flashes: Points;
  private flashPos: Float32BufferAttribute;
  private flashPower: Float32BufferAttribute;
  private flashSize: Float32BufferAttribute;
  private flashCount = 0;
  private matrix = new Matrix4();
  private worldPerPixel = 1;

  constructor(scene: Scene, theme: ReplayTheme, pixelRatio: number | { value: number }, capacity = 1024) {
    this.supplyBlasts = groundQuads(scene, capacity, /* glsl */ `
      varying vec2 vUv;
      varying float vProgress;
      void main() {
        float radius = mix(0.15, 0.95, 1.0 - pow(1.0 - vProgress, 2.0));
        float r = length(vUv);
        float aa = max(0.006, fwidth(r));
        float ring = 1.0 - smoothstep(0.013, 0.013 + aa, abs(r - radius));
        gl_FragColor = vec4(1.0, 0.24, 0.012, ring * (1.0 - vProgress));
        #include <colorspace_fragment>
      }`, {}, 6);
    this.pulses = groundQuads(scene, capacity, /* glsl */ `
      uniform vec3 uRing;
      uniform vec3 uCore;
      varying vec2 vUv;
      varying float vProgress;
      void main() {
        float r = length(vUv);
        float d = abs(r - 0.82);
        float aa = max(0.012, fwidth(r));
        float line = 1.0 - smoothstep(0.014, 0.014 + aa, d);
        float halo = exp(-d * 16.0) * step(r, 1.0);
        float strength = pow(1.0 - vProgress, 0.7);
        vec3 color = mix(uCore * 1.3, uRing * 1.8, line);
        gl_FragColor = vec4(color, strength * (0.9 * line + 0.45 * halo));
        #include <colorspace_fragment>
      }`, { uRing: { value: new Color(theme.pulse.ring) }, uCore: { value: new Color(theme.pulse.core) } }, 6);

    // 落点圈：杀伤半径内一层淡淡的填充，边缘一道细环；随时间扩到全半径并淡出
    this.impacts = groundQuads(scene, capacity, /* glsl */ `
      uniform vec3 uColor;
      varying vec2 vUv;
      varying float vProgress;
      void main() {
        float r = length(vUv);
        float grow = 0.35 + 0.65 * (1.0 - pow(1.0 - vProgress, 3.0));
        float aa = max(0.01, fwidth(r));
        float edge = 1.0 - smoothstep(0.02, 0.02 + aa * 1.5, abs(r - grow));
        float fill = (1.0 - smoothstep(grow - aa, grow, r)) * (0.18 + 0.5 * (1.0 - smoothstep(0.0, 0.25, vProgress)) * (1.0 - r));
        float fade = pow(1.0 - vProgress, 1.4);
        gl_FragColor = vec4(uColor * 1.4, fade * (0.75 * edge + fill));
        #include <colorspace_fragment>
      }`, { uColor: { value: new Color(theme.impact) } }, 5);

    // 落点预警：间瞄炮弹与航弹飞行途中，在落点画一圈虚线和中心点，越接近落地越亮
    this.marks = groundQuads(scene, capacity, /* glsl */ `
      varying vec2 vUv;
      varying float vProgress;
      varying vec3 vColor;
      void main() {
        float r = length(vUv);
        float aa = fwidth(r);
        float ring = 1.0 - smoothstep(aa * 0.7, aa * 1.7, abs(r - 0.9));
        float dash = step(0.42, fract(atan(vUv.y, vUv.x) / 6.2831853 * 16.0));
        float pip = 1.0 - smoothstep(aa * 1.2, aa * 2.4, r);
        float fill = (1.0 - smoothstep(0.86, 0.9, r)) * 0.07 * vProgress;
        float a = (0.28 + 0.72 * vProgress * vProgress) * (ring * dash + pip) + fill;
        gl_FragColor = vec4(vColor * 1.25, a);
        #include <colorspace_fragment>
      }`, {}, 5, true);

    // 核爆地面冲击波与灼热地晕：初爆致盲白金闪光 + 锐利马赫杆扩散环 + 次级琥珀热浪（无贴图、空闲零绘制）
    this.nuclearWaves = groundQuads(scene, 16, /* glsl */ `
      varying vec2 vUv;
      varying float vProgress;
      void main() {
        float r = length(vUv);
        if (r > 1.0) discard;
        float p = vProgress;
        float aa = max(0.007, fwidth(r));
        // 1. 瞬时核心闪光（前 14% 进度明亮收缩，不把整片压成纯白死块）
        float flash = exp(-r * r * mix(8.0, 22.0, p)) * pow(1.0 - smoothstep(0.0, 0.24, p), 1.8);
        // 2. 主超压冲击波前锋环（快速扩展至半径 0.98，边缘锐利带内侧微晕）
        float shockR = mix(0.14, 0.98, 1.0 - pow(1.0 - p, 2.3));
        float shockRing = (1.0 - smoothstep(0.012, 0.018 + aa * 1.8, abs(r - shockR))) * pow(1.0 - p, 0.75);
        float shockTrail = exp(-max(0.0, shockR - r) * 18.0) * step(r, shockR) * 0.30 * pow(1.0 - p, 1.1);
        // 3. 次级琥珀热辐射圈与地面灼热余烬晕
        float wave2R = mix(0.08, 0.68, 1.0 - pow(1.0 - p, 1.75));
        float wave2 = (1.0 - smoothstep(0.016, 0.026 + aa * 1.8, abs(r - wave2R))) * 0.55 * pow(1.0 - p, 1.15);
        float scorch = exp(-r * r * 6.5) * 0.42 * pow(1.0 - p, 1.1);
        vec3 flashCol = vec3(1.0, 0.94, 0.78) * (1.45 * flash);
        vec3 ringCol = mix(vec3(1.0, 0.78, 0.38), vec3(1.0, 0.38, 0.08), p) * (1.25 * shockRing + shockTrail);
        vec3 emberCol = vec3(1.0, 0.42, 0.08) * (wave2 + scorch);
        vec3 col = flashCol + ringCol + emberCol;
        float alpha = clamp(flash * 0.9 + shockRing * 0.92 + shockTrail + wave2 * 0.62 + scorch, 0.0, 0.95);
        gl_FragColor = vec4(col, alpha);
        #include <colorspace_fragment>
      }`, {}, 7);

    // 核爆三维升腾火球与热穹顶（轻量化 20×14 实例化球体，标准透明混合呈现清晰白金核心-琥珀火球层次，无核爆时零绘制）
    const domeGeo = new SphereGeometry(1, 20, 14);
    const domeProg = new InstancedBufferAttribute(new Float32Array(16), 1).setUsage(DynamicDrawUsage);
    domeGeo.setAttribute("progress", domeProg);
    const domeMesh = new InstancedMesh(domeGeo, new ShaderMaterial({
      vertexShader: /* glsl */ `
        attribute float progress;
        varying vec3 vNormal;
        varying vec3 vWorld;
        varying float vProgress;
        varying float vLocalY;
        void main() {
          vProgress = progress;
          vLocalY = position.y;
          mat4 model = modelMatrix * instanceMatrix;
          vec4 world = model * vec4(position, 1.0);
          vWorld = world.xyz;
          vNormal = normalize(mat3(model) * normal);
          gl_Position = projectionMatrix * viewMatrix * world;
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vNormal;
        varying vec3 vWorld;
        varying float vProgress;
        varying float vLocalY;
        void main() {
          vec3 n = normalize(vNormal);
          vec3 v = normalize(cameraPosition - vWorld);
          float facing = max(dot(n, v), 0.0);
          float core = pow(facing, 1.15);
          float topHeat = smoothstep(-0.7, 0.85, vLocalY);
          // 中心炽白金 -> 中层熔金橙 -> 边缘炽热深琥珀，避免过曝成平白椭圆
          vec3 whiteHot = vec3(1.0, 0.96, 0.82);
          vec3 goldFire = vec3(1.0, 0.58, 0.14);
          vec3 deepEmber = vec3(0.82, 0.22, 0.03);
          float heat = clamp(core * (1.0 - 0.55 * vProgress) + 0.18 * topHeat, 0.0, 1.0);
          vec3 col = mix(deepEmber, goldFire, smoothstep(0.15, 0.62, heat));
          col = mix(col, whiteHot, smoothstep(0.65, 0.98, heat) * (1.0 - 0.65 * vProgress));
          float fade = pow(1.0 - vProgress, 1.15);
          float alpha = clamp((0.22 + 0.72 * pow(facing, 0.85)) * fade * (0.62 + 0.38 * topHeat), 0.0, 0.90);
          gl_FragColor = vec4(col * mix(1.35, 1.0, vProgress), alpha);
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: true,
    }), 16);
    domeMesh.instanceMatrix.setUsage(DynamicDrawUsage);
    domeMesh.frustumCulled = false;
    domeMesh.renderOrder = 8;
    domeMesh.visible = false;
    scene.add(domeMesh);
    this.nuclearDomes = { mesh: domeMesh, progress: domeProg, count: 0 };

    const geo = new BufferGeometry();
    this.flashPos = new Float32BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
    this.flashPower = new Float32BufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage);
    this.flashSize = new Float32BufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage);
    geo.setAttribute("position", this.flashPos);
    geo.setAttribute("power", this.flashPower);
    geo.setAttribute("size", this.flashSize);
    this.flashes = new Points(geo, new ShaderMaterial({
      uniforms: { uRatio: typeof pixelRatio === "number" ? { value: pixelRatio } : pixelRatio, uColor: { value: new Color(theme.flash) } },
      vertexShader: /* glsl */ `
        attribute float power;
        attribute float size;
        uniform float uRatio;
        varying float vPower;
        void main() {
          vPower = power;
          gl_PointSize = (14.0 + 14.0 * power) * size * uRatio;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vPower;
        void main() {
          vec2 p = abs(gl_PointCoord * 2.0 - 1.0);
          float r = length(p);
          float beam = exp(-min(p.x, p.y) * 26.0) * exp(-r * 3.2);
          float core = exp(-r * r * 36.0);
          gl_FragColor = vec4(uColor * 2.2, vPower * (core + 0.8 * beam) * (1.0 - smoothstep(0.6, 1.0, r)));
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: AdditiveBlending,
    }));
    this.flashes.frustumCulled = false;
    this.flashes.renderOrder = 7;
    scene.add(this.flashes);
  }

  begin(worldPerPixel: number) {
    this.worldPerPixel = worldPerPixel;
    this.pulses.count = 0;
    this.impacts.count = 0;
    this.marks.count = 0;
    this.supplyBlasts.count = 0;
    this.nuclearWaves.count = 0;
    this.nuclearDomes.count = 0;
    this.flashCount = 0;
  }

  /** 击毁扩散圈：age 为当前时间减击毁时间（秒），不在 [0, PULSE_SECONDS) 内时不画。 */
  pulse(position: Point3, age: number) {
    const q = this.pulses;
    if (age < 0 || age >= PULSE_SECONDS || q.count >= q.mesh.instanceMatrix.count) return;
    const p = age / PULSE_SECONDS;
    const r = (8 + 52 * (1 - (1 - p) ** 1.45)) * this.worldPerPixel;
    this.matrix.makeScale(r, 1, r).setPosition(position.x, position.y + 1, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.progress.setX(q.count++, p);
  }

  supplyExplosion(position: Point3, age: number) {
    const q = this.supplyBlasts;
    if (age < 0 || age >= SUPPLY_BLAST_SECONDS || q.count >= q.mesh.instanceMatrix.count) return;
    const radius = Math.max(54, 15 * this.worldPerPixel);
    this.matrix.makeScale(radius, 1, radius).setPosition(position.x, position.y + 1, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.progress.setX(q.count++, age / SUPPLY_BLAST_SECONDS);
  }

  /** 落点圈：radius 为杀伤半径（世界单位），屏幕上至少 6 像素。 */
  impact(position: Point3, radius: number, age: number) {
    const q = this.impacts;
    if (age < 0 || age >= IMPACT_SECONDS || q.count >= q.mesh.instanceMatrix.count) return;
    const r = Math.max(radius, 6 * this.worldPerPixel);
    this.matrix.makeScale(r, 1, r).setPosition(position.x, position.y + 0.8, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.progress.setX(q.count++, age / IMPACT_SECONDS);
  }

  /** 落点预警：progress 为飞行进度（0–1），radius 为杀伤半径（世界单位），屏幕上至少 9 像素。 */
  mark(position: Point3, radius: number, progress: number, color: Color) {
    const q = this.marks;
    if (progress < 0 || progress >= 1 || q.count >= q.mesh.instanceMatrix.count) return;
    const r = Math.max(radius, 9 * this.worldPerPixel);
    this.matrix.makeScale(r, 1, r).setPosition(position.x, position.y + 0.8, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.mesh.setColorAt(q.count, color);
    q.progress.setX(q.count++, progress);
  }

  /** 核爆视觉：地面超压冲击波环 + 升腾白金-琥珀热球，无额外贴图、空闲零绘制。 */
  nuclear(position: Point3, radius: number, age: number) {
    if (age < 0 || age >= NUCLEAR_SECONDS) return;
    const p = age / NUCLEAR_SECONDS;
    const w = this.nuclearWaves;
    if (w.count < w.mesh.instanceMatrix.count) {
      const r = Math.max(radius * 1.45, 360, 28 * this.worldPerPixel);
      this.matrix.makeScale(r, 1, r).setPosition(position.x, position.y + 1.4, position.z);
      w.mesh.setMatrixAt(w.count, this.matrix);
      w.progress.setX(w.count++, p);
    }
    const d = this.nuclearDomes;
    if (d.count < d.mesh.instanceMatrix.count) {
      const baseR = Math.max(radius * 0.42, 120);
      const grow = 0.28 + 0.72 * (1 - (1 - p) ** 2.4);
      const rx = baseR * grow * (1 + 0.32 * p);
      const ry = baseR * grow * (0.95 - 0.20 * p);
      const riseY = Math.max(12, baseR * (0.12 + 1.15 * Math.pow(p, 0.72)));
      this.matrix.makeScale(rx, ry, rx).setPosition(position.x, position.y + riseY, position.z);
      d.mesh.setMatrixAt(d.count, this.matrix);
      d.progress.setX(d.count++, p);
    }
  }

  /** 开火短闪：age 为当前时间减开火时间（秒），size 按武器放大或缩小。 */
  flash(position: Point3, age: number, size = 1) {
    if (age < 0 || age >= FLASH_SECONDS || size <= 0 || this.flashCount >= this.flashPower.count) return;
    this.flashPos.setXYZ(this.flashCount, position.x, position.y + 2, position.z);
    this.flashSize.setX(this.flashCount, size);
    this.flashPower.setX(this.flashCount++, (1 - age / FLASH_SECONDS) ** 0.65);
  }

  end() {
    for (const q of [this.pulses, this.impacts, this.marks, this.supplyBlasts, this.nuclearWaves, this.nuclearDomes]) {
      q.mesh.count = q.count;
      q.mesh.visible = q.count > 0;
      q.mesh.instanceMatrix.needsUpdate = true;
      if (q.mesh.instanceColor) q.mesh.instanceColor.needsUpdate = true;
      q.progress.needsUpdate = true;
    }
    this.flashes.geometry.setDrawRange(0, this.flashCount);
    this.flashes.visible = this.flashCount > 0;
    this.flashPos.needsUpdate = true;
    this.flashPower.needsUpdate = true;
    this.flashSize.needsUpdate = true;
  }

  get stats() {
    return {
      pulses: this.pulses.count,
      impacts: this.impacts.count,
      marks: this.marks.count,
      flashes: this.flashCount,
      nukes: this.nuclearWaves.count,
    };
  }

  setTheme(theme: ReplayTheme) {
    const p = (this.pulses.mesh.material as ShaderMaterial).uniforms;
    p.uRing.value.set(theme.pulse.ring);
    p.uCore.value.set(theme.pulse.core);
    (this.impacts.mesh.material as ShaderMaterial).uniforms.uColor.value.set(theme.impact);
    (this.flashes.material as ShaderMaterial).uniforms.uColor.value.set(theme.flash);
  }
}
