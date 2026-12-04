// 画布、可切换的正交与透视镜头，以及按需渲染。两种投影共享焦点、朝向和焦平面的取景高度。
// 静止时不渲染：时间、镜头、选择或尺寸变化时才画一帧；播放时随 requestAnimationFrame 连续绘制。

import { Box3, Color, OrthographicCamera, PerspectiveCamera, Plane, Raycaster, Scene, Vector2, Vector3, WebGLRenderer } from "three";

import type { Bounds } from "./terrain";
import type { ReplayTheme } from "./theme";
import type { VideoSize } from "./video-export";
import { TiltShift } from "./tilt-shift";

export type Projection = "orthographic" | "perspective";

export interface StageControls {
  /** 触屏或工具选择了平移模式时接管主键拖动。 */
  panOnDrag?(pointerType?: string): boolean;
  onHover?(x: number, y: number): void;
  onLeave?(): void;
  onClick?(x: number, y: number, pointerType?: string): void;
  /** 返回 true 表示查看器已接管这次缩放。 */
  onZoom?(factor: number, x: number, y: number): boolean;
  onPanStart?(): void;
}

const DISTANCE = 20000;

export const MIN_TILT = 0.06;
export const MAX_TILT = Math.PI / 2 - 0.001;

export function computePinchStep(prevA: { x: number; y: number }, prevB: { x: number; y: number },
  currA: { x: number; y: number }, currB: { x: number; y: number }) {
  const prevDist = Math.hypot(prevA.x - prevB.x, prevA.y - prevB.y);
  const currDist = Math.hypot(currA.x - currB.x, currA.y - currB.y);
  const midX = (currA.x + currB.x) / 2, midY = (currA.y + currB.y) / 2;
  return {
    zoomFactor: prevDist >= 4 && currDist >= 4 ? Math.max(0.5, Math.min(2, prevDist / currDist)) : 1,
    midX, midY,
    dYaw: -(midX - (prevA.x + prevB.x) / 2) * 0.006,
    dTilt: (midY - (prevA.y + prevB.y) / 2) * 0.004,
  };
}

export class ReplayStage {
  readonly renderer: WebGLRenderer;
  readonly scene = new Scene();
  private ortho = new OrthographicCamera(-1, 1, 1, -1, 1, DISTANCE * 3);
  private perspective = new PerspectiveCamera(42, 1, 1, DISTANCE * 4);
  private projection: Projection = "orthographic";
  private blur = 0;
  private tiltShift: TiltShift | null = null;
  get camera() { return this.projection === "perspective" ? this.perspective : this.ortho; }
  get currentProjection(): Projection { return this.projection; }
  /** Orbit distance for this framing, also used as the listener distance in orthographic view. */
  get viewDistance() { return this.span / (2 * Math.tan(this.perspective.fov * Math.PI / 360)); }
  readonly focus = new Vector3();
  yaw = -0.36;
  tilt = 0.82;
  /** 画面高度对应的世界长度。 */
  span = 1400;
  minSpan = 120;
  maxSpan = 20000;
  /** 每帧渲染前调用，参数为 requestAnimationFrame 的时间戳。 */
  onFrame: ((now: number) => void) | null = null;
  /** 渲染后调用：屏幕标签、统计。 */
  afterFrame: (() => void) | null = null;
  private pending = 0;
  private animating = false;
  private observer: ResizeObserver;
  private captureSize: VideoSize | null = null;
  private readonly displayPixelRatio = Math.min(window.devicePixelRatio, 2);
  readonly pixelRatio = { value: this.displayPixelRatio };
  private lastFrame = 0;
  private frameMs: number[] = [];
  cpuMs = 0;

  constructor(readonly host: HTMLElement, theme: ReplayTheme) {
    this.renderer = new WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setClearColor(new Color(theme.background));
    this.renderer.domElement.style.display = "block";
    this.renderer.domElement.style.width = this.renderer.domElement.style.height = "100%";
    this.renderer.domElement.style.touchAction = "none";
    host.append(this.renderer.domElement);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(host);
    this.resize();
  }

  get width() { return this.captureSize?.width ?? (this.host.clientWidth || 1); }
  get height() { return this.captureSize?.height ?? (this.host.clientHeight || 1); }
  get worldPerPixel() { return this.span / this.height; }

