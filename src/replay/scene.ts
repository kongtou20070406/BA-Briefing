// 一场对局的回放场景：单位轨迹、导弹、开火、击毁与占领，以及按时刻取样的规则。
// 取样只依赖“当前时间”，播放、拖动、倒放和逐帧导出得到同一画面。
// 场景坐标与地图 GLB 相同：(Unity X, Unity Y, −Unity Z)；时间为开战后的秒数。
// 场景文件由回放压缩包生成：BAX 里是 Rust 一侧的 bax-engine（replay_scene.rs），BA-Replay 里是浏览器里的 src/import（同一套规则）。
// 目标区的轮廓不在回放里，由查看器按地图资源补上（maps.ts 的 matchZones）。

import type { UnitClass } from "./unit-class";
import { latestSample, type UnitStatusTrack, type ValueSample } from "./unit-status";
import type { ModelKind, ProjectileKind } from "./models";
import { smoothTrack } from "./tracks";
import { isAirborneType, maxSpeedOf, modelKindOf, UnitType } from "./unit-kinds";

// ---------------------------------------------------------------- 文件格式

export interface PlayerReportExtra {
  id: number;
  specs?: number[];
  oldRating?: number;
  newRating?: number;
  spawnedScore?: number;
  refundedScore?: number;
  killedScore?: number;
  lostScore?: number;
  damageDealt?: number;
  damageReceived?: number;
  supplyConsumed?: number;
  supplyFromAllies?: number;
  supplyByAllies?: number;
  captureCount?: number;
}

export interface UnitReportExtra {
  damageDealt?: number;
  damageReceived?: number;
  killedCount?: number;
  buildingDestroyed?: number;
  supplyConsumed?: number;
  wasRefunded?: boolean;
  wasAirdropped?: boolean;
  selfDestructed?: boolean;
  transferredFrom?: number;
}

export interface MatchReportExtras {
  catalogVersion: string;
  catalogMatched: boolean | null;
  participants: Record<string, PlayerReportExtra>;
  unitMetrics: Record<string, UnitReportExtra>;
}

export interface SceneFile {
  format: 1;
  match: number;
  client: string;
  /** 游戏里的场景名（回放元数据的 mapSceneName），用来找地图资源。 */
  map: string | null;
  mapName: string;
  duration: number;
  winner: "alpha" | "bravo" | null;
  players: { id: number; name: string; team: "alpha" | "bravo" }[];
  units: {
    id: number; player: number; unit: number; kind: UnitClass; name: string; foot?: boolean; cost?: number | null; thumbnail?: string | null;
    /** 单位表的 Type（2 徒步、4 车辆、8 旋翼、16 固定翼、32 舰船）与 Role；单位表里查不到时为空。 */
    type?: number | null; role?: number | null;
    status?: UnitStatusTrack;
    options?: number[];
    /** 实时防空雷达开关轨迹（[t0, 1|0, t1, 1|0, ...]；出生默认关闭 0，由 0xd1 0x00 cmd=22 解码）。 */
    radar?: number[];
    born: number; end: number | null; death: number | null; track: number[]; carried?: [number, number, number][];
  }[];
  missiles: { id: number; player: number; ammo: number; source: number | null; target: number | null; born: number; end: number | null; track: number[] }[];
  /** [时间, 射手, 弹药, 目标单位或 0, 目标点 x, y, z（可无）] */
  shots: number[][];
  ammo: Partial<Record<string, { name: string; kind: ProjectileKind; trajectory: number; speed: number; aoe: number }>>;
  /** [开战后的秒数, 游戏建筑编号]，早期场景文件没有这一项。 */
  buildingDestructions?: [number, number][];
  /** 已落地的补给堆；active 是由库存消耗触发的光效时段。 */
  supplies?: SceneSupply[];
  supplyExplosions?: SupplyExplosion[];
  /** [时间, 击毁者, 被击毁者] */
  deaths: [number, number, number][];
  control: { t: number; zone: number; owner: "alpha" | "bravo" | null; players: number[] }[];
  /** 这局启用的目标区个数（FightStatistic.TotalObjectiveZonesCount），用来挑开局布局。 */
  zoneCount?: number | null;
  /** 目标区轮廓（场景坐标）；场景文件里没有时由查看器按地图补上。 */
  zones?: { uid: number; name: string; outline: [number, number][] }[];
  /** 从 replay_model.json 无损保留的战报扩展字段，供复盘分析与未来 LLM 消费。 */
  report?: MatchReportExtras;
  /** 从 session.bin PlayerCamera 解出的玩家游戏内镜头轨迹（~1 Hz，[t, x, y, z, ...]），供反外挂与视角复盘。 */
  cameras?: { player: number; track: number[] }[];
  /** 是否已从回放流解析 0xd1 0x00 实时防空雷达开关事件（旧导出静态 JSON 为 false/undefined）。 */
  hasRadarTelemetry?: boolean;
}

