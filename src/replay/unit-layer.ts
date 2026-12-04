// 地图上的单位：每个兵种一组实例，画成半透明的全息模型（先写深度再着色，各两次绘制）；
// 另有脚下光斑、空中单位的高度引线、选中与悬停圈。每帧 begin → add… → end，全场几千个单位也只有三十余次绘制。

import {
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  PlaneGeometry,
  Quaternion,
  ShaderMaterial,
  Vector3,
  type Camera,
  type Scene,
} from "three";

import { applyLight, lightUniforms, padMaterial, unitMaterials, type LightUniforms } from "./materials";
import { modelScale, unitModel, unitModelKinds, type ModelKind, type UnitModel } from "./models";
import type { ReplayTheme } from "./theme";

interface KindBatch {
  model: UnitModel;
  geometry: BufferGeometry;
  depth: InstancedMesh;
  body: InstancedMesh;
  fade: InstancedBufferAttribute;
  cover: InstancedBufferAttribute;
  materials: ReturnType<typeof unitMaterials>;
  count: number;
  scale: number;
}

export interface UnitDraw {
  id: number;
  kind: ModelKind;
  /** 模型原点：地面单位为地表落点，空中单位为机身中心。 */
  position: Vector3;
  /** 地表高度，用于光斑与高度引线。 */
  ground: number;
  yaw: number;
  color: Color;
  /** 整体不透明度：残骸小于 1。 */
  fade?: number;
  /** 处在林地里的程度（0～1）：填充降低并缓慢闪烁。 */
  cover?: number;
  /** 额外放大，选中单位用。 */
  scale?: number;
  /** 不画光斑与引线（残骸）。 */
  bare?: boolean;
  /** 在空中：光斑缩小并画高度引线。缺省按模型（直升机、固定翼、无人机）；悬空的“其他”类（气球）要显式给出。 */
  air?: boolean;
}

const UP = new Vector3(0, 1, 0);

