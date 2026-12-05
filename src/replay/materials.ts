// 回放共用的着色器。光照写在着色器里（一盏方向光加天光），不用阴影贴图和全屏泛光：
// 亮边、尾迹和目标区的光晕在各自的材质里画出来，开销固定，文字和细线也不会被泛光糊掉。

import { AdditiveBlending, BackSide, Color, DoubleSide, LessEqualDepth, ShaderMaterial, Vector3, type Texture } from "three";

import type { ProjectileKind } from "./models";
import type { ReplayTheme } from "./theme";

/** 所有受光材质共享的光照参数；换主题时只改这里的值。 */
export function lightUniforms(theme: ReplayTheme) {
  return {
    uLightDir: { value: new Vector3(...theme.light.dir).normalize() },
    uAmbient: { value: theme.light.ambient },
    uDiffuse: { value: theme.light.diffuse },
    uSky: { value: theme.light.sky },
  };
}
export type LightUniforms = ReturnType<typeof lightUniforms>;

export function applyLight(u: LightUniforms, theme: ReplayTheme) {
  u.uLightDir.value.set(...theme.light.dir).normalize();
  u.uAmbient.value = theme.light.ambient;
  u.uDiffuse.value = theme.light.diffuse;
  u.uSky.value = theme.light.sky;
}

const lighting = /* glsl */ `
uniform vec3 uLightDir;
uniform float uAmbient;
uniform float uDiffuse;
uniform float uSky;
vec3 lit(vec3 base, vec3 n) {
  float lambert = max(dot(n, uLightDir), 0.0);
  return base * (uAmbient + uDiffuse * lambert + uSky * (n.y * 0.5 + 0.5));
}`;

// ---------------------------------------------------------------- 单位：全息模型