// ---------------------------------------------------------------- 取样用的结构

export interface Point3 { x: number; y: number; z: number }

export interface SupplyExplosion {
  t: number; x: number; z: number;
  /** 已落地时使用当前地图的地面高度。 */
  airY?: number;
}

export interface SceneSupply {
  id: number; x: number; z: number; born: number; end: number | null;
  active: [number, number][];
  /** 回放实录的库存，按游戏界面显示为整公斤。旧场景可能只有消耗时段。 */
  weightKg?: ValueSample[];
}

export function supplyLabelAt(supply: SceneSupply, time: number) {
  if (time < supply.born || time >= (supply.end ?? Infinity)) return null;
  const weight = supply.weightKg && latestSample(supply.weightKg, time)?.[1];
  return `Supply ${weight ?? "—"} kg`;
}

export interface SceneUnit {
  id: number;
  player: number;
  unit: number;
  kind: UnitClass;
  name: string;
  cost: number | null;
  thumbnail: string | null;
  /** 徒步单位（步兵、徒步侦察）：可以搭车、进楼。 */
  foot: boolean;
  /** 单位表的 Type 与 Role。 */
  type: number;
  role: number;
  /** 在空中（旋翼、固定翼，包括无人机和气球）：按回放高度放置，不贴地、不进林、不留残骸。 */
  air: boolean;
  /** 画哪个模型：兵种之外再按 Type 与 Role 细分（无人机、侦察坦克等）。 */
  model: ModelKind;
  options?: number[];
  status?: UnitStatusTrack;
  /** 实时防空雷达开关轨迹（[t0, 1|0, t1, 1|0, ...]；出生默认关闭 0）。 */
  radar?: number[];
  born: number;
  /** 回放流移除对象的时刻；可能比击毁晚几十秒。 */
  end: number | null;
  death: number | null;
  /** 时间、x、y、z 依次排列。 */
  track: Float32Array;
  /** 在载具里的时段：[开始, 结束, 载具]。 */
  carried: [number, number, number][];
  /** 瞬移（下车、进出建筑）的时刻：轨迹在这里断开。 */
  breaks: number[];
}

export interface SceneMissile { id: number; player: number; ammo: number; source: number | null; target: number | null; born: number; end: number; track: Float32Array }
export interface SceneShot { t: number; shooter: number; ammo: number; target: number; point: Point3 | null }
export interface SceneAmmo { name: string; kind: ProjectileKind; trajectory: number; speed: number; aoe: number }

export interface ReplayScene {
  match: number;
  client: string;
  map: string | null;
  mapName: string;
  duration: number;
  winner: "alpha" | "bravo" | null;
  players: SceneFile["players"];
  units: SceneUnit[];
  byId: Map<number, SceneUnit>;
  /** 按发射时间排序。 */
  missiles: SceneMissile[];
  /** 按开火时间排序。 */
  shots: SceneShot[];
  ammo: Map<number, SceneAmmo>;
  buildingDestructions: NonNullable<SceneFile["buildingDestructions"]>;
  supplies: SceneSupply[];
  supplyExplosions: SupplyExplosion[];
  deaths: SceneFile["deaths"];
  control: SceneFile["control"];
  zoneCount: number | null;
  zones: NonNullable<SceneFile["zones"]>;
  report?: MatchReportExtras;
  cameras: { player: number; track: Float32Array }[];
  /** 回放流是否包含 0xd1 0x00 实时雷达开关遥测；为 true 时无雷达切换记录的防空单位视为全程关闭。 */
  hasRadarTelemetry: boolean;
}