  /** 独立视图可读取此刻的镜头；焦点使用副本。 */
  viewSnapshot() {
    return { focus: this.focus.clone(), yaw: this.yaw, tilt: this.tilt, span: this.span,
      projection: this.projection, blur: this.blur } as const;
  }

  setTheme(theme: ReplayTheme) {
    this.renderer.setClearColor(new Color(theme.background));
    this.invalidate();
  }

  resize() {
    if (this.captureSize) return;
    this.sizeRenderer(this.displayPixelRatio);
    this.invalidate();
  }

  private sizeRenderer(ratio: number) {
    this.renderer.setDrawingBufferSize(this.width, this.height, ratio);
    if (ratio !== this.pixelRatio.value) this.tiltShift?.setPixelRatio(ratio);
    this.pixelRatio.value = ratio;
    this.tiltShift?.resize(this.width, this.height);
  }

  updateCamera() {
    const ratio = this.width / this.height, c = this.camera;
    this.tilt = Math.min(MAX_TILT, Math.max(MIN_TILT, this.tilt));
    let distance = DISTANCE;
    if (c instanceof PerspectiveCamera) {
      c.aspect = ratio;
      distance = this.viewDistance;
      // 动态收敛近远裁剪面：在保持前景不被裁切的前提下把战场深度缓冲精度提高 10–40 倍，消除道路/光斑 Z-fighting。
      c.near = Math.max(2, Math.min(distance * 0.01, 80));
      c.far = Math.max(DISTANCE * 3, distance * 6 + 40000);
    } else {
      c.left = -this.span * ratio / 2; c.right = this.span * ratio / 2;
      c.top = this.span / 2; c.bottom = -this.span / 2;
    }
    const ct = Math.cos(this.tilt), st = Math.sin(this.tilt), sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    c.position.set(this.focus.x + sy * ct * distance, this.focus.y + st * distance, this.focus.z + cy * ct * distance);
    // 显式给出上方向：正俯视和超低俯仰角时 lookAt 都不会退化
    c.up.set(-sy * st, ct, -cy * st);
    c.lookAt(this.focus);
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
  }

  setProjection(projection: Projection) {
    this.projection = projection;
    this.updateCamera();
    this.invalidate();
  }

  setDepthOfField(strength: number) {
    this.blur = Math.max(0, Math.min(1, strength));
    this.invalidate();
  }

  /** 请求画一帧。 */
  invalidate() {
    if (this.pending || this.captureSize) return;
    this.pending = requestAnimationFrame(now => this.frame(now));
  }

  /** 播放时连续绘制。 */
  setAnimating(on: boolean) {
    this.animating = on;
    this.lastFrame = 0;
    if (on) this.invalidate();
  }

  private frame(now: number) {
    this.pending = 0;
    if (this.lastFrame) {
      this.frameMs.push(now - this.lastFrame);
      if (this.frameMs.length > 60) this.frameMs.shift();
    }
    this.lastFrame = this.animating ? now : 0;
    const start = performance.now();
    this.updateCamera();
    this.onFrame?.(now);
    this.renderScene();
    this.cpuMs = performance.now() - start;
    this.afterFrame?.();
    if (this.animating) this.invalidate();
  }

  /** 导出按视频时间戳绘制，锁住取景尺寸，避免交互帧插入。 */
  beginCapture(view: VideoSize, output: VideoSize) {
    this.captureSize = view;
    cancelAnimationFrame(this.pending);
    this.pending = 0;
    // 相机与标记保留逻辑视口，仅提高或降低场景的实际渲染密度。
    this.sizeRenderer(Math.min(output.width / view.width, output.height / view.height));
  }

  endCapture() {
    this.captureSize = null;
    this.resize();
  }