const unitVertex = /* glsl */ `
uniform float uScale;
uniform float uViewDist;
attribute float tone;
attribute float fade;
attribute vec2 cover;
varying vec3 vNormal;
varying vec3 vWorld;
varying float vOrtho;
varying vec3 vColor;
varying float vTone;
varying float vHeight;
varying float vFade;
varying vec2 vCover;
void main() {
  mat4 model = modelMatrix * instanceMatrix;
  vOrtho = projectionMatrix[3][3];
  vec3 instOrigin = (model * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  // 透视模式下按实例到相机的实际距离做 78% 尺度归一化补偿：保留轻微纵深感，同时防止近景单位/空中飞机膨胀或远景消失。
  float perspComp = vOrtho > 0.5 ? 1.0 : mix(1.0, clamp(length(cameraPosition - instOrigin) / max(uViewDist, 1.0), 0.30, 2.6), 0.78);
  vec4 world = model * vec4(position * (uScale * perspComp), 1.0);
  vWorld = world.xyz;
  vNormal = normalize(mat3(model) * normal);
  vColor = instanceColor;
  vTone = tone;
  vHeight = position.y;
  vFade = fade;
  vCover = cover;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

const unitFragment = /* glsl */ `
${lighting}
uniform float uGrounded;
uniform float uFill;
uniform float uRim;
uniform float uScan;
uniform float uPixelRatio;
uniform float uTime;
uniform float uCover;
uniform float uCoverFlicker;
varying vec3 vNormal;
varying vec3 vWorld;
varying float vOrtho;
varying vec3 vColor;
varying float vTone;
varying float vHeight;
varying float vFade;
varying vec2 vCover;
void main() {
  vec3 n = normalize(vNormal);
  vec3 orthoCam = normalize(vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]));
  vec3 toCamera = vOrtho > 0.5 ? orthoCam : normalize(cameraPosition - vWorld);
  float rim = pow(1.0 - abs(dot(n, toCamera)), 2.0);
  // 识别部件（导弹、镜筒、货箱、旋翼）提亮，底盘压暗
  vec3 base = vTone >= 0.0 ? mix(vColor, vec3(1.0), vTone * 0.85) : vColor * (1.0 + vTone);
  vec3 color = lit(base, n) * 1.2 + base * 0.12 * smoothstep(0.7, 1.0, n.y);
  // 屏幕空间扫描线，三像素一档；在林地里缓慢上卷
  float roll = vCover.x * uTime * 4.0 * uPixelRatio;
  color *= 1.0 - uScan * step(0.5, fract((gl_FragCoord.y + roll) / (3.0 * uPixelRatio)));
  color += mix(base, vec3(1.0), 0.35) * rim * uRim;
  // 林地隐蔽：填充降到基线以下并缓慢、不规则地起伏（约 4 秒与 10 秒两个周期叠加），每个单位相位不同；亮边只跟一半
  float beat = 0.7 * sin(uTime * 1.55 + vCover.y * 37.0) + 0.3 * sin(uTime * 0.63 + vCover.y * 13.0);
  float hidden = vCover.x * ((1.0 - uCover) + uCoverFlicker * (0.5 + 0.5 * beat));
  // 淡化（残骸）主要落在填充上，亮边保留大半：像藏在树冠下的轮廓，而不是整体变暗
  float alpha = (uFill + 0.3 * max(vTone, 0.0)) * vFade * (1.0 - hidden) + 0.55 * rim * uRim * mix(vFade, 1.0, 0.5) * (1.0 - 0.5 * hidden);
  // 地面单位底部渐隐，像从地面投出来的影像（模型已按三维包络归一化，0.12 对应统一底部高度带）
  alpha *= mix(1.0, mix(0.45, 1.0, smoothstep(0.0, 0.12, vHeight)), uGrounded);
  gl_FragColor = vec4(color, clamp(alpha, 0.0, 1.0));
  #include <colorspace_fragment>
}`;

export function unitMaterials(light: LightUniforms, theme: ReplayTheme, grounded: boolean, pixelRatio: number | { value: number }, time: { value: number }) {
  const scale = { value: 1 };
  const viewDist = { value: 1800 };
  const cover = { value: theme.unit.cover }, flicker = { value: theme.unit.coverFlicker };
  const fill = { value: theme.unit.fill }, rim = { value: theme.unit.rim }, scan = { value: theme.unit.scan };
  // 先只写深度，再按深度相等着色：半透明模型只显示最前面的一层面，不会透出自身背面和内部的杂乱交线
  const depth = new ShaderMaterial({
    uniforms: { uScale: scale, uViewDist: viewDist },
    vertexShader: unitVertex,
    fragmentShader: "void main() { gl_FragColor = vec4(0.0); }",
    colorWrite: false,
    transparent: true,
  });
  const body = new ShaderMaterial({
    uniforms: { ...light, uScale: scale, uViewDist: viewDist, uGrounded: { value: grounded ? 1 : 0 }, uFill: fill, uRim: rim, uScan: scan, uPixelRatio: typeof pixelRatio === "number" ? { value: pixelRatio } : pixelRatio, uTime: time, uCover: cover, uCoverFlicker: flicker },
    vertexShader: unitVertex,
    fragmentShader: unitFragment,
    transparent: true,
    depthWrite: false,
    depthFunc: LessEqualDepth,
  });
  return {
    depth,
    body,
    /** 每帧按视距更新模型缩放与透视参考焦距。 */
    setScale(modelScale: number, focalDist = 1800) { scale.value = modelScale; viewDist.value = focalDist; },
    setTheme(t: ReplayTheme) {
      fill.value = t.unit.fill; rim.value = t.unit.rim; scan.value = t.unit.scan;
      cover.value = t.unit.cover; flicker.value = t.unit.coverFlicker;
    },
  };
}

// ---------------------------------------------------------------- 射弹

/** 射弹不受场景光照：白色弹体，tone 为 1 的弹头或尾焰取种类色并提亮。 */
export function projectileMaterial(light: LightUniforms, theme: ReplayTheme, kind: Exclude<ProjectileKind, "bullet">) {
  const scale = { value: 1 };
  const body = { value: new Color(theme.projectile.body) }, head = { value: new Color(theme.projectile[kind]) };
  const material = new ShaderMaterial({
    uniforms: { uLightDir: light.uLightDir, uScale: scale, uBody: body, uHead: head },
    vertexShader: /* glsl */ `
      uniform float uScale;
      attribute float tone;
      varying vec3 vNormal;
      varying float vTone;
      void main() {
        mat4 model = modelMatrix * instanceMatrix;
        vNormal = normalize(mat3(model) * normal);
        vTone = tone;
        gl_Position = projectionMatrix * viewMatrix * model * vec4(position * uScale, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uLightDir;
      uniform vec3 uBody;
      uniform vec3 uHead;
      varying vec3 vNormal;
      varying float vTone;
      void main() {
        float shade = 0.72 + 0.28 * max(dot(normalize(vNormal), uLightDir), 0.0);
        vec3 color = mix(uBody * shade, uHead * 1.6, clamp(vTone, 0.0, 1.0));
        gl_FragColor = vec4(color, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  return {
    material,
    setScale(s: number) { scale.value = s; },
    setTheme(t: ReplayTheme) { body.value.set(t.projectile.body); head.value.set(t.projectile[kind]); },
  };
}

// ---------------------------------------------------------------- 建筑

const buildingVertex = /* glsl */ `
attribute vec4 garrison;
attribute float destroyedAt;
uniform float uReplayTime;
varying vec3 vNormal;
varying vec4 vGarrison;
varying float vLocalY;
varying vec2 vWorldXZ;
varying vec2 vBldgOrigin;
void main() {
  #ifdef DESTROYED_BUILDING
    bool visible = uReplayTime >= destroyedAt;
  #else
    bool visible = uReplayTime < destroyedAt;
  #endif
  if (!visible) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  mat4 model = modelMatrix;
  #ifdef USE_INSTANCING
    model = model * instanceMatrix;
  #endif
  vec4 world = model * vec4(position, 1.0);
  vNormal = normalize(mat3(model) * normal);
  vGarrison = garrison;
  vLocalY = position.y;
  vWorldXZ = world.xz;
  vBldgOrigin = (model * vec4(0.0, 0.0, 0.0, 1.0)).xz;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

const buildingFragment = /* glsl */ `
${lighting}
uniform vec3 uSide;
uniform vec3 uRoof;
uniform float uTint;
uniform vec4 uBounds;
uniform vec3 uBackground;
uniform float uShadowStrength;
varying vec3 vNormal;
varying vec4 vGarrison;
varying float vLocalY;
varying vec2 vWorldXZ;
varying vec2 vBldgOrigin;

float bldgHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 bSize = uBounds.zw - uBounds.xy;
  if (bSize.x > 1.0 && bSize.y > 1.0) {
    if (vWorldXZ.x < uBounds.x || vWorldXZ.x > uBounds.z || vWorldXZ.y < uBounds.y || vWorldXZ.y > uBounds.w) discard;
  }
  vec3 n = normalize(vNormal);
  float isRoof = smoothstep(0.55, 0.9, n.y);
  // 按建筑实例中心哈希出细微且连贯的混凝土/灰泥/暖灰材质色差，消除相邻街区千篇一律的纯灰块感
  vec2 bKey = floor(vBldgOrigin * 0.5 + 0.5);
  float h1 = bldgHash(bKey);
  float h2 = bldgHash(bKey + vec2(37.2, 91.7));
  vec3 wallTone = mix(vec3(0.90, 0.93, 0.98), vec3(1.09, 1.04, 0.95), h1) * mix(0.93, 1.07, h2);
  vec3 roofTone = mix(vec3(0.86, 0.89, 0.93), vec3(1.06, 1.02, 0.97), h2);
  vec3 base = mix(uSide * mix(vec3(1.0), wallTone, 0.85 * uShadowStrength), uRoof * mix(vec3(1.0), roofTone, 0.85 * uShadowStrength), isRoof);
  // 双色方向光+冷天光环境漫射，让建筑迎光面与背光面拉开清晰立体层次
  float sunDot = max(dot(n, uLightDir), 0.0);
  vec3 hemi = mix(vec3(0.62, 0.75, 0.94), vec3(1.18, 1.11, 1.00), sunDot);
  vec3 color = lit(base, n) * mix(vec3(1.0), hemi, 0.78 * uShadowStrength);

  // 建筑立面：fwidth 抗锯齿多层窗格开间与混凝土楼板挑檐（近景利落、远景自动融合零摩尔纹）
  float storyY = vLocalY / 3.35;
  float wallU = abs(n.x) > abs(n.z) ? vWorldXZ.y : vWorldXZ.x;
  float bayX = wallU / 3.45;
  float fwY = max(fwidth(storyY), 0.02);
  float fwX = max(fwidth(bayX), 0.02);
  float wallMask = (1.0 - isRoof) * smoothstep(1.3, 2.5, vLocalY) * uShadowStrength;
  float storyFade = 1.0 - smoothstep(0.16, 0.50, fwY);
  float bayFade = 1.0 - smoothstep(0.16, 0.50, fwX);
  float fy = fract(storyY);
  float fx = fract(bayX);
  // 混凝土楼板分隔檐线（微亮）
  float slabLedge = (1.0 - smoothstep(0.06, 0.14 + fwY, fy)) * storyFade * wallMask;
  // 凹陷玻璃窗格（水平/垂直清晰开间，并按每户哈希轻微明暗变化）
  float wy = smoothstep(0.30 - fwY, 0.36 + fwY, fy) * (1.0 - smoothstep(0.76 - fwY, 0.82 + fwY, fy));
  float wx = smoothstep(0.20 - fwX, 0.26 + fwX, fx) * (1.0 - smoothstep(0.74 - fwX, 0.80 + fwX, fx));
  float winMask = wx * wy * storyFade * bayFade * wallMask;
  float paneVar = bldgHash(vec2(floor(bayX), floor(storyY)) + bKey * 0.13);
  color *= 1.0 - 0.26 * winMask * mix(0.78, 1.18, paneVar);
  color += vec3(0.03, 0.05, 0.07) * winMask * (0.35 + 0.65 * sunDot);
  color *= 1.0 + 0.06 * slabLedge * (0.4 + 0.6 * sunDot);
  // 墙面垂直预制板接缝（极轻）
  float seam = (1.0 - smoothstep(0.02, 0.06 + fwX, min(fx, 1.0 - fx))) * bayFade * (1.0 - isRoof) * uShadowStrength;
  color *= 1.0 - 0.05 * seam;

  // 屋顶写实细节：微暗沥青/碎石中心 + 混凝土女儿墙亮边 + 屋顶空调箱/管道微块（fwidth 抗锯齿）
  if (isRoof > 0.01) {
    vec2 roofCell = vWorldXZ / 4.8;
    float fwR = max(max(fwidth(roofCell.x), fwidth(roofCell.y)), 0.02);
    float roofFade = (1.0 - smoothstep(0.14, 0.48, fwR)) * isRoof * uShadowStrength;
    vec2 rf = fract(roofCell);
    float tarSeam = (1.0 - smoothstep(0.03, 0.09 + fwR, min(min(rf.x, 1.0 - rf.x), min(rf.y, 1.0 - rf.y))));
    float cellH = bldgHash(floor(roofCell) + bKey * 0.31);
    float hvacBox = step(0.84, cellH)
      * smoothstep(0.18, 0.26 + fwR, rf.x) * (1.0 - smoothstep(0.70, 0.78 + fwR, rf.x))
      * smoothstep(0.22, 0.30 + fwR, rf.y) * (1.0 - smoothstep(0.68, 0.76 + fwR, rf.y));
    // 屋顶整体比女儿墙略深，保留焦油碎石质感；HVAC 设备箱微亮，棱线微高光
    color *= 1.0 - (0.09 * isRoof + 0.06 * tarSeam * roofFade) * uShadowStrength;
    color *= 1.0 + 0.11 * hvacBox * roofFade;
    float roofEdge = smoothstep(0.04, 0.28, length(fwidth(vNormal))) * isRoof * uShadowStrength;
    color += uRoof * (0.14 * roofEdge + 0.10 * isRoof * smoothstep(3.0, 14.0, vLocalY) * uShadowStrength);
  }
  // 有步兵驻守：墙面向玩家色染一层，屋顶更亮，远看也能认出是哪一方占着；亮度与全息单位的填充相当
  vec3 held = lit(vGarrison.rgb, n) * mix(0.95, 1.25, isRoof);
  color = mix(color, held, vGarrison.a * uTint);
  // 底部接触阴影（Contact AO）增强建筑接地感
  color *= mix(0.74, 1.0, smoothstep(0.0, 5.0, vLocalY));
  color *= mix(1.0 - 0.26 * uShadowStrength, 1.0, smoothstep(0.0, 9.0, vLocalY));
  if (bSize.x > 1.0 && bSize.y > 1.0) {
    vec2 q = min(vWorldXZ - uBounds.xy, uBounds.zw - vWorldXZ) / max(bSize.x, bSize.y);
    float edge = smoothstep(0.0, 0.015, min(q.x, q.y));
    color = mix(uBackground, color, edge);
  }
  #ifdef DESTROYED_BUILDING
    gl_FragColor = vec4(color * 0.40, 0.60);
  #else
    gl_FragColor = vec4(color, 1.0);
  #endif
  #include <colorspace_fragment>
}`;

export function buildingMaterial(
  light: LightUniforms,
  theme: ReplayTheme,
  bounds?: { xmin: number; zmin: number; xmax: number; zmax: number },
) {
  const m = new ShaderMaterial({
    uniforms: {
      ...light,
      uReplayTime: { value: 0 },
      uSide: { value: new Color(theme.buildings.side) },
      uRoof: { value: new Color(theme.buildings.roof) },
      uTint: { value: theme.garrison.tint },
      uBounds: { value: bounds ? [bounds.xmin, bounds.zmin, bounds.xmax, bounds.zmax] : [0, 0, 0, 0] },
      uBackground: { value: new Color(theme.background) },
      uShadowStrength: { value: 1 },
    },
    vertexShader: buildingVertex,
    fragmentShader: buildingFragment,
  });
  const destroyed = new ShaderMaterial({
    uniforms: m.uniforms, vertexShader: buildingVertex, fragmentShader: buildingFragment,
    defines: { DESTROYED_BUILDING: 1 }, transparent: true,
  });
  return {
    material: m, destroyed,
    setShadowStrength(strength: number) {
      m.uniforms.uShadowStrength.value = strength;
    },
    setTheme(t: ReplayTheme) {
      m.uniforms.uSide.value.set(t.buildings.side);
      m.uniforms.uRoof.value.set(t.buildings.roof);
      m.uniforms.uTint.value = t.garrison.tint;
      m.uniforms.uBackground.value.set(t.background);
    },
  };
}

/** 驻守建筑的玩家色描边：背面沿轮廓方向按屏幕像素外推（建筑实例有非等比缩放，外推在世界空间里做）。 */
export function buildingOutlineMaterial() {
  return new ShaderMaterial({
    uniforms: { uOutline: { value: 1 } },
    vertexShader: /* glsl */ `
      uniform float uOutline;
      attribute vec3 edge;
      varying vec3 vColor;
      void main() {
        mat4 model = modelMatrix * instanceMatrix;
        vec4 world = model * vec4(position, 1.0);
        vec3 dir = transpose(inverse(mat3(model))) * edge;
        world.xyz += normalize(dir) * length(edge) * uOutline;
        vColor = instanceColor;
        gl_Position = projectionMatrix * viewMatrix * world;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vColor;
      void main() {
        gl_FragColor = vec4(vColor * 1.25, 1.0);
        #include <colorspace_fragment>
      }`,
    side: BackSide, transparent: true,
  });
}

// ---------------------------------------------------------------- 地形

const terrainVertex = /* glsl */ `
varying vec3 vWorld;
varying vec2 vUv;
varying float vOrtho;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  vUv = uv;
  vOrtho = projectionMatrix[3][3];
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

const terrainFragment = /* glsl */ `
uniform vec3 uLightDir;
uniform sampler2D uMap;
uniform vec3 uLow;
uniform vec3 uHigh;
uniform vec3 uBackground;
uniform float uGamma;
uniform float uRelief;
uniform float uColorMix;
uniform float uWaterSpec;
uniform vec3 uGrid;
uniform float uGridSpacing;
uniform vec3 uContour;
uniform float uContourInterval;
uniform float uContourScale;
uniform vec4 uBounds;
uniform vec2 uElevationSpan;
uniform sampler2D uCover;
uniform float uHasCover;
uniform vec4 uCoverXform;
uniform vec3 uForest;
uniform vec3 uRoad;
uniform vec3 uWater;
uniform vec3 uBuilt;
uniform float uCanopy;
uniform float uCanopyAlpha;
uniform float uCanopyWallAlpha;
uniform sampler2D uDetail;
uniform float uHasDetail;
uniform float uShadowStrength;
uniform float uShowGrid;
uniform float uShowContours;
varying vec3 vWorld;
varying vec2 vUv;
varying float vOrtho;

float line(float coord, float width) {
  float d = abs(fract(coord - 0.5) - 0.5) / max(fwidth(coord), 1e-4);
  return 1.0 - smoothstep(width * 0.5, width * 0.5 + 1.0, d);
}

vec2 coverUv(vec2 xz) { return vec2(xz.x * uCoverXform.x + uCoverXform.y, xz.y * uCoverXform.z + uCoverXform.w); }
float forestAt(vec2 xz) { return smoothstep(0.2, 0.6, texture2D(uCover, coverUv(xz)).r); }

void main() {
  vec3 tex = texture2D(uMap, vUv).rgb;
  float lum = dot(tex, vec3(0.28, 0.56, 0.16));
  // 有地表分类时压缩底图明暗，给分类色留出对比度
  float tone = mix(lum, 0.32 + 0.35 * lum, uHasCover);
  vec3 color = mix(uLow, uHigh, pow(clamp(tone, 0.0, 1.0), uGamma));
  if (uColorMix > 0.0) {
    vec3 natural = mix(vec3(lum), tex, 0.72) * 0.62;
    color = mix(color, natural, uColorMix);
  }
  #ifdef ROAD_SURFACE
  if (uHasCover < 0.5) color = mix(color, uRoad, 0.75);
  #endif
  float waterMask = 0.0;
  vec2 microGrad = vec2(0.0);
  if (uHasCover > 0.5) {
    vec2 covUv = coverUv(vWorld.xz);
    vec4 cover = texture2D(uCover, covUv);
    waterMask = cover.b;
    // 3m 分辨率地表分类图微地形雕刻：河岸/海岸陡坎、道路路基与建成区台地微法线（零额外顶点开销，无分支派生伪影）
    float covFade = 1.0 - smoothstep(0.0025, 0.012, max(fwidth(covUv.x), fwidth(covUv.y)));
    vec4 covX = texture2D(uCover, coverUv(vWorld.xz + vec2(6.0, 0.0)));
    vec4 covZ = texture2D(uCover, coverUv(vWorld.xz + vec2(0.0, 6.0)));
    // 河岸/港湾岸坎微坡（水面下沉感）+ 道路路肩微隆 + 城市台地微阶
    vec2 bankG = vec2(covX.b - cover.b, covZ.b - cover.b) * 0.72;
    vec2 roadG = -vec2(covX.g - cover.g, covZ.g - cover.g) * 0.24;
    vec2 padG = -vec2(covX.a - cover.a, covZ.a - cover.a) * 0.16;
    microGrad += (bankG + roadG + padG) * covFade;
    vec3 orthoCam = normalize(vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]));
    vec3 toCamera = vOrtho > 0.5 ? orthoCam : normalize(cameraPosition - vWorld);
    color = mix(color, uWater, cover.b * 0.92);
    // 浅岸过渡微亮边：凸显水陆交界线与港湾轮廓
    float shore = smoothstep(0.06, 0.35, cover.b) * (1.0 - smoothstep(0.45, 0.88, cover.b));
    color += vec3(0.09, 0.22, 0.28) * shore * 0.55;
    if (uWaterSpec > 0.0 && cover.b > 0.1) {
      vec3 waterNormal = vec3(0.0, 1.0, 0.0);
      float specular = pow(max(dot(reflect(-uLightDir, waterNormal), toCamera), 0.0), 48.0);
      float fresnel = pow(1.0 - clamp(dot(waterNormal, toCamera), 0.0, 1.0), 5.0);
      float sheen = (0.18 * specular + 0.08 * fresnel) * uWaterSpec * smoothstep(0.1, 1.0, cover.b);
      color += vec3(0.45, 0.68, 0.88) * sheen;
    }
    color = mix(color, uBuilt, cover.a * 0.6);
    #ifdef ROAD_SURFACE
    color = mix(color, uRoad, 0.75);
    #else
    color = mix(color, uRoad, cover.g * 0.75);
    #endif
    // 林冠是一层高 uCanopy 米的薄板：沿视线从冠顶高度往下找第一处林地。
    // 超低俯仰角时平滑收敛水平偏移，防止五层采样拉成锯齿切片。
    float grazing = smoothstep(0.06, 0.45, toCamera.y);
    vec2 lean = toCamera.xz / max(toCamera.y, 0.34) * uCanopy * mix(0.35, 1.0, grazing);
    vec2 top = vWorld.xz + lean;
    float seen = forestAt(top);
    // 顶面：半透明的林冠色，底图的明暗起伏透得出来；边缘一圈略亮，读得出林子的轮廓
    float raw = texture2D(uCover, coverUv(top)).r;
    float rim = seen * (1.0 - smoothstep(0.5, 0.8, raw));
    vec3 ink = uForest * (1.25 + 0.9 * rim) * seen * uCanopyAlpha;
    float veil = seen * uCanopyAlpha;
    // 侧壁：冠顶以下五档，越低越暗，比顶面实一些
    for (int k = 1; k <= 5; k++) {
      float h = 1.0 - float(k) / 5.0;
      float a = forestAt(vWorld.xz + lean * h) * (1.0 - seen);
      ink += uForest * mix(0.55, 0.95, h) * a * uCanopyWallAlpha;
      veil += a * uCanopyWallAlpha;
      seen += a;
    }
    color = color * (1.0 - veil) + ink;
  }
  // 7.5m 底图微浮雕法线（从卫星/地形底图提取田埂、壕沟、台地与山脊细纹，无条件采样避开 mipmap 接缝，水面屏蔽）
  float landWeight = 1.0 - smoothstep(0.15, 0.65, waterMask);
  float mapStep = 1.0 / 1024.0;
  float mapFade = (1.0 - smoothstep(0.002, 0.009, max(fwidth(vUv.x), fwidth(vUv.y)))) * landWeight;
  float lumX = dot(texture2D(uMap, vUv + vec2(mapStep, 0.0)).rgb, vec3(0.28, 0.56, 0.16));
  float lumZ = dot(texture2D(uMap, vUv + vec2(0.0, mapStep)).rgb, vec3(0.28, 0.56, 0.16));
  microGrad += clamp(vec2(lum - lumX, lum - lumZ) * 2.2, vec2(-0.35), vec2(0.35)) * mapFade;
  // 地形平滑法线、建筑/山谷环境遮蔽（AO）与烘焙方向软阴影：单次纹理采样，零运行期开销消除三角面块感
  vec2 size = uBounds.zw - uBounds.xy;
  vec2 detailUv = (vWorld.xz - uBounds.xy) / max(size, vec2(1.0));
  vec3 geoN = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  if (geoN.y < 0.0) geoN = -geoN;
  vec3 smoothN = geoN;
  float bakedAo = 1.0;
  float bakedShadow = 1.0;
  if (uHasDetail > 0.5) {
    vec4 det = texture2D(uDetail, clamp(detailUv, vec2(0.0015), vec2(0.9985)));
    vec2 hSlope = det.rg * 2.0 - 1.0;
    float ny = sqrt(max(0.06, 1.0 - dot(hSlope, hSlope)));
    smoothN = normalize(vec3(hSlope.x, ny, hSlope.y));
    bakedAo = det.b;
    bakedShadow = det.a;
  }
  // 坡面程序化地质冲沟/岩层微法线（适配真实 1× 物理坡度，fwidth 抗锯齿零闪烁，水面与平地保持丝滑）
  float slopeSteep = smoothstep(0.025, 0.16, length(smoothN.xz)) * landWeight;
  float grainCoord = (vWorld.x * 0.042 + vWorld.z * 0.031);
  float grainFade = (1.0 - smoothstep(0.14, 0.45, fwidth(grainCoord))) * slopeSteep * uShadowStrength;
  if (grainFade > 0.01) {
    vec2 p1 = vWorld.xz * 0.038;
    vec2 p2 = vWorld.xz * 0.095 + vec2(4.7, 2.3);
    vec2 g1 = vec2(cos(p1.x + sin(p1.y * 1.15)), cos(p1.y - sin(p1.x * 0.92))) * 0.14;
    vec2 g2 = vec2(cos(p2.x * 1.1 - p2.y * 0.7), sin(p2.y * 1.2 + p2.x * 0.6)) * 0.09;
    microGrad += (g1 + g2) * grainFade;
  }
  // 真实 1× 地形靠光影法线雕出清晰丘陵与河谷，绝不拉高山体几何变形
  vec3 slopeN = normalize(vec3(smoothN.x * 4.40 + microGrad.x * (0.68 + 0.32 * uShadowStrength), smoothN.y, smoothN.z * 4.40 + microGrad.y * (0.68 + 0.32 * uShadowStrength)));
  vec3 reliefSun = normalize(vec3(-0.62, 0.38, 0.66));
  vec3 reliefRim = normalize(vec3(0.58, 0.34, -0.74));
  float shade = max(dot(slopeN, reliefSun), 0.0);
  float rimFill = max(dot(slopeN, reliefRim), 0.0);
  // 瑞士制图双色雕塑山体着色：暖日光迎坡 + 冷青天光背坡反光，保留背阴坡面纹理而不死黑
  vec3 sunTint = mix(vec3(0.78, 0.89, 1.05), vec3(1.14, 1.08, 0.95), shade);
  float reliefAmp = max(uRelief, 0.56);
  color *= (1.0 - reliefAmp * 0.56 + reliefAmp * 1.02 * shade + reliefAmp * 0.14 * rimFill) * mix(vec3(1.0), sunTint, 0.54 * uShadowStrength);
  // 山脊微高光 + 谷地/街区接触 AO + 13 点方向软阴影
  float ridgeHighlight = smoothstep(0.84, 0.99, bakedAo) * slopeSteep * 0.10 * uShadowStrength;
  float aoFactor = mix(1.0, mix(0.46, 1.10, bakedAo), uShadowStrength);
  float shFactor = mix(1.0, mix(0.52, 1.0, bakedShadow), uShadowStrength);
  color = color * (aoFactor * shFactor) + vec3(0.08, 0.09, 0.10) * ridgeHighlight;
  // 聚焦可玩核心高程带（p5..p95）的冷谷暖岭梯度，在真实 1× 高度下仍清晰拉开河谷与高地层次
  float elevRange = max(uElevationSpan.y - uElevationSpan.x, 8.0);
  float elevNorm = clamp((vWorld.y - uElevationSpan.x) / elevRange, 0.0, 1.0);
  vec3 elevTint = mix(vec3(0.80, 0.84, 0.90), vec3(1.20, 1.19, 1.14), smoothstep(0.0, 1.0, elevNorm));
  color *= mix(vec3(mix(0.84, 1.18, elevNorm)), elevTint, 0.65 * uShadowStrength);
  // 两级坐标网格（受选项菜单开关控制）
  if (uShowGrid > 0.5) {
    vec2 minor = vWorld.xz / uGridSpacing, major = minor / 4.0;
    float minorLine = max(line(minor.x, 1.0), line(minor.y, 1.0));
    float majorLine = max(line(major.x, 1.0), line(major.y, 1.0));
    float minorFade = 1.0 - smoothstep(0.02, 0.045, fwidth(minor.x));
    float majorFade = 1.0 - smoothstep(0.03, 0.09, fwidth(major.x));
    color = mix(color, uGrid, max(minorLine * 0.36 * minorFade, majorLine * 0.42 * mix(0.55, 1.0, majorFade)));
  }
  // 主/辅两级等高线（按地形起伏倍率等比缩放，始终对应真实 ~12-15m 高差，绝不出现密集水平斑马纹）
  if (uShowContours > 0.5) {
    float altMajor = vWorld.y / max(uContourInterval * uContourScale, 1.0);
    float altMinor = altMajor * 2.0;
    float majorContour = line(altMajor, 1.05) * smoothstep(0.014, 0.16, fwidth(altMajor)) * (1.0 - smoothstep(0.50, 1.05, fwidth(altMajor)));
    float minorContour = line(altMinor, 0.80) * smoothstep(0.018, 0.14, fwidth(altMinor)) * (1.0 - smoothstep(0.30, 0.68, fwidth(altMinor))) * 0.36;
    color = mix(color, uContour, clamp(max(majorContour * 0.56, minorContour), 0.0, 0.68));
  }
  // 透视模式下远景轻度冷色空气透视，拉开纵深层次
  if (vOrtho < 0.5) {
    float camDist = length(cameraPosition - vWorld);
    float haze = smoothstep(5500.0, 22000.0, camDist) * 0.24 * uShadowStrength;
    color = mix(color, uBackground * 1.18 + vec3(0.015, 0.032, 0.052), haze);
  }
  // 地图四边利落收边 + 精致双层战术台框线，与底座裙墙齐平
  vec2 q = min(vWorld.xz - uBounds.xy, uBounds.zw - vWorld.xz) / max(size.x, size.y);
  float minQ = min(q.x, q.y);
  float borderLine = (1.0 - smoothstep(0.0, 0.0020, abs(minQ - 0.0055))) * 0.52;
  color = mix(color, uGrid * 1.65 + vec3(0.04, 0.09, 0.14), borderLine);
  float edge = smoothstep(0.0, 0.010, minQ);
  color = mix(uBackground, color, edge);
  gl_FragColor = vec4(color, 1.0);
  #include <colorspace_fragment>
}`;

export function terrainMaterial(
  light: LightUniforms,
  theme: ReplayTheme,
  map: Texture,
  bounds: { xmin: number; zmin: number; xmax: number; zmax: number },
  elevationSpan: [number, number] = [0, 1],
) {
  const m = new ShaderMaterial({
    uniforms: {
      uLightDir: light.uLightDir,
      uMap: { value: map },
      uLow: { value: new Color() },
      uHigh: { value: new Color() },
      uBackground: { value: new Color() },
      uGamma: { value: 1 },
      uRelief: { value: 0 },
      uColorMix: { value: 0 },
      uWaterSpec: { value: 0 },
      uGrid: { value: new Color() },
      uGridSpacing: { value: 250 },
      uContour: { value: new Color() },
      uContourInterval: { value: 15 },
      uContourScale: { value: 1 },
      uBounds: { value: [bounds.xmin, bounds.zmin, bounds.xmax, bounds.zmax] },
      uElevationSpan: { value: elevationSpan },
      uCover: { value: null as Texture | null },
      uHasCover: { value: 0 },
      uCoverXform: { value: [0, 0, 0, 0] },
      uForest: { value: new Color() },
      uRoad: { value: new Color() },
      uWater: { value: new Color() },
      uBuilt: { value: new Color() },
      uCanopy: { value: 0 },
      uCanopyAlpha: { value: 0.5 },
      uCanopyWallAlpha: { value: 0.7 },
      uDetail: { value: null as Texture | null },
      uHasDetail: { value: 0 },
      uShadowStrength: { value: 1 },
      uShowGrid: { value: 1 },
      uShowContours: { value: 1 },
    },
    vertexShader: terrainVertex,
    fragmentShader: terrainFragment,
  });
  const setTheme = (t: ReplayTheme) => {
    const u = m.uniforms;
    u.uLow.value.set(t.terrain.low);
    u.uHigh.value.set(t.terrain.high);
    u.uBackground.value.set(t.background);
    u.uGamma.value = t.terrain.gamma;
    u.uRelief.value = t.terrain.relief;
    u.uColorMix.value = t.terrain.colorMix ?? 0;
    u.uWaterSpec.value = t.terrain.waterSpec ?? 0;
    u.uGrid.value.set(t.terrain.grid);
    u.uGridSpacing.value = t.terrain.gridSpacing;
    u.uContour.value.set(t.terrain.contour);
    u.uContourInterval.value = t.terrain.contourInterval;
    u.uForest.value.set(t.terrain.forest);
    u.uRoad.value.set(t.terrain.road);
    u.uWater.value.set(t.terrain.water);
    u.uBuilt.value.set(t.terrain.built);
    u.uCanopy.value = t.terrain.canopy;
    u.uCanopyAlpha.value = t.terrain.canopyAlpha;
    u.uCanopyWallAlpha.value = t.terrain.canopyWallAlpha;
  };
  setTheme(theme);
  return {
    material: m,
    setTheme,
    roadMaterial() {
      return new ShaderMaterial({
        uniforms: m.uniforms, vertexShader: terrainVertex, fragmentShader: terrainFragment,
        defines: { ROAD_SURFACE: 1 }, side: DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
      });
    },
    /** 地表分类：texture 的 RGBA 依次为林地、道路、水面、建成区；xform 把世界 x、z 换算成纹理坐标。 */
    setCover(texture: Texture | null, xform: [number, number, number, number] = [0, 0, 0, 0]) {
      m.uniforms.uCover.value = texture;
      m.uniforms.uHasCover.value = texture ? 1 : 0;
      m.uniforms.uCoverXform.value = xform;
    },
    setDetail(texture: Texture | null) {
      m.uniforms.uDetail.value = texture;
      m.uniforms.uHasDetail.value = texture ? 1 : 0;
    },
    setElevationSpan(minVis: number, maxVis: number) {
      m.uniforms.uElevationSpan.value = [minVis, maxVis];
    },
    setShadowStrength(strength: number) {
      m.uniforms.uShadowStrength.value = strength;
    },
    setShowGrid(show: boolean) {
      m.uniforms.uShowGrid.value = show ? 1 : 0;
    },
    setShowContours(show: boolean) {
      m.uniforms.uShowContours.value = show ? 1 : 0;
    },
    setContourScale(scale: number) {
      m.uniforms.uContourScale.value = Math.max(1, scale);
    },
  };
}

/** 脚下光斑：玩家色的柔和圆斑，叠加混合；透视模式下与单位本体共享同一距离补偿，防止光斑错位过大。 */
export function padMaterial(theme: ReplayTheme) {
  return new ShaderMaterial({
    uniforms: { uAlpha: { value: theme.unit.pad }, uViewDist: { value: 1800 } },
    vertexShader: /* glsl */ `
      uniform float uViewDist;
      attribute float strength;
      varying vec2 vUv;
      varying float vStrength;
      varying vec3 vColor;
      void main() {
        vUv = uv * 2.0 - 1.0;
        vStrength = strength;
        vColor = instanceColor;
        mat4 model = modelMatrix * instanceMatrix;
        float isOrtho = projectionMatrix[3][3];
        vec3 instOrigin = (model * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        float perspComp = isOrtho > 0.5 ? 1.0 : mix(1.0, clamp(length(cameraPosition - instOrigin) / max(uViewDist, 1.0), 0.30, 2.6), 0.78);
        gl_Position = projectionMatrix * viewMatrix * model * vec4(position * perspComp, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uAlpha;
      varying vec2 vUv;
      varying float vStrength;
      varying vec3 vColor;
      void main() {
        float r = length(vUv);
        float a = (1.0 - smoothstep(0.0, 1.0, r)) * (1.0 - smoothstep(0.0, 1.0, r)) * uAlpha * vStrength;
        gl_FragColor = vec4(vColor, a);
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}
