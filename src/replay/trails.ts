// 近期轨迹：面向镜头的细带，截面在片元里画成“亮芯＋柔光”，叠加混合。
// 所有单位与射弹的轨迹共用一次绘制；顶点缓冲预先分配，每帧只上传用到的部分。
// 截面做法取自 BriefingAtlas-Replay 设计预览的 tracks.js，改为四顶点加索引的四边形。

import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  Mesh,
  ShaderMaterial,
  Vector3,
  type Camera,
  type Scene,
} from "three";

export class TrailLayer {
  private xyz: Float32Array;
  private rgb: Float32Array;
  private profile: Float32Array;
  private geometry = new BufferGeometry();
  private mesh: Mesh;
  private count = 0;
  private forward = new Vector3();
  private camPos = new Vector3();
  private perspective = false;
  private toCam = new Vector3();
  private normal = new Vector3();
  private delta = new Vector3();

  constructor(scene: Scene, private capacity = 24000) {
    this.xyz = new Float32Array(capacity * 12);
    this.rgb = new Float32Array(capacity * 12);
    this.profile = new Float32Array(capacity * 8);
    const index = new Uint32Array(capacity * 6);
    for (let k = 0; k < capacity; k++) index.set([4 * k, 4 * k + 1, 4 * k + 2, 4 * k + 2, 4 * k + 1, 4 * k + 3], k * 6);
    this.geometry.setIndex(new BufferAttribute(index, 1));
    this.geometry.setAttribute("position", new BufferAttribute(this.xyz, 3).setUsage(DynamicDrawUsage));
    this.geometry.setAttribute("color", new BufferAttribute(this.rgb, 3).setUsage(DynamicDrawUsage));
    this.geometry.setAttribute("profile", new BufferAttribute(this.profile, 2).setUsage(DynamicDrawUsage));
    const material = new ShaderMaterial({
      uniforms: { uCore: { value: 0.22 } },
      vertexShader: /* glsl */ `
        attribute vec3 color;
        attribute vec2 profile;
        varying vec3 vInk;
        varying vec2 vShape;
        void main() {
          vInk = color;
          vShape = profile;
          gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uCore;
        varying vec3 vInk;
        varying vec2 vShape;
        void main() {
          float x = abs(vShape.x);
          float aa = fwidth(x);
          float core = 1.0 - smoothstep(uCore - aa, uCore + aa, x);
          float glow = exp(-x * x * 5.0) * (1.0 - smoothstep(0.7, 1.0, x));
          gl_FragColor = vec4(vInk * (1.0 + 0.45 * core), vShape.y * (0.95 * core + 0.32 * glow));
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      // 带子朝向镜头，绕序随运动方向变化，两面都画
      side: DoubleSide,
      blending: AdditiveBlending,
    });
    this.mesh = new Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    scene.add(this.mesh);
  }

  /** core 为亮芯占半宽的比例。 */
  begin(camera: Camera, core: number) {
    this.count = 0;
    camera.getWorldDirection(this.forward);
    this.perspective = camera.projectionMatrix.elements[15] < 0.5;
    if (this.perspective) camera.getWorldPosition(this.camPos);
    (this.mesh.material as ShaderMaterial).uniforms.uCore.value = core;
  }

  /** 一段轨迹。width 为半宽（世界单位），fade 为两端的不透明度。 */
  segment(a: Vector3, b: Vector3, color: Color, widthA: number, widthB: number, fadeA: number, fadeB: number) {
    if (this.count >= this.capacity) return;
    this.delta.subVectors(b, a);
    if (this.delta.lengthSq() < 1e-6) return;
    const viewDir = this.perspective
      ? this.toCam.set(this.camPos.x - (a.x + b.x) * 0.5, this.camPos.y - (a.y + b.y) * 0.5, this.camPos.z - (a.z + b.z) * 0.5)
      : this.forward;
    this.normal.crossVectors(this.delta, viewDir);
    if (this.normal.lengthSq() < 1e-6) this.normal.set(-this.delta.z, 0, this.delta.x);
    if (this.normal.lengthSq() < 1e-6) return;
    this.normal.normalize();
    const k = this.count++;
    const n = this.normal;
    const put = (v: number, p: Vector3, side: number, width: number, fade: number) => {
      const j = (k * 4 + v) * 3, q = (k * 4 + v) * 2;
      this.xyz[j] = p.x + n.x * side * width;
      this.xyz[j + 1] = p.y + n.y * side * width;
      this.xyz[j + 2] = p.z + n.z * side * width;
      this.rgb[j] = color.r; this.rgb[j + 1] = color.g; this.rgb[j + 2] = color.b;
      this.profile[q] = side; this.profile[q + 1] = fade;
    };
    put(0, a, -1, widthA, fadeA);
    put(1, a, 1, widthA, fadeA);
    put(2, b, -1, widthB, fadeB);
    put(3, b, 1, widthB, fadeB);
  }

  end() {
    for (const attr of Object.values(this.geometry.attributes) as BufferAttribute[]) {
      attr.clearUpdateRanges();
      if (this.count) {
        attr.addUpdateRange(0, this.count * 4 * attr.itemSize);
        attr.needsUpdate = true;
      }
    }
    this.geometry.setDrawRange(0, this.count * 6);
    this.mesh.visible = this.count > 0;
  }

  get segments() { return this.count; }
}

const a = new Vector3(), b = new Vector3(), mid = new Vector3(), tinted = new Color();

/** 头部过渡：离单位 s（世界单位）处的亮度倍数，0 到 head 之间由 0 平滑升到 1。 */
const ramp = (s: number, head: number) => {
  if (head <= 0 || s >= head) return 1;
  const x = s / head;
  return x * x * (3 - 2 * x);
};

/**
 * 沿位置函数画一段近期轨迹：从 now − seconds 到 now，尾端收窄、变暗。
 * at(t, out) 返回 false 表示该时刻没有采样（未入场或中断），轨迹在那里截断。
 * lift 把轨迹抬离地表（世界单位），地面单位的轨迹不被地形网格吃掉。
 * head 为单位一端的过渡长度（世界单位）：轨迹从单位处由暗渐亮，不在单位身上戛然而止，也不比单位更亮。
 */
export function appendTrail(
  layer: TrailLayer,
  at: (t: number, out: Vector3) => boolean,
  now: number,
  seconds: number,
  color: Color,
  halfWidth: number,
  gain: number,
  steps = 14,
  lift = 0,
  head = 0,
) {
  tinted.copy(color).multiplyScalar(gain);
  const dt = seconds / steps;
  if (!at(now, b)) return;
  b.y += lift;
  let fadeB = 1, distB = 0;
  const put = (p: Vector3, q: Vector3, fadeP: number, fadeQ: number, rampP: number, rampQ: number) =>
    layer.segment(p, q, tinted,
      halfWidth * (0.35 + 0.65 * fadeP) * (0.55 + 0.45 * rampP), halfWidth * (0.35 + 0.65 * fadeQ) * (0.55 + 0.45 * rampQ),
      fadeP ** 1.3 * rampP, fadeQ ** 1.3 * rampQ);
  for (let k = 1; k <= steps; k++) {
    const t = now - k * dt;
    if (!at(t, a)) return;
    a.y += lift;
    const fadeA = 1 - k / steps;
    const len = a.distanceTo(b), distA = distB + len;
    if (distB < head && distA > head && len > 0) {
      // 过渡在这一段中间结束：在过渡终点切开，前半段渐亮，后半段照常
      const f = (head - distB) / len;
      mid.lerpVectors(b, a, f);
      const fadeM = fadeB + (fadeA - fadeB) * f;
      put(mid, b, fadeM, fadeB, 1, ramp(distB, head));
      put(a, mid, fadeA, fadeM, 1, 1);
    } else {
      put(a, b, fadeA, fadeB, ramp(distA, head), ramp(distB, head));
    }
    b.copy(a);
    fadeB = fadeA;
    distB = distA;
  }
}
