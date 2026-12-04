// 每个单位模型由二到六组低多边形部件拼成（docs/reference/replay-visuals.md#单位模型）。
// 射弹按种类各一个模型：白色弹体，弹头或尾焰提亮。
// 模型坐标：X 向右、Y 向上、+Z 为车头/机头/弹头。地面单位底面在 y = 0；空中单位与射弹以中心为原点。
// 几何在模块内缓存，地图、侧栏与图鉴共用同一份网格。

import {
  BoxGeometry,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  ExtrudeGeometry,
  Float32BufferAttribute,
  Shape,
  Vector2,
  Vector3,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

import type { UnitClass } from "./unit-class";
import type { UnitVariant } from "./unit-kinds";

/** 射弹种类：导弹有实体轨迹；其余由开火记录的射手、目标与弹药推算飞行。枪弹只画曳光，没有模型。 */
export type ProjectileKind = "missile" | "bomb" | "indirect" | "rocket" | "shell" | "bullet";
export const projectileKinds: ProjectileKind[] = ["missile", "bomb", "indirect", "rocket", "shell", "bullet"];
export type ModelKind = UnitClass | UnitVariant | Exclude<ProjectileKind, "bullet">;

export interface ModelSpec {
  kind: ModelKind;
  label: string;
  /** 远看时靠什么认出来。 */
  cue: string;
  /** 组成模型的几何体，按绘制顺序。 */
  parts: string[];
  airborne: boolean;
  /** 默认视距下，模型最长边在屏幕上的像素长度。 */
  screenPx: number;
  /** 拉近后模型最长边不小于的世界尺寸（游戏坐标单位，接近实物大小）。 */
  minWorld: number;
}

export const modelSpecs: Record<ModelKind, ModelSpec> = {
  recon: { kind: "recon", label: "侦察", cue: "低矮轻车上立一根桅杆，顶端是一对亮色镜筒", parts: ["楔形车体", "桅杆", "双目镜筒"], airborne: false, screenPx: 19, minWorld: 6.5 },
  infantry: { kind: "infantry", label: "步兵", cue: "三名步枪手组成三角队形", parts: ["领队", "左翼步枪手", "右翼步枪手"], airborne: false, screenPx: 17, minWorld: 5.5 },
  assaultInfantry: { kind: "assaultInfantry", label: "突击步兵", cue: "四人组成前窄后宽的楔形，领队持亮色重武器", parts: ["领队", "前排僚员", "左翼步枪手", "右翼步枪手", "重武器"], airborne: false, screenPx: 18, minWorld: 6 },
  sniperTeam: { kind: "sniperTeam", label: "狙击小组", cue: "射手与观察手伏低，亮色狙击枪管向前伸出", parts: ["射手", "观察手", "狙击枪管"], airborne: false, screenPx: 16, minWorld: 5 },
  manpadsTeam: { kind: "manpadsTeam", label: "便携防空", cue: "双人小组，射手肩上的亮色发射筒陡斜向上", parts: ["射手", "僚员", "肩扛发射筒"], airborne: false, screenPx: 16, minWorld: 5 },
  atgmTeam: { kind: "atgmTeam", label: "反坦克小组", cue: "两人前方架着三脚架与水平的亮色长筒", parts: ["射手", "僚员", "三脚架", "反坦克发射筒"], airborne: false, screenPx: 17, minWorld: 5.5 },
  specOps: { kind: "specOps", label: "特种部队", cue: "四人紧凑地排成菱形，领队戴亮色夜视镜，两翼持枪", parts: ["领队", "左翼队员", "右翼队员", "后卫", "夜视镜", "两翼步枪"], airborne: false, screenPx: 18, minWorld: 5.5 },
  tank: { kind: "tank", label: "坦克", cue: "低宽车体与履带侧裙，长炮管水平伸出车首", parts: ["车体", "履带侧裙", "带尾舱的炮塔", "炮管与制退器"], airborne: false, screenPx: 24, minWorld: 10 },
  ifv: { kind: "ifv", label: "步战", cue: "倾斜首上装甲，小炮塔一侧是光学瞄具，另一侧是亮色导弹箱", parts: ["车体与首上装甲", "小炮塔", "短炮", "光学瞄具", "导弹箱"], airborne: false, screenPx: 21, minWorld: 8.5 },
  transport: { kind: "transport", label: "运输", cue: "前置驾驶室加一节篷布货厢，没有武器", parts: ["底盘", "驾驶室", "篷布货厢"], airborne: false, screenPx: 21, minWorld: 8 },
  supply: { kind: "supply", label: "补给", cue: "前置驾驶室，后面堆着三只亮色货箱", parts: ["底盘", "驾驶室", "下层货箱 ×2", "上层货箱"], airborne: false, screenPx: 21, minWorld: 8 },
  airDefense: { kind: "airDefense", label: "远程防空", cue: "两枚亮色导弹陡峭地斜指天空，车尾立雷达板", parts: ["车体", "转台", "双联导弹", "雷达板"], airborne: false, screenPx: 23, minWorld: 9.5 },
  artillery: { kind: "artillery", label: "火炮", cue: "后置大方炮塔，长炮管低角度扬起越过车首", parts: ["车体", "后置炮塔", "扬起的炮管"], airborne: false, screenPx: 25, minWorld: 11 },
  tacticalMissile: { kind: "tacticalMissile", label: "战术导弹车", cue: "四轴长底盘，车尾架起一枚带锥形弹头的大型亮色导弹", parts: ["长底盘", "四轴轮组", "驾驶室", "起竖架", "弹道导弹"], airborne: false, screenPx: 26, minWorld: 12.5 },
  helicopter: { kind: "helicopter", label: "直升机", cue: "亮色交叉桨叶压在尖头机身上，后拖细尾梁", parts: ["机身", "尾梁与尾翼", "交叉旋翼"], airborne: true, screenPx: 27, minWorld: 16 },
  jet: { kind: "jet", label: "固定翼", cue: "后掠三角翼与尖机身组成箭头，带一片垂尾", parts: ["机身", "三角翼", "垂尾"], airborne: true, screenPx: 29, minWorld: 18 },
  atgmCarrier: { kind: "atgmCarrier", label: "反坦克车", cue: "低矮轻车顶上一根短支柱，架着一对朝前的亮色长发射筒", parts: ["轻车体", "支柱", "双联发射筒"], airborne: false, screenPx: 19, minWorld: 6.5 },
  mlrs: { kind: "mlrs", label: "火箭炮", cue: "驾驶室后方斜举一只窄长的发射箱，前端压过驾驶室，箱口一面发亮", parts: ["底盘", "驾驶室", "发射箱", "亮色箱口"], airborne: false, screenPx: 23, minWorld: 10 },
  mortar: { kind: "mortar", label: "迫击炮", cue: "方箱车体中部竖起一根粗短的亮色炮管，仰角约 60°", parts: ["车体", "炮座", "粗短炮管"], airborne: false, screenPx: 20, minWorld: 7 },
  shorad: { kind: "shorad", label: "近程防空", cue: "炮塔两侧各有一只上扬的亮色发射箱，顶部有雷达板和光学瞄具", parts: ["车体与首上装甲", "炮塔与横轴", "发射箱 ×2", "雷达板", "光学瞄具"], airborne: false, screenPx: 22, minWorld: 8.5 },
  attackHeli: { kind: "attackHeli", label: "武装直升机", cue: "窄长机身伸出一对短翼，翼下挂两只亮色武器吊舱", parts: ["窄机身", "尾梁与尾翼", "交叉旋翼", "短翼", "武器吊舱 ×2"], airborne: true, screenPx: 27, minWorld: 16 },
  heavyTransportHeli: { kind: "heavyTransportHeli", label: "重型直升机", cue: "长方形货舱上方，机首和机尾各有一副交叉旋翼", parts: ["重型货舱", "前后桨塔", "前旋翼", "后旋翼"], airborne: true, screenPx: 31, minWorld: 24 },
  attackJet: { kind: "attackJet", label: "攻击机", cue: "宽厚的梯形机翼下挂亮色武器，平尾两端各有一片垂尾", parts: ["机身", "梯形机翼", "翼下挂架", "平尾", "双垂尾"], airborne: true, screenPx: 29, minWorld: 18 },
  transportPlane: { kind: "transportPlane", label: "运输机", cue: "宽大的货舱、高翼下四个亮色发动机和高 T 形尾翼", parts: ["货舱机身", "上单翼", "发动机 ×4", "垂尾", "高置平尾"], airborne: true, screenPx: 34, minWorld: 34 },
  bomber: { kind: "bomber", label: "轰炸机", cue: "长机身配大展弦比后掠翼，翼下四个亮色发动机短舱", parts: ["机身", "后掠翼", "发动机短舱 ×4", "垂尾"], airborne: true, screenPx: 34, minWorld: 34 },
  reconFoot: { kind: "reconFoot", label: "侦察（徒步）", cue: "两名侦察兵前后错开，领队举着亮色双筒望远镜", parts: ["领队", "僚员", "双筒望远镜"], airborne: false, screenPx: 16, minWorld: 5 },
  reconTank: { kind: "reconTank", label: "侦察（坦克）", cue: "坦克的车体与长炮管，炮塔上加一根顶着亮色镜筒的桅杆", parts: ["车体", "履带侧裙", "带尾舱的炮塔", "炮管与制退器", "桅杆", "双目镜筒"], airborne: false, screenPx: 24, minWorld: 10 },
  reconIfv: { kind: "reconIfv", label: "侦察（步战）", cue: "步战的高车体、小炮塔和短炮，车顶立一根带亮色镜筒的桅杆", parts: ["车体与首上装甲", "小炮塔", "短炮", "光学瞄具", "桅杆", "双目镜筒"], airborne: false, screenPx: 21, minWorld: 8.5 },
  drone: { kind: "drone", label: "无人机", cue: "细长机身配一副平直的长翼和 V 形尾翼，机头下挂亮色光电球", parts: ["机身", "平直长翼", "V 形尾翼", "光电球"], airborne: true, screenPx: 24, minWorld: 13 },
  rotorDrone: { kind: "rotorDrone", label: "无人直升机", cue: "细长吊舱与尾梁，机背有一副旋翼，机鼻下有亮色光电球", parts: ["吊舱机身", "尾梁与尾翼", "滑橇", "主旋翼", "侧挂架", "光电球"], airborne: true, screenPx: 17, minWorld: 6 },
  other: { kind: "other", label: "其他", cue: "六角底座上悬一枚菱形，表示无法归类的单位", parts: ["六角底座", "菱形标记"], airborne: false, screenPx: 15, minWorld: 5 },
  missile: { kind: "missile", label: "导弹", cue: "细长白色弹体，四片尾翼，弹头发亮", parts: ["弹体", "发亮的弹头", "十字尾翼"], airborne: true, screenPx: 17, minWorld: 5 },
  bomb: { kind: "bomb", label: "航弹", cue: "粗短的水滴形弹体，红色弹头朝下坠落", parts: ["弹体", "发亮的弹头", "尾锥与尾翼"], airborne: true, screenPx: 14, minWorld: 3 },
  indirect: { kind: "indirect", label: "间瞄炮弹", cue: "短粗的炮弹，橙色引信头，沿高抛弧线飞行", parts: ["弹体", "发亮的引信头"], airborne: true, screenPx: 12, minWorld: 2 },
  rocket: { kind: "rocket", label: "火箭弹", cue: "细弹体拖一截橙色尾焰，直线飞行", parts: ["弹体", "弹头", "尾焰"], airborne: true, screenPx: 13, minWorld: 2.5 },
  shell: { kind: "shell", label: "炮弹", cue: "整根发亮的白色方柱，像曳光弹一样直飞", parts: ["曳光弹体"], airborne: true, screenPx: 12, minWorld: 3 },
};

// 图鉴按徒步、地面车辆、旋翼、固定翼的顺序列出。
export const unitModelKinds: ModelKind[] = [
  "infantry", "assaultInfantry", "reconFoot", "sniperTeam", "manpadsTeam", "atgmTeam", "specOps",
  "tank", "reconTank", "ifv", "reconIfv", "atgmCarrier", "recon", "transport", "supply",
  "artillery", "mlrs", "mortar", "tacticalMissile", "airDefense", "shorad",
  "helicopter", "attackHeli", "heavyTransportHeli", "rotorDrone",
  "jet", "attackJet", "bomber", "transportPlane", "drone",
  "other",
];
export const projectileModelKinds = ["missile", "bomb", "indirect", "rocket", "shell"] as const;

// ---------------------------------------------------------------- 基本几何体

type V2 = [number, number];
interface Part { geometry: BufferGeometry; tone: number }

/** 长方体，底面在 y = 0。 */
const box = (w: number, h: number, l: number) => new BoxGeometry(w, h, l).translate(0, h / 2, 0);

/** 侧视轮廓 (z, y) 沿 X 拉伸成宽 width 的棱柱，左右居中。 */
function side(points: V2[], width: number) {
  return new ExtrudeGeometry(new Shape(points.map(([z, y]) => new Vector2(z, y))), { depth: width, bevelEnabled: false })
    .rotateY(-Math.PI / 2).translate(width / 2, 0, 0);
}

/** 俯视轮廓 (x, z) 向上拉伸 height，底面在 y = 0。 */
function plan(points: V2[], height: number) {
  return new ExtrudeGeometry(new Shape(points.map(([x, z]) => new Vector2(x, z))), { depth: height, bevelEnabled: false })
    .rotateX(Math.PI / 2).translate(0, height, 0);
}

/** 正视轮廓 (x, y) 沿 Z 拉伸 length，前后居中。 */
function front(points: V2[], length: number) {
  return new ExtrudeGeometry(new Shape(points.map(([x, y]) => new Vector2(x, y))), { depth: length, bevelEnabled: false })
    .translate(0, 0, -length / 2);
}

/** 由顶点和面拼出凸多面体；面的朝向按体心自动校正为向外。 */
function solid(vertices: [number, number, number][], faces: number[][]) {
  const v = vertices.map(([x, y, z]) => new Vector3(x, y, z));
  const center = v.reduce((sum, p) => sum.add(p), new Vector3()).divideScalar(v.length);
  const out: number[] = [];
  const ab = new Vector3(), ac = new Vector3(), n = new Vector3(), mid = new Vector3();
  for (const [a, b, c] of faces) {
    ab.subVectors(v[b], v[a]); ac.subVectors(v[c], v[a]); n.crossVectors(ab, ac);
    mid.copy(v[a]).add(v[b]).add(v[c]).divideScalar(3).sub(center);
    const order = n.dot(mid) >= 0 ? [a, b, c] : [a, c, b];
    for (const i of order) out.push(v[i].x, v[i].y, v[i].z);
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(out, 3));
  return g;
}

/** 菱形长体：机身、弹体。原点在中心，front/back 为 +Z/−Z 端点。 */
function lozenge(w: number, h: number, frontZ: number, backZ: number) {
  return solid(
    [[0, 0, frontZ], [0, 0, backZ], [-w / 2, 0, 0], [w / 2, 0, 0], [0, h / 2, 0], [0, -h / 2, 0]],
    [[0, 3, 4], [0, 4, 2], [0, 2, 5], [0, 5, 3], [1, 4, 3], [1, 2, 4], [1, 5, 2], [1, 3, 5]],
  );
}

/** 方截面导弹：弹体加四棱锥弹头，沿 +Z，从 z = 0 起。 */
function missile(width: number, length: number, tip: number) {
  const body = box(width, width, length).translate(0, -width / 2, length / 2);
  const head = new ConeGeometry(width / Math.SQRT2, tip, 4).rotateY(Math.PI / 4).rotateX(Math.PI / 2).translate(0, 0, length + tip / 2);
  return mergeGeometries([flat(body), flat(head)]);
}

function flat(g: BufferGeometry) {
  const out = g.index ? g.toNonIndexed() : g;
  for (const name of Object.keys(out.attributes)) if (name !== "position") out.deleteAttribute(name);
  return out;
}

/** tone：正值向白色提亮（识别部件；射弹上是弹头或尾焰），负值压暗（底盘、履带）。 */
const p = (geometry: BufferGeometry, tone = 0): Part => ({ geometry, tone });

/** 沿 +Z 的圆柱段，从 z0 到 z1。 */
const tube = (r: number, z0: number, z1: number, sides = 6) =>
  flat(new CylinderGeometry(r, r, z1 - z0, sides).rotateX(Math.PI / 2).translate(0, 0, (z0 + z1) / 2));
/** 沿 +Z 的锥，底面在 z0，尖在 z1（z1 < z0 时朝后）。 */
const cone = (r: number, z0: number, z1: number, sides = 6) =>
  flat(new ConeGeometry(r, Math.abs(z1 - z0), sides).rotateX(z1 > z0 ? Math.PI / 2 : -Math.PI / 2).translate(0, 0, (z0 + z1) / 2));
/** 十字尾翼：两片薄板，中心在 z。 */
const fins = (span: number, chord: number, z: number) =>
  mergeGeometries([0, Math.PI / 2].map(a => flat(new BoxGeometry(span, 0.012, chord).rotateZ(a).translate(0, 0, z))));

// ---------------------------------------------------------------- 各兵种

const truckChassis = () => p(box(0.42, 0.12, 1.0), -0.35);
const truckCab = () => p(side([[0.16, 0.12], [0.5, 0.12], [0.5, 0.26], [0.42, 0.36], [0.16, 0.36]], 0.44));

/** 侦察类的识别部件：一根桅杆，顶端横杆上一对亮色镜筒。base 为桅杆底面高度。 */
function periscope(x: number, base: number, z: number, height: number): Part[] {
  const top = base + height;
  const lenses = mergeGeometries([0.07, -0.07].map(dx => flat(new CylinderGeometry(0.065, 0.065, 0.16, 6).rotateX(Math.PI / 2).translate(x + dx, top + 0.04, z + 0.05))));
  return [
    p(box(0.06, height, 0.06).translate(x, base, z), -0.1),
    p(mergeGeometries([lenses, flat(box(0.2, 0.06, 0.07).translate(x, top + 0.01, z))]), 0.6),
  ];
}

const tankParts = () => [
  p(side([[-0.5, 0.035], [0.41, 0.035], [0.52, 0.12], [0.38, 0.19], [-0.5, 0.19]], 0.57)),
  p(mergeGeometries([-0.275, 0.275].map(x =>
    flat(side([[-0.43, 0], [0.35, 0], [0.47, 0.13], [0.38, 0.16], [-0.47, 0.16]], 0.105).translate(x, 0, 0)))), -0.28),
  p(plan([[-0.18, -0.34], [0.18, -0.34], [0.24, -0.15], [0.23, 0], [0.15, 0.18],
    [-0.15, 0.18], [-0.23, 0], [-0.24, -0.15]], 0.14).translate(0, 0.19, -0.06), 0.08),
  p(mergeGeometries([
    flat(box(0.055, 0.055, 0.62).translate(0, 0.225, 0.41)),
    flat(box(0.095, 0.075, 0.11).translate(0, 0.215, 0.69)),
  ]), 0.15),
];
const ifvParts = () => [
  p(side([[-0.46, 0], [0.32, 0], [0.49, 0.11], [0.2, 0.28], [-0.46, 0.28]], 0.56)),
  p(box(0.26, 0.1, 0.26).translate(-0.03, 0.28, -0.02), 0.08),
  p(box(0.04, 0.04, 0.34).translate(-0.03, 0.31, 0.28), 0.1),
  p(box(0.08, 0.05, 0.065).translate(-0.11, 0.38, 0.065), 0.52),
];

function partsOf(kind: ModelKind): Part[] {
  switch (kind) {
    case "tank":
      return tankParts();
    case "reconTank":
      // 桅杆立在炮塔后部偏右，俯视时不挡炮管
      return [...tankParts(), ...periscope(0.1, 0.33, -0.18, 0.24)];
    case "ifv":
      return [...ifvParts(), p(box(0.07, 0.08, 0.22).translate(0.15, 0.29, -0.03), 0.45)];
    case "reconIfv":
      return [...ifvParts(), ...periscope(0.15, 0.28, -0.12, 0.26)];
    case "transport":
      return [
        truckChassis(),
        truckCab(),
        p(front([[-0.25, 0.12], [0.25, 0.12], [0.25, 0.33], [0.16, 0.42], [-0.16, 0.42], [-0.25, 0.33]], 0.6).translate(0, 0, -0.17), 0.12),
      ];
    case "supply":
      return [
        truckChassis(),
        truckCab(),
        p(box(0.44, 0.18, 0.29).translate(0, 0.12, -0.32), 0.38),
        p(box(0.44, 0.18, 0.29).translate(0, 0.12, -0.01), 0.38),
        p(box(0.38, 0.16, 0.3).rotateY(0.2).translate(0, 0.3, -0.17), 0.5),
      ];
    case "airDefense": {
      const pair = mergeGeometries([0.09, -0.09].map(x => missile(0.07, 0.46, 0.11).rotateX(-0.84).translate(x, 0.3, -0.24)));
      return [
        p(side([[-0.48, 0], [0.4, 0], [0.5, 0.11], [0.38, 0.19], [-0.48, 0.19]], 0.58)),
        p(box(0.36, 0.08, 0.36).translate(0, 0.19, -0.12)),
        p(pair, 0.55),
        p(box(0.26, 0.17, 0.03).rotateX(-0.26).translate(0, 0.19, -0.42), 0.2),
      ];
    }
    case "artillery": {
      const barrel = mergeGeometries([
        flat(box(0.07, 0.07, 0.82).translate(0, -0.035, 0.41)),
        flat(box(0.11, 0.11, 0.07).translate(0, -0.055, 0.8)),
      ]);
      return [
        p(side([[-0.5, 0], [0.4, 0], [0.5, 0.11], [0.38, 0.19], [-0.5, 0.19]], 0.62)),
        p(box(0.52, 0.22, 0.5).translate(0, 0.19, -0.2), 0.06),
        p(barrel.rotateX(-0.38).translate(0, 0.32, 0.03), 0.18),
      ];
    }
    case "atgmCarrier": {
      // 发射筒长而水平、居中前伸，和侦察车桅杆顶上的小镜筒、步战炮塔侧面的短导弹箱分开
      const tubes = mergeGeometries([0.055, -0.055].map(x => flat(box(0.075, 0.075, 0.5).translate(x, -0.0375, 0))));
      return [
        p(side([[-0.44, 0], [0.34, 0], [0.48, 0.1], [0.3, 0.21], [-0.44, 0.21]], 0.5)),
        p(box(0.07, 0.17, 0.07).translate(0, 0.21, -0.18), -0.1),
        p(tubes.rotateX(-0.1).translate(0, 0.42, -0.05), 0.55),
      ];
    }
    case "mlrs": {
      // 发射箱比底盘窄，以车尾为轴扬起约 31°，前端压过驾驶室后部：和补给车满宽、平放的货箱分开。
      // 箱口面朝前上方，斜视时最亮
      const raise = (g: BufferGeometry) => g.rotateX(-0.55).translate(0, 0.14, -0.44);
      return [
        truckChassis(),
        truckCab(),
        p(raise(box(0.3, 0.18, 0.74).translate(0, 0, 0.37)), 0.22),
        p(raise(box(0.34, 0.22, 0.035).translate(0, -0.02, 0.7575)), 0.72),
      ];
    }
    case "tacticalMissile": {
      const wheels = mergeGeometries([-0.55, -0.25, 0.11, 0.45].map(z =>
        flat(box(0.57, 0.16, 0.18).translate(0, 0, z))));
      const ballistic = mergeGeometries([tube(0.09, 0, 0.72), cone(0.09, 0.72, 0.97), fins(0.25, 0.15, 0.1)])
        .rotateX(-0.45).translate(0, 0.26, -0.59);
      return [
        p(box(0.49, 0.14, 1.4).translate(0, 0.115, 0), -0.14),
        p(wheels, -0.38),
        p(side([[0.32, 0.255], [0.68, 0.255], [0.68, 0.39], [0.58, 0.48], [0.32, 0.48]], 0.53)),
        p(box(0.26, 0.07, 0.72).rotateX(-0.45).translate(0, 0.255, -0.27), 0.12),
        p(ballistic, 0.72),
      ];
    }
    case "mortar":
      return [
        p(side([[-0.46, 0], [0.36, 0], [0.48, 0.11], [0.34, 0.25], [-0.46, 0.25]], 0.54)),
        p(box(0.3, 0.06, 0.3).translate(0, 0.25, -0.1), 0.06),
        p(tube(0.07, 0, 0.44).rotateX(-1.08).translate(0, 0.29, -0.16), 0.5),
      ];
    case "shorad": {
      // 发射箱装在穿过炮塔的横轴两端，伸到车体外侧：俯视时是一对“耳朵”，和远程防空并排斜立的两枚导弹分开
      const pods = mergeGeometries([0.27, -0.27].map(x => flat(box(0.09, 0.13, 0.26).translate(0, -0.065, 0).rotateX(-0.42).translate(x, 0.29, -0.04))));
      return [
        p(side([[-0.48, 0], [0.36, 0], [0.5, 0.1], [0.25, 0.22], [-0.48, 0.22]], 0.58)),
        p(mergeGeometries([flat(box(0.3, 0.14, 0.3).translate(0, 0.2, -0.06)), flat(box(0.5, 0.04, 0.05).translate(0, 0.27, -0.04))]), 0.04),
        p(pods, 0.55),
        p(box(0.24, 0.12, 0.025).rotateX(-0.3).translate(0, 0.34, -0.2)),
        p(box(0.105, 0.055, 0.085).translate(0, 0.34, 0.06), 0.48),
      ];
    }
    case "recon":
      return [p(side([[-0.42, 0], [0.32, 0], [0.46, 0.1], [0.26, 0.2], [-0.42, 0.2]], 0.46)), ...periscope(0, 0.2, -0.2, 0.42)];
    case "infantry":
      return [p(figure(0, 0.16, 1.1), 0.12), p(figure(-0.17, -0.12, 1)), p(figure(0.17, -0.12, 1))];
    case "assaultInfantry":
      return [
        p(figure(0.045, 0.31, 1.05, { armed: false }), 0.12),
        p(figure(-0.13, 0.085, 1)),
        p(figure(-0.29, -0.19, 1)),
        p(figure(0.27, -0.19, 1)),
        p(box(0.085, 0.07, 0.31).translate(0.119, 0.23, 0.45), 0.64),
      ];
    case "sniperTeam":
      return [
        p(figure(-0.12, -0.15, 1, { armed: false, prone: true }), 0.12),
        p(figure(0.16, -0.26, 0.95, { armed: false, prone: true })),
        p(box(0.046, 0.041, 0.43).translate(-0.065, 0.055, 0.385), 0.72),
      ];
    case "manpadsTeam":
      return [
        p(figure(-0.08, 0.08, 1, { armed: false }), 0.12),
        p(figure(0.22, -0.19, 0.95)),
        p(tube(0.052, -0.13, 0.37).rotateX(-50 * Math.PI / 180).translate(0.015, 0.27, 0.15), 0.7),
      ];
    case "atgmTeam": {
      const tripod = mergeGeometries([0, 2 * Math.PI / 3, -2 * Math.PI / 3].map(a =>
        flat(box(0.024, 0.20, 0.024).rotateX(0.59).translate(0, 0.007, -0.11).rotateY(a).translate(0, 0, 0.21))));
      return [
        p(figure(-0.15, -0.17, 0.95, { armed: false }), 0.12),
        p(figure(0.18, -0.28, 0.95)),
        p(tripod, -0.15),
        p(tube(0.056, -0.10, 0.53).translate(0, 0.19, 0), 0.66),
      ];
    }
    case "specOps": {
      const rifles = mergeGeometries([
        rifle().rotateY(-0.24).translate(-0.205, 0, 0.015),
        rifle().rotateY(0.24).translate(0.205, 0, 0.015),
      ]);
      return [
        p(figure(0, 0.29, 1, { armed: false }), 0.12),
        p(figure(-0.205, 0.015, 1, { armed: false })),
        p(figure(0.205, 0.015, 1, { armed: false })),
        p(figure(0, -0.24, 0.95)),
        p(box(0.13, 0.037, 0.043).translate(0, 0.3, 0.35), 0.72),
        p(rifles, 0.46),
      ];
    }
    case "reconFoot": {
      const lenses = mergeGeometries([-0.048, 0.048].map(x => tube(0.038, 0.03, 0.155, 5).translate(x, 0.29, 0.1)));
      return [
        p(figure(0, 0.1, 1.05, { armed: false }), 0.12),
        p(figure(0.21, -0.165, 0.95)),
        p(lenses, 0.67),
      ];
    }
    case "helicopter": {
      // 旋翼画成交叉的两片桨叶，与应用里的直升机图标一致；圆环会和选中圈、圆形目标区混淆
      const rotor = mergeGeometries([Math.PI / 4, -Math.PI / 4].map(a => flat(box(1.04, 0.022, 0.085).rotateY(a).translate(0, 0.15, -0.02))));
      return [
        p(lozenge(0.3, 0.26, 0.42, -0.24)),
        p(mergeGeometries([flat(box(0.07, 0.07, 0.48).translate(0, -0.025, -0.44)), flat(box(0.03, 0.16, 0.11).translate(0, -0.01, -0.64))]), -0.05),
        p(mergeGeometries([rotor, flat(box(0.09, 0.05, 0.09).translate(0, 0.12, -0.02))]), 0.24),
      ];
    }
    case "attackHeli": {
      // 识别部件是短翼下的吊舱，旋翼不再提亮；机身比直升机窄一半
      const rotor = mergeGeometries([Math.PI / 4, -Math.PI / 4].map(a => flat(box(1.0, 0.02, 0.08).rotateY(a).translate(0, 0.12, -0.02))));
      const pods = mergeGeometries([0.23, -0.23].map(x => flat(box(0.075, 0.075, 0.22).translate(x, -0.13, 0.02))));
      return [
        p(lozenge(0.16, 0.24, 0.46, -0.22)),
        p(side([[-0.18, -0.05], [-0.62, -0.01], [-0.68, 0.14], [-0.6, 0.14], [-0.57, 0.03], [-0.18, 0.03]], 0.05), -0.05),
        p(rotor, 0.08),
        p(box(0.52, 0.025, 0.1).translate(0, -0.05, 0.01)),
        p(pods, 0.55),
      ];
    }
    case "heavyTransportHeli": {
      const rotor = (z: number, y: number, rotation: number) =>
        mergeGeometries([rotation, rotation + Math.PI / 2].map(a =>
          flat(box(0.99, 0.023, 0.065).rotateY(a).translate(0, y, z))));
      const pylons = mergeGeometries([
        flat(box(0.18, 0.12, 0.18).translate(0, 0.11, 0.37)),
        flat(box(0.2, 0.185, 0.23).translate(0, 0.11, -0.41)),
      ]);
      return [
        p(side([[-0.63, -0.085], [-0.47, -0.145], [0.46, -0.145], [0.59, -0.06],
          [0.57, 0.065], [0.44, 0.14], [-0.59, 0.14]], 0.31)),
        p(pylons, -0.06),
        p(rotor(0.37, 0.224, Math.PI / 4), 0.31),
        p(rotor(-0.41, 0.287, Math.PI / 8), 0.31),
      ];
    }
    case "attackJet": {
      const pylons = mergeGeometries([-0.46, -0.28, 0.28, 0.46].map(x =>
        flat(box(0.051, 0.055, 0.23).translate(x, -0.071, 0.035 - 0.19 * Math.abs(x)))));
      const tailFins = mergeGeometries([-0.18, 0.18].map(x =>
        flat(side([[-0.53, 0], [-0.32, 0.014], [-0.43, 0.15], [-0.52, 0.15]], 0.028).translate(x, 0.035, 0))));
      return [
        p(side([[-0.54, -0.034], [-0.28, -0.085], [0.41, -0.085], [0.58, -0.026],
          [0.53, 0.033], [0.27, 0.115], [-0.33, 0.076], [-0.54, 0.027]], 0.18)),
        p(plan([[0, 0.16], [0.58, 0.043], [0.56, -0.14], [0, -0.19],
          [-0.56, -0.14], [-0.58, 0.043]], 0.053).translate(0, -0.035, 0), 0.07),
        p(pylons, 0.63),
        p(box(0.43, 0.035, 0.17).translate(0, 0.02, -0.448), 0.04),
        p(tailFins, 0.18),
      ];
    }
    case "transportPlane": {
      const engines = mergeGeometries([-0.48, -0.29, 0.29, 0.48].map(x =>
        tube(0.061, -0.15, 0.095).translate(x, 0.016, 0.15 - 0.29 * Math.abs(x))));
      return [
        p(side([[-0.65, 0.02], [-0.45, -0.13], [0.47, -0.13], [0.63, -0.03],
          [0.58, 0.075], [0.45, 0.15], [-0.46, 0.15], [-0.65, 0.09]], 0.27)),
        p(plan([[0, 0.18], [0.68, -0.025], [0.65, -0.126], [0, -0.14],
          [-0.65, -0.126], [-0.68, -0.025]], 0.047).translate(0, 0.07, 0), 0.08),
        p(engines, 0.61),
        p(side([[-0.62, 0.064], [-0.34, 0.1], [-0.48, 0.34], [-0.61, 0.34]], 0.047), 0.06),
        p(plan([[0, -0.435], [0.25, -0.54], [0.23, -0.63], [-0.23, -0.63], [-0.25, -0.54]],
          0.035).translate(0, 0.325, 0), 0.18),
      ];
    }
    case "bomber": {
      // 后掠翼前缘 z = 0.16 − 0.58·|x|；短舱挂在 |x| = 0.2、0.4 处的前缘下方
      const nacelles = mergeGeometries([0.2, 0.4, -0.2, -0.4].map(x =>
        flat(box(0.055, 0.05, 0.17).translate(x, -0.07, 0.16 - 0.58 * Math.abs(x) - 0.03))));
      return [
        p(lozenge(0.12, 0.12, 0.62, -0.6)),
        p(plan([[0, 0.16], [0.62, -0.2], [0.6, -0.28], [0, -0.06], [-0.6, -0.28], [-0.62, -0.2]], 0.022).translate(0, -0.02, 0), 0.06),
        p(nacelles, 0.5),
        p(side([[-0.6, 0], [-0.4, 0], [-0.5, 0.2], [-0.6, 0.2]], 0.02)),
      ];
    }
    case "jet":
      return [
        p(lozenge(0.13, 0.11, 0.62, -0.5)),
        p(plan([[0, 0.26], [0.5, -0.22], [0.44, -0.3], [0, -0.2], [-0.44, -0.3], [-0.5, -0.22]], 0.025).translate(0, -0.02, 0), 0.08),
        p(side([[-0.5, 0], [-0.28, 0], [-0.42, 0.22], [-0.52, 0.22]], 0.022).translate(0, 0.03, 0), 0.22),
      ];
    case "drone": {
      // 平直的大展弦比机翼与 V 形尾翼：和固定翼的后掠三角翼一眼分开
      const tail = mergeGeometries([0.62, Math.PI - 0.62].map(a => flat(box(0.22, 0.014, 0.1).translate(0.11, 0, 0).rotateZ(a).translate(0, 0.01, -0.42))));
      return [
        p(lozenge(0.1, 0.1, 0.4, -0.48)),
        p(plan([[0, 0.12], [0.62, 0.05], [0.62, 0], [0, -0.06], [-0.62, 0], [-0.62, 0.05]], 0.02).translate(0, 0, 0.04), 0.08),
        p(tail, 0.1),
        p(lozenge(0.1, 0.1, 0.05, -0.05).translate(0, -0.06, 0.28), 0.7),
      ];
    }
    case "rotorDrone": {
      const skids = mergeGeometries([-0.13, 0.13].map(x =>
        flat(side([[-0.23, -0.2], [0.23, -0.2], [0.32, -0.155], [0.27, -0.155],
          [0.22, -0.17], [-0.23, -0.17]], 0.029).translate(x, 0, 0))));
      const gear = mergeGeometries([skids, ...[-0.145, 0.145].map(z =>
        flat(front([[-0.14, -0.18], [0.14, -0.18], [0.09, -0.088], [-0.09, -0.088]], 0.028).translate(0, 0, z)))]);
      const rotor = mergeGeometries([
        flat(box(0.067, 0.086, 0.067).translate(0, 0.105, -0.012)),
        ...[0.22, 0.22 + 2 * Math.PI / 3, 0.22 - 2 * Math.PI / 3].map(a =>
          flat(box(0.50, 0.017, 0.056).translate(0.27, 0, 0).rotateY(a).translate(0, 0.185, -0.012))),
      ]);
      return [
        p(side([[-0.27, -0.055], [-0.13, -0.115], [0.23, -0.115], [0.36, -0.045],
          [0.31, 0.057], [0.13, 0.119], [-0.16, 0.085]], 0.21)),
        p(side([[-0.22, -0.045], [-0.61, -0.014], [-0.67, 0.155], [-0.59, 0.144],
          [-0.54, 0.035], [-0.22, 0.034]], 0.049), -0.09),
        p(gear, -0.24),
        p(rotor, 0.3),
        p(box(0.36, 0.035, 0.092).translate(0, -0.068, 0.015), 0.03),
        p(lozenge(0.097, 0.098, 0.055, -0.055).translate(0, -0.128, 0.247), 0.65),
      ];
    }
    case "other":
      return [
        p(new CylinderGeometry(0.24, 0.24, 0.09, 6).translate(0, 0.045, 0), -0.12),
        p(lozenge(0.2, 0.28, 0.1, -0.1).translate(0, 0.27, 0), 0.4),
      ];
    case "missile":
      return [
        p(tube(0.05, -0.5, 0.36)),
        p(cone(0.05, 0.36, 0.6), 1),
        p(fins(0.24, 0.12, -0.42)),
      ];
    case "bomb":
      return [
        p(tube(0.11, -0.16, 0.2, 8)),
        p(cone(0.11, 0.2, 0.36, 8), 1),
        p(mergeGeometries([cone(0.11, -0.16, -0.36, 8), fins(0.3, 0.1, -0.33)])),
      ];
    case "indirect":
      return [
        p(tube(0.085, -0.22, 0.1, 8)),
        p(cone(0.085, 0.1, 0.3, 8), 1),
      ];
    case "rocket":
      return [
        p(tube(0.045, -0.3, 0.26)),
        p(cone(0.045, 0.26, 0.36)),
        p(cone(0.07, -0.3, -0.58), 1),
      ];
    case "shell":
      return [p(flat(new BoxGeometry(0.11, 0.11, 0.9)), 1)];
  }
}

function rifle() {
  return flat(side([[0.006, 0.207], [0.202, 0.25], [0.006, 0.273]], 0.039).translate(0.069, 0, 0));
}

/** 两脚落地，短躯干上有宽肩与头盔。带步枪时每人 48 个三角面。 */
function figure(x: number, z: number, s: number, { armed = true, prone = false } = {}) {
  const soldier = mergeGeometries([
    flat(side([[-0.061, 0], [0.066, 0], [-0.035, 0.152]], 0.059).translate(-0.046, 0, -0.015)),
    flat(side([[-0.061, 0], [0.066, 0], [-0.035, 0.152]], 0.059).translate(0.046, 0, 0.015)),
    flat(front([[-0.059, 0.10], [0.059, 0.10], [0.105, 0.265], [-0.105, 0.265]], 0.13)),
    flat(side([[-0.053, 0.259], [0.059, 0.259], [0.048, 0.337], [-0.038, 0.348]], 0.113)),
    ...(armed ? [rifle()] : []),
  ]);
  // 俯卧时头盔转向 +Z，把脚尖落回地面。
  if (prone) soldier.rotateX(Math.PI / 2).translate(0, 0.081, 0);
  return soldier.scale(s, s, s).translate(x, 0, z);
}

// ---------------------------------------------------------------- 合并与缓存

/**
 * 轮廓方向：同一位置各面法线的合成方向，长度按“每个面都恰好外推 1”放大（尖角处封顶）。
 * 着色器沿这个方向按屏幕像素外推背面，得到不随缩放变粗变细的描边（驻守建筑的描边用它）。
 */
export function edgeDirections(g: BufferGeometry) {
  const pos = g.getAttribute("position"), nor = g.getAttribute("normal");
  const key = (i: number) => `${pos.getX(i).toFixed(4)},${pos.getY(i).toFixed(4)},${pos.getZ(i).toFixed(4)}`;
  const groups = new Map<string, Vector3[]>();
  for (let i = 0; i < pos.count; i++) {
    const n = new Vector3(nor.getX(i), nor.getY(i), nor.getZ(i));
    const list = groups.get(key(i)) ?? [];
    if (!list.some(m => m.dot(n) > 0.999)) list.push(n);
    groups.set(key(i), list);
  }
  const dirs = new Map<string, Vector3>();
  for (const [k, normals] of groups) {
    const d = normals.reduce((s, n) => s.add(n), new Vector3()).normalize();
    const reach = Math.min(...normals.map(n => n.dot(d)));
    dirs.set(k, d.multiplyScalar(1 / Math.max(reach, 0.4)));
  }
  const out = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) dirs.get(key(i))!.toArray(out, i * 3);
  return new Float32BufferAttribute(out, 3);
}