/** 残骸留在原地的最长时间（秒）；回放流更早移除对象时以移除为准。 */
export const WRECK_SECONDS = 30;
/** 导弹在最后一个采样之后仍保留的时间（秒），用于命中前的最后一段。 */
const MISSILE_TAIL = 0.3;

export function prepareScene(file: SceneFile): ReplayScene {
  if (file.format !== 1) throw new Error(`不支持的回放场景格式 ${file.format}`);
  const units = file.units.map(u => {
    // 旧文件没有 Type：徒步标记、直升机、固定翼之外都当车辆
    const type = u.type ?? (u.foot ? UnitType.Foot : u.kind === "helicopter" ? UnitType.Rotary : u.kind === "jet" ? UnitType.FixedWing : UnitType.Vehicle);
    // 去掉位置没变的重复采样、连起间隔较长的位移，只在真正的瞬移处截断（tracks.ts）
    const { track, breaks } = smoothTrack(u.track, maxSpeedOf(type));
    const role = u.role ?? -1;
    return {
      id: u.id, player: u.player, unit: u.unit, kind: u.kind, name: u.name, cost: u.cost ?? null, thumbnail: u.thumbnail ?? null, foot: !!u.foot,
      type, role, air: isAirborneType(type), model: modelKindOf(u.kind, type, role, u.unit),
      born: u.born, end: u.end, death: u.death, track, carried: u.carried ?? [], breaks, status: u.status, options: u.options,
      ...(u.radar?.length ? { radar: u.radar } : {}),
    } satisfies SceneUnit;
  });
  const missiles = file.missiles
    .filter(m => m.track.length >= 4)
    .map(m => {
      const track = Float32Array.from(m.track);
      const last = track[track.length - 4];
      return { ...m, track, end: Math.min(m.end ?? last + MISSILE_TAIL, last + MISSILE_TAIL) };
    })
    .sort((a, b) => a.born - b.born);
  const shots = file.shots
    .map(([t, shooter, ammo, target, x, y, z]) => ({ t, shooter, ammo, target, point: x === undefined ? null : { x, y, z } }))
    .sort((a, b) => a.t - b.t);
  return {
    match: file.match, client: file.client ?? "", map: file.map, mapName: file.mapName, duration: file.duration, winner: file.winner ?? null, players: file.players,
    units, byId: new Map(units.map(u => [u.id, u])), missiles, shots,
    ammo: new Map(Object.entries(file.ammo).flatMap(([k, v]) => (v ? [[Number(k), v] as const] : []))),
    buildingDestructions: file.buildingDestructions ?? [],
    supplies: file.supplies ?? [],
    supplyExplosions: file.supplyExplosions ?? [],
    deaths: file.deaths, control: file.control, zoneCount: file.zoneCount ?? null, zones: file.zones ?? [],
    ...(file.report ? { report: file.report } : {}),
    cameras: (file.cameras ?? []).map(c => ({ player: c.player, track: Float32Array.from(c.track) })),
    hasRadarTelemetry: file.hasRadarTelemetry ?? units.some(u => (u.radar?.length ?? 0) > 0),
  };
}

export type RadarLiveState = "on" | "off" | "assumed_on" | "none";

/**
 * 查询单位在 t 时刻的真实防空雷达状态：
 * - 游戏内 RadarAbilityComponent 出生时 isActive=false（默认关闭），仅当 0xd1/cmd=22 切换后开启；
 * - 若对局包含实时雷达遥测（hasRadarTelemetry=true）：严格按 u.radar 阶跃曲线判定（无切换记录即始终关闭）；
 * - 若为旧版静态导出 JSON（hasRadarTelemetry=false）：由 assumeWhenMissing 决定是否按默认开启估算。
 */