  renderScene() {
    if (this.blur > 0) {
      this.tiltShift ??= new TiltShift(this.renderer, this.scene, this.camera);
      this.tiltShift.render(this.camera, this.blur, this.width, this.height);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  /** 连续绘制时的平均帧间隔（毫秒）。 */
  get frameInterval() {
    return this.frameMs.length ? this.frameMs.reduce((a, b) => a + b, 0) / this.frameMs.length : 0;
  }

  /** 让整张图落在画面内。 */
  fit(bounds: Bounds, y = 0, margin = 1.06) {
    this.fitPoints([new Vector3(bounds.xmin, y, bounds.zmin), new Vector3(bounds.xmax, y, bounds.zmin),
      new Vector3(bounds.xmin, y, bounds.zmax), new Vector3(bounds.xmax, y, bounds.zmax)], margin);
  }

  /** 按当前镜头的横纵轴取景，给倾斜地图上的每个目标区轮廓留出边距。 */
  fitPoints(points: Vector3[], margin = 1.16) {
    if (!points.length) return;
    this.updateCamera();
    const rotation = this.camera.quaternion;
    const inverse = rotation.clone().invert();
    const local = points.map(p => p.clone().applyQuaternion(inverse));
    const center = new Box3().setFromPoints(local).getCenter(new Vector3());
    this.focus.copy(center).applyQuaternion(rotation);
    const ratio = this.width / this.height;
    const slope = this.projection === "perspective" ? Math.tan(this.perspective.fov * Math.PI / 360) : 0;
    this.span = this.minSpan;
    for (const p of local) {
      p.sub(center);
      const half = Math.max(Math.abs(p.x) / ratio, Math.abs(p.y)) * margin + slope * p.z;
      this.span = Math.max(this.span, 2 * half);
    }
    this.invalidate();
  }

  /** 屏幕点落在 y = focus.y 平面上的世界坐标；低俯仰角射线射向地平线以外时返回 null，避免平移/缩放飞出地图。 */
  groundAt(x: number, y: number, out = new Vector3()) {
    this.updateCamera();
    const ray = new Raycaster();
    ray.setFromCamera(new Vector2(x / this.width * 2 - 1, 1 - y / this.height * 2), this.camera);
    const hit = ray.ray.intersectPlane(new Plane(new Vector3(0, 1, 0), -this.focus.y), out);
    if (!hit) return null;
    const maxReach = Math.max(this.span * 4.5, 24000);
    if (hit.distanceTo(this.focus) > maxReach) return null;
    return hit;
  }

  /** 世界坐标投影到画布像素；在镜头背后或画面外时返回 null。 */
  toScreen(p: Vector3, out = { x: 0, y: 0 }) {
    const v = p.clone().applyMatrix4(this.camera.matrixWorldInverse);
    if (this.camera instanceof PerspectiveCamera && v.z >= -this.camera.near) return null;
    v.applyMatrix4(this.camera.projectionMatrix);
    if (Math.abs(v.z) > 1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1) return null;
    out.x = (v.x + 1) * this.width / 2;
    out.y = (1 - v.y) * this.height / 2;
    return out;
  }

  zoomAt(factor: number, x = this.width / 2, y = this.height / 2) {
    const before = this.groundAt(x, y);
    this.span = Math.min(this.maxSpan, Math.max(this.minSpan, this.span * factor));
    const after = before ? this.groundAt(x, y) : null;
    if (before && after) {
      const shift = before.sub(after);
      const maxShift = this.span * 1.5;
      if (shift.length() <= maxShift) this.focus.add(shift);
    }
    this.invalidate();
  }

  /** 左键拖动旋转，中键、右键或 Shift 拖动平移，滚轮以指针为中心缩放。 */
  attachControls(handlers: StageControls = {}) {
    const el = this.renderer.domElement;
    const pointers = new Map<number, { x: number; y: number; pointerType: string }>();
    let drag: { x: number; y: number; moved: boolean; pan: boolean; anchor: Vector3 | null } | null = null;
    let panStarted = false;
    const startPan = () => {
      if (panStarted) return;
      panStarted = true;
      handlers.onPanStart?.();
    };
    const startDrag = (p: { x: number; y: number }, pan: boolean, moved = false) => {
      drag = { x: p.x, y: p.y, moved, pan, anchor: pan ? this.groundAt(p.x, p.y) : null };
    };
    const orbit = (dYaw: number, dTilt: number) => {
      this.yaw += dYaw;
      this.tilt = Math.min(MAX_TILT, Math.max(MIN_TILT, this.tilt + dTilt));
    };
    const panByScreen = (dx: number, dy: number) => {
      // 低俯仰角在接近地平线处拖动时，改用沿镜头水平投影轴的屏幕比例平移，手感稳定不飞图。
      const scale = this.worldPerPixel;
      const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
      const rightX = cy, rightZ = -sy;
      const fwdX = -sy, fwdZ = -cy;
      const forwardScale = scale / Math.max(0.28, Math.sin(this.tilt));
      this.focus.x += -dx * rightX * scale + dy * fwdX * forwardScale;
      this.focus.z += -dx * rightZ * scale + dy * fwdZ * forwardScale;
    };
    const local = (e: PointerEvent | WheelEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    el.addEventListener("contextmenu", e => e.preventDefault());
    // 中键按下时浏览器会进入自动滚动，松开时还会派发 auxclick：两者都拦下，中键只用来平移
    el.addEventListener("mousedown", e => { if (e.button === 1) e.preventDefault(); });
    el.addEventListener("auxclick", e => e.preventDefault());
    el.addEventListener("pointerdown", e => {
      const touch = e.pointerType === "touch";
      if (pointers.size && (!touch || pointers.size === 2 || pointers.values().next().value?.pointerType !== "touch")) return;
      const p = { ...local(e), pointerType: e.pointerType };
      pointers.set(e.pointerId, p);
      el.setPointerCapture(e.pointerId);
      handlers.onLeave?.();
      if (pointers.size === 2) {
        drag = null;
        startPan();
      } else {
        const pan = touch ? handlers.panOnDrag?.("touch") ?? true
          : e.button === 1 || e.button === 2 || e.shiftKey || !!handlers.panOnDrag?.(e.pointerType);
        startDrag(p, pan);
      }
    });
    el.addEventListener("pointermove", e => {
      const p = local(e);
      const prev = pointers.get(e.pointerId);
      if (!prev) {
        if (!pointers.size && e.pointerType !== "touch") handlers.onHover?.(p.x, p.y);
        return;
      }
      pointers.set(e.pointerId, { ...p, pointerType: e.pointerType });
      if (pointers.size === 2) {
        const other = [...pointers.entries()].find(([id]) => id !== e.pointerId)![1];
        const step = computePinchStep(prev, other, p, other);
        orbit(step.dYaw, step.dTilt);
        this.zoomAt(step.zoomFactor, step.midX, step.midY);
        return;
      }
      if (!drag) return;
      const from = drag.moved ? prev : drag;
      const dx = p.x - from.x, dy = p.y - from.y;
      if (!drag.moved) {
        if (Math.hypot(dx, dy) <= (e.pointerType === "touch" ? 9 : 4)) return;
        drag.moved = true;
        if (drag.pan) startPan();
      }
      if (drag.pan) {
        const now = drag.anchor ? this.groundAt(p.x, p.y) : null;
        if (drag.anchor && now && drag.anchor.distanceTo(now) <= this.span * 1.5) {
          this.focus.add(drag.anchor.clone().sub(now));
        } else {
          panByScreen(dx, dy);
          drag.anchor = this.groundAt(p.x, p.y);
        }
      } else if (!drag.pan) {
        orbit(-dx * 0.006, dy * 0.004);
      }
      this.invalidate();
    });
    const endPointer = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return;
      const remaining = pointers.values().next().value;
      if (remaining) startDrag(remaining, handlers.panOnDrag?.("touch") ?? true, true);
      else {
        drag = null;
        panStarted = false;
      }
    };
    el.addEventListener("pointerup", e => {
      const click = pointers.has(e.pointerId) && drag && !drag.moved && e.button === 0;
      endPointer(e);
      if (!click) return;
      const p = local(e);
      handlers.onClick?.(p.x, p.y, e.pointerType);
    });
    el.addEventListener("pointercancel", endPointer);
    el.addEventListener("lostpointercapture", endPointer);
    el.addEventListener("pointerleave", () => handlers.onLeave?.());
    el.addEventListener("wheel", e => {
      e.preventDefault();
      if (e.deltaY === 0) return;
      const p = local(e);
      const factor = Math.exp(Math.min(160, Math.max(-160, e.deltaY)) * 0.0018);
      if (!handlers.onZoom?.(factor, p.x, p.y)) this.zoomAt(factor, p.x, p.y);
    }, { passive: false });
  }

  get info() {
    const r = this.renderer.info.render;
    return { calls: r.calls, triangles: r.triangles, lines: r.lines, points: r.points };
  }

  dispose() {
    if (this.pending) cancelAnimationFrame(this.pending);
    this.observer.disconnect();
    this.tiltShift?.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