function finish(part: Part) {
  const g = flat(part.geometry);
  g.computeVertexNormals();
  g.setAttribute("tone", new Float32BufferAttribute(new Float32Array(g.getAttribute("position").count).fill(part.tone), 1));
  return g;
}

export interface UnitModel {
  spec: ModelSpec;
  geometry: BufferGeometry;
  triangles: number;
  /** 归一化后的俯视水平最长边（<= 1.0），用于光斑、点选半径与轨迹头过渡。 */
  extent: number;
  /** 归一化后的三维视觉包络尺度（恒为 1.0），确保细高/窄长/紧凑兵种视觉体积一致。 */
  envelope: number;
  /** 包围球半径（归一化模型单位），用于选中圈和图鉴取景。 */
  radius: number;
}

const cache = new Map<ModelKind, UnitModel>();

/**
 * 归一化几何体：
 * 1. 水平 XZ 严格居中，消除光斑、选中圈与旋转轴偏移；
 * 2. 地面单位严格贴地（minY = 0），空中单位与射弹严格垂直居中（centerY = 0）；
 * 3. 按三维视觉包络 max(size.x, size.z, size.y * 1.45) 统一缩放到 1.0 单位，
 *    杜绝徒步小队、便携防空、侦察桅杆等紧凑/偏高模型被水平 extent 放大成“比坦克高两倍”的异常比例。
 */