export function radarStatusAt(
  unit: Pick<SceneUnit, "radar">,
  hasRadarCapableHardware: boolean,
  t: number,
  hasRadarTelemetry: boolean,
  assumeWhenMissing = true,
): RadarLiveState {
  const track = unit.radar;
  if (track && track.length >= 2) {
    let active = false;
    for (let i = 0; i < track.length; i += 2) {
      if (track[i] <= t) active = track[i + 1] !== 0;
      else break;
    }
    return active ? "on" : "off";
  }
  if (!hasRadarCapableHardware) return "none";
  if (hasRadarTelemetry) return "off";
  return assumeWhenMissing ? "assumed_on" : "off";
}

/** t 时刻该单位的防空雷达是否处于主动开机状态。 */
export function isRadarActiveAt(
  unit: Pick<SceneUnit, "radar">,
  hasRadarCapableHardware: boolean,
  t: number,
  hasRadarTelemetry: boolean,
  assumeWhenMissing = true,
): boolean {
  const s = radarStatusAt(unit, hasRadarCapableHardware, t, hasRadarTelemetry, assumeWhenMissing);
  return s === "on" || s === "assumed_on";
}

// ---------------------------------------------------------------- 轨迹

/** 第一个时间大于 t 的采样下标（以采样计）。 */
function upper(track: Float32Array, t: number) {
  let lo = 0, hi = track.length / 4;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid * 4] <= t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** t 时刻的位置（相邻采样线性插值，末尾保持）。早于首个采样时返回 false。 */
export function sampleTrack(track: Float32Array, t: number, out: Point3) {
  const i = upper(track, t) - 1;
  if (i < 0) return false;
  const a = i * 4;
  if (a + 4 >= track.length) {
    out.x = track[a + 1]; out.y = track[a + 2]; out.z = track[a + 3];
    return true;
  }
  const k = (t - track[a]) / Math.max(1e-6, track[a + 4] - track[a]);
  out.x = track[a + 1] + (track[a + 5] - track[a + 1]) * k;
  out.y = track[a + 2] + (track[a + 6] - track[a + 2]) * k;
  out.z = track[a + 3] + (track[a + 7] - track[a + 3]) * k;
  return true;
}

const ha = { x: 0, y: 0, z: 0 }, hb = { x: 0, y: 0, z: 0 };

/** 由位移推算朝向（绕 Y 轴，0 为 +Z）：向前回看到移动超过 2 米为止；从未移动过时返回 fallback。 */
export function heading(track: Float32Array, t: number, fallback = 0) {
  if (!sampleTrack(track, t, hb)) return fallback;
  for (let back = 1; back <= 24; back *= 2) {
    if (!sampleTrack(track, t - back, ha)) break;
    const dx = hb.x - ha.x, dz = hb.z - ha.z;
    if (dx * dx + dz * dz > 4) return Math.atan2(dx, dz);
  }
  // 静止：沿用此前最后一段明显的位移
  const i = upper(track, t) - 1;
  for (let j = i; j > 0; j--) {
    const a = (j - 1) * 4, b = j * 4;
    const dx = track[b + 1] - track[a + 1], dz = track[b + 3] - track[a + 3];
    if (dx * dx + dz * dz > 4 && dx * dx + dz * dz < 1600) return Math.atan2(dx, dz);
  }
  return fallback;
}

export type UnitPhase = "absent" | "alive" | "carried" | "wreck";

/** 单位在 t 时刻的状态；carried 时 carrier 为载具编号。 */
export function unitPhase(u: SceneUnit, t: number): { phase: UnitPhase; carrier: number } {
  if (t < u.born) return { phase: "absent", carrier: 0 };
  if (u.death !== null && t >= u.death) {
    const gone = Math.min(u.end ?? Infinity, u.death + WRECK_SECONDS);
    return { phase: t < gone && !u.foot ? "wreck" : "absent", carrier: 0 };
  }
  if (u.end !== null && t >= u.end) return { phase: "absent", carrier: 0 };
  for (const [from, to, carrier] of u.carried) if (t >= from && t < to) return { phase: "carried", carrier };
  return { phase: "alive", carrier: 0 };
}