/** 屏幕宽度恒定的地面圈，四段留缺口，像瞄准框。 */
function ringMaterial(color: string, opacity: number) {
  return new ShaderMaterial({
    uniforms: { uColor: { value: new Color(color) }, uOpacity: { value: opacity }, uWidth: { value: 0.1 } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() { vUv = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uWidth;
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        float aa = fwidth(r);
        float band = smoothstep(1.0 - uWidth - aa, 1.0 - uWidth, r) * (1.0 - smoothstep(1.0 - aa, 1.0, r));
        float angle = atan(vUv.y, vUv.x);
        float gap = smoothstep(0.16, 0.2, abs(sin(angle * 2.0 + 0.7854)));
        gl_FragColor = vec4(uColor, band * gap * uOpacity);
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    depthTest: false,
  });
}

export class UnitLayer {
  readonly light: LightUniforms;
  private batches = new Map<ModelKind, KindBatch>();
  private pads: InstancedMesh;
  private padStrength: InstancedBufferAttribute;
  private padCount = 0;
  private stems: LineSegments;
  private stemPositions: Float32BufferAttribute;
  private stemColors: Float32BufferAttribute;
  private stemCount = 0;
  private selectRing: Mesh;
  private hoverRing: Mesh;
  private matrix = new Matrix4();
  private quat = new Quaternion();
  private scaleVec = new Vector3();
  private worldPerPixel = 1;
  private viewDistance = 1800;
  private density = 1;
  private theme: ReplayTheme;
  /** 林地闪烁用的墙钟秒数（与对局时间无关，暂停时也在闪）。 */
  private time = { value: 0 };
  private coverCount = 0;
  /** 本帧画出的单位：用于屏幕空间点选。 */
  private drawn: { id: number; x: number; y: number; z: number; r: number }[] = [];
  private drawnIndex = 0;
  selected: number | null = null;
  hovered: number | null = null;
  showPads = true;

  /** capacity 为每个兵种的初始实例数（不够时翻倍），total 为光斑与高度引线的上限。 */
  constructor(private scene: Scene, theme: ReplayTheme, private pixelRatio: number | { value: number } = 1, capacity = 256, total = 4096) {
    this.theme = theme;
    this.light = lightUniforms(theme);
    for (const kind of unitModelKinds) this.batch(kind, capacity);

    const padGeo = new PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    this.padStrength = new InstancedBufferAttribute(new Float32Array(total), 1).setUsage(DynamicDrawUsage);
    padGeo.setAttribute("strength", this.padStrength);
    this.pads = new InstancedMesh(padGeo, padMaterial(theme), total);
    this.pads.instanceMatrix.setUsage(DynamicDrawUsage);
    this.pads.instanceColor = new InstancedBufferAttribute(new Float32Array(total * 3), 3).setUsage(DynamicDrawUsage);
    this.pads.frustumCulled = false;
    this.pads.renderOrder = 1;
    scene.add(this.pads);

    const stemGeo = new BufferGeometry();
    this.stemPositions = new Float32BufferAttribute(new Float32Array(total * 6), 3).setUsage(DynamicDrawUsage);
    this.stemColors = new Float32BufferAttribute(new Float32Array(total * 6), 3).setUsage(DynamicDrawUsage);
    stemGeo.setAttribute("position", this.stemPositions);
    stemGeo.setAttribute("color", this.stemColors);
    this.stems = new LineSegments(stemGeo, new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false }));
    this.stems.frustumCulled = false;
    this.stems.renderOrder = 2;
    scene.add(this.stems);

    const ringGeo = new PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    this.selectRing = new Mesh(ringGeo, ringMaterial(theme.select.ring, 0.95));
    this.hoverRing = new Mesh(ringGeo, ringMaterial(theme.select.hover, 0.6));
    for (const ring of [this.selectRing, this.hoverRing]) {
      ring.renderOrder = 5;
      ring.visible = false;
      ring.frustumCulled = false;
      scene.add(ring);
    }
  }

  private batch(kind: ModelKind, capacity: number): KindBatch {
    const existing = this.batches.get(kind);
    if (existing && existing.body.instanceMatrix.count >= capacity) return existing;
    if (existing) {
      // 只释放 GPU 缓冲，数组内容在下面复制到新实例
      this.scene.remove(existing.depth, existing.body);
      existing.depth.dispose();
      existing.body.dispose();
      existing.geometry.dispose();
    }
    const model = unitModel(kind);
    const geometry = model.geometry.clone();
    const fade = new InstancedBufferAttribute(new Float32Array(capacity).fill(1), 1).setUsage(DynamicDrawUsage);
    geometry.setAttribute("fade", fade);
    const cover = new InstancedBufferAttribute(new Float32Array(capacity * 2), 2).setUsage(DynamicDrawUsage);
    geometry.setAttribute("cover", cover);
    const materials = existing?.materials ?? unitMaterials(this.light, this.theme, !model.spec.airborne, this.pixelRatio, this.time);
    const body = new InstancedMesh(geometry, materials.body, capacity);
    body.instanceMatrix.setUsage(DynamicDrawUsage);
    body.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
    const depth = new InstancedMesh(geometry, materials.depth, capacity);
    depth.instanceMatrix = body.instanceMatrix;
    depth.instanceColor = body.instanceColor;
    // 轨迹（2）先画，再写单位深度（2.9），最后着色（3）：轨迹能透过半透明的模型
    depth.renderOrder = 2.9;
    body.renderOrder = 3;
    for (const mesh of [depth, body]) {
      mesh.frustumCulled = false;
      mesh.count = 0;
      this.scene.add(mesh);
    }
    const batch: KindBatch = { model, geometry, depth, body, fade, cover, materials, count: 0, scale: 1 };
    if (existing) {
      // 帧中途扩容：保留本帧已经写入的实例
      batch.count = existing.count;
      batch.scale = existing.scale;
      body.instanceMatrix.array.set(existing.body.instanceMatrix.array);
      body.instanceColor!.array.set(existing.body.instanceColor!.array);
      fade.array.set(existing.fade.array);
      cover.array.set(existing.cover.array);
    }
    this.batches.set(kind, batch);
    return batch;
  }

  /** 每帧开始时调用。worldPerPixel 为当前视距下一个屏幕像素对应的世界长度，seconds 为墙钟秒数（驱动林地闪烁）。 */
  begin(worldPerPixel: number, seconds = 0, viewDistance = 1800) {
    this.worldPerPixel = worldPerPixel;
    this.viewDistance = viewDistance;
    this.time.value = seconds;
    this.coverCount = 0;
    // 拉得很远时整体略缩，密集编队保持清晰不糊成一团
    this.density = Math.min(1, Math.max(0.58, 1.08 - worldPerPixel / 30));
    for (const b of this.batches.values()) {
      b.count = 0;
      b.scale = modelScale(b.model, worldPerPixel, this.density);
    }
    this.padCount = 0;
    this.stemCount = 0;
    this.drawnIndex = 0;
    this.selectRing.visible = false;
    this.hoverRing.visible = false;
  }

  /** 画一个单位，返回它在世界里的长边尺寸（轨迹的头部过渡按它取长度）。 */
  add(u: UnitDraw) {
    let b = this.batches.get(u.kind) ?? this.batch(u.kind, 64);
    if (b.count >= b.body.instanceMatrix.count) b = this.batch(u.kind, b.count * 2);
    const extra = u.scale ?? 1;
    const fade = u.fade ?? 1;
    const cover = u.cover ?? 0;
    const i = b.count++;
    if (cover > 0) this.coverCount++;
    this.quat.setFromAxisAngle(UP, u.yaw);
    this.matrix.compose(u.position, this.quat, this.scaleVec.setScalar(extra));
    b.body.setMatrixAt(i, this.matrix);
    b.body.setColorAt(i, u.color);
    b.fade.setX(i, fade);
    // 相位取自单位编号的黄金分割序列：相邻编号的单位闪烁错开
    b.cover.setXY(i, cover, (u.id * 0.618034) % 1);

    const size = b.scale * b.model.extent * extra;
    const air = u.air ?? b.model.spec.airborne;
    if (this.showPads && !u.bare && this.padCount < this.pads.instanceMatrix.count) {
      const k = this.padCount++;
      const r = size * (air ? 0.38 : 0.60);
      this.matrix.makeScale(r, 1, r).setPosition(u.position.x, u.ground + 0.4, u.position.z);
      this.pads.setMatrixAt(k, this.matrix);
      this.pads.setColorAt(k, u.color);
      this.padStrength.setX(k, (air ? 0.55 : 1) * fade * (1 - 0.4 * cover));
    }
    if (air && !u.bare && this.stemCount * 2 < this.stemPositions.count) {
      const k = this.stemCount++ * 6;
      const c = u.color;
      this.stemPositions.array.set([u.position.x, u.position.y, u.position.z, u.position.x, u.ground + 0.5, u.position.z], k);
      this.stemColors.array.set([c.r * fade, c.g * fade, c.b * fade, c.r * 0.25 * fade, c.g * 0.25 * fade, c.b * 0.25 * fade], k);
    }

    const pickY = air ? u.position.y : u.position.y + size * 0.15;
    const entry = this.drawn[this.drawnIndex] ?? (this.drawn[this.drawnIndex] = { id: 0, x: 0, y: 0, z: 0, r: 0 });
    entry.id = u.id; entry.x = u.position.x; entry.y = pickY; entry.z = u.position.z; entry.r = size * 0.5;
    this.drawnIndex++;

    if (u.id === this.selected || u.id === this.hovered) this.ring(u.id, u.position.x, u.ground, u.position.z, size * 0.72);
    return size;
  }

  /** 在任意位置画选中或悬停圈（驻守在建筑里的单位、被载运的单位用）。radius 为世界半径，至少 15 像素。 */
  ring(id: number, x: number, ground: number, z: number, radius: number) {
    if (id !== this.selected && id !== this.hovered) return;
    const ring = id === this.selected ? this.selectRing : this.hoverRing;
    const r = Math.max(radius, 15 * this.worldPerPixel);
    ring.position.set(x, ground + 0.6, z);
    ring.scale.setScalar(r);
    (ring.material as ShaderMaterial).uniforms.uWidth.value = Math.min(0.5, 1.6 * this.worldPerPixel / r);
    ring.visible = true;
  }

  /** 登记一个可点选但不画模型的位置（驻守建筑、载具里的单位）。 */
  pickable(id: number, x: number, y: number, z: number, radius: number) {
    const entry = this.drawn[this.drawnIndex] ?? (this.drawn[this.drawnIndex] = { id: 0, x: 0, y: 0, z: 0, r: 0 });
    entry.id = id; entry.x = x; entry.y = y; entry.z = z; entry.r = radius;
    this.drawnIndex++;
  }

  end() {
    for (const b of this.batches.values()) {
      b.body.count = b.count;
      b.depth.count = b.count;
      b.body.visible = b.depth.visible = b.count > 0;
      b.materials.setScale(b.scale, this.viewDistance);
      if (b.count) {
        b.body.instanceMatrix.clearUpdateRanges();
        b.body.instanceMatrix.addUpdateRange(0, b.count * 16);
        b.body.instanceMatrix.needsUpdate = true;
        b.body.instanceColor!.clearUpdateRanges();
        b.body.instanceColor!.addUpdateRange(0, b.count * 3);
        b.body.instanceColor!.needsUpdate = true;
        for (const attr of [b.fade, b.cover]) {
          attr.clearUpdateRanges();
          attr.addUpdateRange(0, b.count * attr.itemSize);
          attr.needsUpdate = true;
        }
      }
    }
    (this.pads.material as ShaderMaterial).uniforms.uViewDist.value = this.viewDistance;
    this.pads.count = this.padCount;
    this.pads.visible = this.padCount > 0;
    this.pads.instanceMatrix.needsUpdate = true;
    this.pads.instanceColor!.needsUpdate = true;
    this.padStrength.needsUpdate = true;
    this.stems.geometry.setDrawRange(0, this.stemCount * 2);
    this.stems.visible = this.stemCount > 0;
    this.stemPositions.needsUpdate = true;
    this.stemColors.needsUpdate = true;
  }

  /** 屏幕空间点选：取指针附近最近的单位；比射线求交对小模型更宽容。 */
  pick(camera: Camera, x: number, y: number, width: number, height: number, slopPx = 10) {
    const v = new Vector3();
    let best: number | null = null, bestD = Infinity;
    for (let i = 0; i < this.drawnIndex; i++) {
      const d = this.drawn[i];
      v.set(d.x, d.y, d.z).applyMatrix4(camera.matrixWorldInverse);
      // 正交投影的 w 为 1，透视投影的 w 为到镜头的纵深。
      const clipW = camera.projectionMatrix.elements[15] + v.z * camera.projectionMatrix.elements[11];
      if (clipW <= 0) continue;
      v.applyMatrix4(camera.projectionMatrix);
      if (Math.abs(v.z) > 1) continue;
      const sx = (v.x + 1) * width / 2, sy = (1 - v.y) * height / 2;
      const reach = Math.max(slopPx, d.r * camera.projectionMatrix.elements[5] * height / (2 * clipW));
      const dist = Math.hypot(sx - x, sy - y);
      if (dist < reach && dist < bestD) { bestD = dist; best = d.id; }
    }
    return best;
  }

  /** 本帧某个单位的屏幕锚点（标签位置）。 */
  anchor(id: number) {
    for (let i = 0; i < this.drawnIndex; i++) if (this.drawn[i].id === id) return this.drawn[i];
    return null;
  }

  *anchors() {
    for (let i = 0; i < this.drawnIndex; i++) yield this.drawn[i];
  }

  get stats() {
    let units = 0;
    for (const b of this.batches.values()) units += b.count;
    return { units };
  }

  /** 本帧有单位在林地里闪烁：静止时调用方应低频重绘，否则闪烁停在一帧上。 */
  get flickering() {
    return this.coverCount > 0 && this.theme.unit.coverFlicker > 0;
  }

  setTheme(theme: ReplayTheme) {
    this.theme = theme;
    applyLight(this.light, theme);
    for (const b of this.batches.values()) b.materials.setTheme(theme);
    (this.pads.material as ShaderMaterial).uniforms.uAlpha.value = theme.unit.pad;
    (this.selectRing.material as ShaderMaterial).uniforms.uColor.value.set(theme.select.ring);
    (this.hoverRing.material as ShaderMaterial).uniforms.uColor.value.set(theme.select.hover);
  }
}