function normalizeModelGeometry(geometry: BufferGeometry, airborne: boolean) {
  geometry.computeBoundingBox();
  const raw = geometry.boundingBox!;
  const rawSize = raw.getSize(new Vector3());
  const cx = (raw.min.x + raw.max.x) / 2;
  const cz = (raw.min.z + raw.max.z) / 2;
  const cy = airborne ? (raw.min.y + raw.max.y) / 2 : raw.min.y;
  geometry.translate(-cx, -cy, -cz);
  const norm = Math.max(rawSize.x, rawSize.z, rawSize.y * 1.45, 1e-4);
  const inv = 1 / norm;
  geometry.scale(inv, inv, inv);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
}

export function unitModel(kind: ModelKind): UnitModel {
  let model = cache.get(kind);
  if (model) return model;
  const spec = modelSpecs[kind];
  const geometry = mergeGeometries(partsOf(kind).map(finish));
  normalizeModelGeometry(geometry, spec.airborne);
  const size = geometry.boundingBox!.getSize(new Vector3());
  model = {
    spec,
    geometry,
    triangles: geometry.getAttribute("position").count / 3,
    extent: Math.max(size.x, size.z),
    envelope: Math.max(size.x, size.z, size.y * 1.45),
    radius: geometry.boundingSphere!.radius,
  };
  cache.set(kind, model);
  return model;
}

/** 世界坐标下模型的统一缩放：几何已按三维视觉包络归一化到 1.0，直接按兵种规范的屏幕像素与近看下限缩放。 */
export function modelScale(model: UnitModel, worldPerPixel: number, density = 1) {
  return Math.max(model.spec.screenPx * density * worldPerPixel, model.spec.minWorld) / model.envelope;
}