/** t 之前（含）最近一次瞬移的时刻；轨迹不跨过它。 */
export function lastBreak(u: SceneUnit, t: number) {
  let found = -Infinity;
  for (const b of u.breaks) { if (b <= t) found = b; else break; }
  return found;
}

/** 有序数组里第一个 key(x) ≥ value 的下标。 */
export function lowerBound<T>(list: T[], value: number, key: (item: T) => number) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(list[mid]) < value) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------- 射弹飞行

/** 开火记录里没有弹道坐标：由射手、目标和弹药的初速推算一条示意弹道。 */
export interface Flight {
  kind: ProjectileKind;
  from: Point3;
  to: Point3;
  duration: number;
  /** 弹道最高点比两端连线高出多少（间瞄炮弹）。 */
  apex: number;
  /** 航弹：水平匀速、竖直加速下落。 */
  drop: boolean;
  aoe: number;
}

const GRAVITY = 9.81;

/**
 * position(unit, t, out) 给出单位在地图上的位置（地面单位已贴地）；ground(x, z) 为地表高度。
 * 目标单位按命中时刻的位置迭代一次；只有目标点的（间瞄火力对地射击）落在该点的地表。
 */
export function shotFlight(
  scene: ReplayScene,
  shot: SceneShot,
  position: (unit: SceneUnit, t: number, out: Point3) => boolean,
  ground: (x: number, z: number) => number,
): Flight | null {
  const ammo = scene.ammo.get(shot.ammo);
  const shooter = scene.byId.get(shot.shooter);
  if (!ammo || !shooter) return null;
  const from = { x: 0, y: 0, z: 0 }, to = { x: 0, y: 0, z: 0 };
  if (!position(shooter, shot.t, from)) return null;
  if (!shooter.air) from.y += 2.5;
  const target = shot.target ? scene.byId.get(shot.target) : undefined;
  let duration = 1;
  const timeTo = () => {
    const d = Math.hypot(to.x - from.x, to.z - from.z);
    const speed = Math.max(ammo.speed, 80);
    switch (ammo.kind) {
      case "indirect":
        return Math.min(60, Math.max(4, d / (speed * (ammo.trajectory === 40 ? 0.9 : ammo.trajectory === 30 ? 0.45 : 0.55))));
      case "bomb":
        return Math.min(60, Math.max(3, Math.sqrt(2 * Math.max(0, from.y - to.y) / GRAVITY), d / 220));
      default:
        return Math.min(20, Math.max(0.05, Math.hypot(d, to.y - from.y) / speed));
    }
  };
  if (target) {
    if (!position(target, shot.t, to)) return null;
    duration = timeTo();
    position(target, Math.min(shot.t + duration, target.death ?? Infinity), to);
    duration = timeTo();
  } else if (shot.point) {
    to.x = shot.point.x; to.z = shot.point.z; to.y = ground(to.x, to.z);
    duration = timeTo();
  } else {
    return null;
  }
  if (target && !target.air) to.y += 1.2;
  const d = Math.hypot(to.x - from.x, to.z - from.z);
  const apex = ammo.kind !== "indirect" ? 0 : d * (ammo.trajectory === 30 ? 0.5 : ammo.trajectory === 40 ? 0.16 : 0.3);
  return { kind: ammo.kind, from, to, duration, apex, drop: ammo.kind === "bomb", aoe: ammo.aoe };
}

/** 飞行进度 f（0–1）处的位置。 */
export function flightAt(f: Flight, progress: number, out: Point3) {
  const p = Math.min(Math.max(progress, 0), 1);
  out.x = f.from.x + (f.to.x - f.from.x) * p;
  out.z = f.from.z + (f.to.z - f.from.z) * p;
  out.y = f.drop
    ? f.from.y + (f.to.y - f.from.y) * p * p
    : f.from.y + (f.to.y - f.from.y) * p + f.apex * 4 * p * (1 - p);
  return out;
}
