// 规则驱动的战争迷雾 / 通视（LOS）估计器（已对齐本地《Broken Arrow》实时 FowOfWarConfig 与 1 wu = 2 UI m 比例）。
// 结合地形高度网格、实体建筑屋顶、3m 林地（15 wu 树冠层 + -15/0.75 二次累积光学消耗）、单兵种三档光学/隐蔽表与开火暴露规则。

import { isRadarActiveAt, lowerBound, sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "../replay/scene";
import type { ModelKind } from "../replay/models";
import { statusAt } from "../replay/unit-status";
import { FOW_CONFIG, unitSpecById, worldUnitsFromMeters } from "../import/unit-specs";
import type { TeamSide } from "./schema";

export interface VisibilityTerrain {
  height(x: number, z: number): number;
  /** 含建筑/机库屋顶高度的遮挡高程（若提供，视线经过高楼/机库时会被真实阻断）。 */
  occluderHeight?(x: number, z: number): number;
  forestAt?(x: number, z: number): number;
  inBuilding?(x: number, y: number, z: number): boolean;
  /** 若单位驻守在建筑内，返回该建筑真实屋顶高程，供高楼侦察获得越顶视野。 */
  buildingTop?(x: number, y: number, z: number): number | null;
}

export interface UnitOpticsSpec {
  /** 对地基础视距（世界单位 wu；1 wu = 2 UI m） */
  ground: number;
  /** 对低空基础视距（直升机/低飞战机，wu） */
  lowAlt?: number;
  /** 对高空基础视距（高空战机/无人机，wu） */
  highAlt?: number;
  /** 对空兜底视距（wu，兼容旧调用） */
  air: number;
  /** 防空雷达对低空探测距离（wu） */
  radarLowAlt?: number;
  /** 防空雷达对高空探测距离（wu） */
  radarHighAlt?: number;
}

export interface VisibilityCatalog {
  /** 单位 ID -> 隐蔽系数（来自 BATrace / BA-Units，通常 1.0 ~ 3.5，越高越难被发现） */
  stealth?: ReadonlyMap<number, number>;
  /** 单位 ID -> 精确光学距离表（预留给未来 BA-Units 传感器表导入） */
  optics?: ReadonlyMap<number, UnitOpticsSpec>;
}

export interface VisibilityRules {
  /** 开火后暴露持续秒数 */
  firingExposureSec: number;
  /** 地面单位开火时隐蔽惩罚乘数（<1 表示更易暴露） */
  firingStealthFactor: number;
  /** 步兵在林地/建筑内的额外隐蔽倍率 */
  forestStealthBonus: number;
  buildingStealthBonus: number;
  /** 林地阻断视线的累计等效穿透深度阈值（米） */
  forestLosBlockMeters: number;
  /** 地形通视采样步长（米） */
  losStepMeters: number;
  /** 当回放不含 0xd1 实时雷达开关流（旧静态 JSON）时，是否假定防空雷达开启；含实时流时一律以真实开关状态为准。 */
  assumeRadarWhenMissing?: boolean;
}

export const DEFAULT_VISIBILITY_RULES: VisibilityRules = {
  firingExposureSec: 6,
  firingStealthFactor: 0.42,
  // 与本地 FowOfWarConfig 实测一致：林地 Cover=2.0、建筑 Cover=2.0
  forestStealthBonus: FOW_CONFIG.forest.cover,
  buildingStealthBonus: FOW_CONFIG.building.cover,
  forestLosBlockMeters: 78,
  losStepMeters: 22,
  assumeRadarWhenMissing: true,
};

/** 按模型类别给出的默认三档光学先验（单位：世界坐标 wu = UI 显示米 / 2，无单兵种记录时兜底）。 */
const DEFAULT_OPTICS: Record<string, UnitOpticsSpec> = {
  sniperTeam: { ground: 1200, lowAlt: 1200, highAlt: 1200, air: 1200 },
  reconFoot: { ground: 1100, lowAlt: 1200, highAlt: 1200, air: 1200 },
  specOps: { ground: 950, lowAlt: 1100, highAlt: 1100, air: 1100 },
  recon: { ground: 1100, lowAlt: 1200, highAlt: 1200, air: 1200 },
  reconIfv: { ground: 1050, lowAlt: 1150, highAlt: 1150, air: 1150 },
  reconTank: { ground: 1000, lowAlt: 1100, highAlt: 1100, air: 1100 },
  drone: { ground: 1500, lowAlt: 1500, highAlt: 1500, air: 1500 },
  rotorDrone: { ground: 1100, lowAlt: 1100, highAlt: 1100, air: 1100 },
  airDefense: { ground: 700, lowAlt: 1600, highAlt: 2250, air: 2250, radarLowAlt: 2100, radarHighAlt: 4000 },
  shorad: { ground: 800, lowAlt: 1400, highAlt: 1600, air: 1600, radarLowAlt: 1850, radarHighAlt: 2600 },
  jet: { ground: 700, lowAlt: 1650, highAlt: 3600, air: 3600 },
  attackJet: { ground: 800, lowAlt: 1400, highAlt: 2500, air: 2500 },
  bomber: { ground: 650, lowAlt: 1300, highAlt: 2400, air: 2400 },
  transportPlane: { ground: 600, lowAlt: 1200, highAlt: 2200, air: 2200 },
  helicopter: { ground: 700, lowAlt: 1000, highAlt: 1000, air: 1000 },
  attackHeli: { ground: 950, lowAlt: 1300, highAlt: 1300, air: 1300 },
  heavyTransportHeli: { ground: 700, lowAlt: 1000, highAlt: 1000, air: 1000 },
  infantry: { ground: 600, lowAlt: 900, highAlt: 900, air: 900 },
  assaultInfantry: { ground: 650, lowAlt: 900, highAlt: 900, air: 900 },
  manpadsTeam: { ground: 700, lowAlt: 1500, highAlt: 1600, air: 1600 },
  atgmTeam: { ground: 800, lowAlt: 1000, highAlt: 1000, air: 1000 },
  tank: { ground: 750, lowAlt: 950, highAlt: 950, air: 950 },
  ifv: { ground: 800, lowAlt: 1000, highAlt: 1000, air: 1000 },
  atgmCarrier: { ground: 800, lowAlt: 1000, highAlt: 1000, air: 1000 },
  artillery: { ground: 600, lowAlt: 800, highAlt: 800, air: 800 },
  mlrs: { ground: 600, lowAlt: 800, highAlt: 800, air: 800 },
  mortar: { ground: 600, lowAlt: 800, highAlt: 800, air: 800 },
  tacticalMissile: { ground: 550, lowAlt: 800, highAlt: 800, air: 800 },
  transport: { ground: 600, lowAlt: 800, highAlt: 800, air: 800 },
  supply: { ground: 550, lowAlt: 800, highAlt: 800, air: 800 },
  other: { ground: 600, lowAlt: 850, highAlt: 850, air: 850 },
};

const DEFAULT_STEALTH: Record<string, number> = {
  sniperTeam: 3.4,
  reconFoot: 3.0,
  specOps: 2.7,
  infantry: 2.2,
  assaultInfantry: 2.1,
  manpadsTeam: 2.4,
  atgmTeam: 2.4,
  recon: 1.75,
  reconIfv: 1.4,
  reconTank: 1.25,
  atgmCarrier: 1.5,
  drone: 1.4,
  rotorDrone: 1.8,
  tank: 1.0,
  ifv: 1.1,
  airDefense: 1.0,
  shorad: 1.05,
  artillery: 1.0,
  mlrs: 0.95,
  mortar: 1.15,
  tacticalMissile: 0.9,
  transport: 1.05,
  supply: 1.0,
  helicopter: 0.95,
  attackHeli: 0.95,
  heavyTransportHeli: 0.85,
  jet: 0.85,
  attackJet: 0.85,
  bomber: 0.7,
  transportPlane: 0.65,
  other: 1.0,
};

export interface UnitVisibility {
  unitId: number;
  state: "spotted" | "firing_exposed" | "hidden";
  spotterId: number | null;
  distance: number | null;
  effectiveRange: number | null;
  inForest: boolean;
  inBuilding: boolean;
  firedRecently: boolean;
}

function opticsDamageScale(u: SceneUnit, t: number): number {
  if (!u.status?.components.length) return 1;
  // components = [time, Targeting, Loading, Optics, Mobility]
  const lvl = statusAt(u.status, u.foot, t).components?.[3] ?? 0;
  return lvl === 2 ? 0.45 : lvl === 1 ? 0.7 : 1;
}

function isHeliUnit(u: SceneUnit): boolean {
  return u.kind === "helicopter"
    || u.model === "helicopter"
    || u.model === "attackHeli"
    || u.model === "heavyTransportHeli"
    || u.model === "rotorDrone";
}

function opticsOf(u: SceneUnit, catalog?: VisibilityCatalog): UnitOpticsSpec {
  const fromCatalog = catalog?.optics?.get(u.unit);
  if (fromCatalog) return fromCatalog;
  const spec = unitSpecById(u.unit);
  if (spec) {
    const lowAlt = worldUnitsFromMeters(spec.opticsLowAlt);
    const highAlt = worldUnitsFromMeters(spec.opticsHighAlt);
    return {
      ground: worldUnitsFromMeters(spec.opticsGround),
      lowAlt,
      highAlt,
      air: Math.max(lowAlt, highAlt),
      radarLowAlt: spec.radarLowAlt > 0 ? worldUnitsFromMeters(spec.radarLowAlt) : 0,
      radarHighAlt: spec.radarHighAlt > 0 ? worldUnitsFromMeters(spec.radarHighAlt) : 0,
    };
  }
  return DEFAULT_OPTICS[u.model as ModelKind] ?? DEFAULT_OPTICS.other;
}

function stealthOf(u: SceneUnit, catalog?: VisibilityCatalog): number {
  const fromCatalog = catalog?.stealth?.get(u.unit);
  if (fromCatalog !== undefined && fromCatalog > 0) return fromCatalog;
  const spec = unitSpecById(u.unit);
  if (spec && spec.stealth > 0) return spec.stealth;
  return DEFAULT_STEALTH[u.model as ModelKind] ?? 1.0;
}

/**
 * 闭式积分《Broken Arrow》FowOfWarConfig 森林单步光学消耗：
 * 游戏按 1 wu 步进累加 `max(1, k * multiplay + opacity)`；用精确原函数避免粗步长右端点过估。
 */
export function forestOpticalIntegral(depthWu: number): number {
  if (depthWu <= 0) return 0;
  const m = FOW_CONFIG.forest.multiplay;
  const c = FOW_CONFIG.forest.opacity;
  if (m <= 0) return depthWu * Math.max(1, c);
  const x0 = Math.max(0, (1 - c) / m); // 实时配置: (1 - (-15)) / 0.75 = 21.333 wu
  if (depthWu <= x0) return depthWu;
  const over = depthWu - x0;
  return depthWu + 0.5 * m * over * over;
}

/**
 * 复现《Broken Arrow》FogOfWarFilter.FilterCore 真实 3D 射线通视判定：
 * - 沿观察者 3D 眼点到目标 3D 坐标逐段步进，建筑屋顶/山脊高于射线即硬截断；
 * - 仅当射线离地净空 `rayY - ground <= 15 wu`（FowOfWarConfig.forest.heightWu）且距离超出 45 wu 时累加森林光学消耗：
 *   用精确闭式积分 `forestOpticalIntegral` 对齐游戏 1 wu 步进（前 ~21 wu 林缘近似透明，深林按二次方迅速耗尽视距）；
 * - 低飞直升机射线平贴树冠会触发林地消耗并受建筑遮挡，高飞直升机/无人机大俯角越过中途林地，仅在末段穿树冠。
 */
export function hasLineOfSight(
  terrain: VisibilityTerrain,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  airbornePair: boolean,
  rules: VisibilityRules = DEFAULT_VISIBILITY_RULES,
  maxOpticalBudgetWu?: number,
): boolean {
  const dx = bx - ax, dz = bz - az;
  const horiz = Math.hypot(dx, dz);
  if (horiz <= FOW_CONFIG.minDetectionDistWu) return true;
  const stepTarget = Math.min(rules.losStepMeters, 22);
  const steps = Math.max(2, Math.min(110, Math.ceil(horiz / stepTarget)));
  const stepLen = horiz / steps;
  const canopyH = FOW_CONFIG.forest.heightWu;
  let forestDepth = 0;
  let opticalCost = 0;

  for (let i = 1; i < steps; i++) {
    const k = i / steps;
    const x = ax + dx * k;
    const z = az + dz * k;
    const rayY = ay + (by - ay) * k;
    const ground = terrain.height(x, z);
    const blockY = terrain.occluderHeight ? Math.max(ground, terrain.occluderHeight(x, z)) : ground;
    // 室内出发前 24 wu 豁免自身建筑碰撞
    if (blockY > rayY + 1.2 && !(i * stepLen < 24 && blockY - ground > 2)) return false;

    let stepCost = stepLen;
    if (terrain.forestAt && rayY - ground <= canopyH) {
      const f = terrain.forestAt(x, z);
      if (f > 0.32) {
        const prevDepth = forestDepth;
        const added = stepLen * f;
        forestDepth += added;
        const forestCost = forestOpticalIntegral(forestDepth) - forestOpticalIntegral(prevDepth);
        stepCost = stepLen * (1 - f) + forestCost;
        if (!maxOpticalBudgetWu && !airbornePair && forestDepth >= rules.forestLosBlockMeters) return false;
      }
    }
    opticalCost += stepCost;
    if (maxOpticalBudgetWu !== undefined && opticalCost > maxOpticalBudgetWu) return false;
  }
  return true;
}

/** 估算 `observerTeam` 在 `t` 时刻能看到哪些敌方单位（返回所有存活敌方单位的可见状态）。 */
export function estimateTeamVisibility(
  scene: ReplayScene,
  terrain: VisibilityTerrain,
  observerTeam: TeamSide,
  t: number,
  catalog?: VisibilityCatalog,
  rules: VisibilityRules = DEFAULT_VISIBILITY_RULES,
): Map<number, UnitVisibility> {
  const teamOfPlayer = new Map<number, TeamSide>(scene.players.map(p => [p.id, p.team]));
  const recentlyFired = new Set<number>();
  const startIdx = lowerBound(scene.shots, t - rules.firingExposureSec, s => s.t);
  for (let i = startIdx; i < scene.shots.length && scene.shots[i].t <= t; i++) {
    recentlyFired.add(scene.shots[i].shooter);
  }
  for (const m of scene.missiles) {
    if (m.born > t) break;
    if (m.source != null && t - m.born <= rules.firingExposureSec) recentlyFired.add(m.source);
  }

  interface LiveUnit {
    unit: SceneUnit;
    x: number; y: number; z: number;
    agl: number;
    optics: UnitOpticsSpec;
    opticsScale: number;
    radarActive: boolean;
    isHighAltPlane: boolean;
    forest: number;
    inBuilding: boolean;
  }

  const observers: LiveUnit[] = [];
  const enemies: LiveUnit[] = [];
  const p = { x: 0, y: 0, z: 0 };
  const highAltBorder = FOW_CONFIG.planeLowAltWu + 0.4 * (FOW_CONFIG.planeHighAltWu - FOW_CONFIG.planeLowAltWu);
  const assumeRadar = rules.assumeRadarWhenMissing ?? true;

  for (const u of scene.units) {
    const team = teamOfPlayer.get(u.player);
    if (!team) continue;
    const { phase } = unitPhase(u, t);
    if (phase !== "alive") continue;
    if (!sampleTrack(u.track, t, p)) continue;
    const ground = terrain.height(p.x, p.z);
    const bTop = u.foot && terrain.buildingTop ? terrain.buildingTop(p.x, p.y, p.z) : null;
    const inBuilding = bTop !== null || (u.foot && !!terrain.inBuilding?.(p.x, p.y, p.z));
    // 空中单位保留真实离地高度 AGL（低飞直升机 ~15-22 wu、高飞 ~40-58 wu、高空战机 ~400 wu），不强行抬高
    const y = u.air
      ? Math.max(p.y, ground + 6)
      : bTop !== null
        ? Math.max(ground + 5, bTop + 1.5)
        : ground + (u.foot ? (inBuilding ? 7 : 1.8) : 2.6);
    const agl = Math.max(0, y - ground);
    const forest = !u.air && terrain.forestAt ? terrain.forestAt(p.x, p.z) : 0;
    const optics = opticsOf(u, catalog);
    const hasRadarHw = ((optics.radarLowAlt ?? 0) > 0 || (optics.radarHighAlt ?? 0) > 0) || (u.radar?.length ?? 0) > 0;
    const radarActive = isRadarActiveAt(u, hasRadarHw, t, scene.hasRadarTelemetry, assumeRadar);
    const isHighAltPlane = u.air && !isHeliUnit(u) && agl >= highAltBorder;
    const live: LiveUnit = {
      unit: u, x: p.x, y, z: p.z, agl, optics, opticsScale: opticsDamageScale(u, t), radarActive, isHighAltPlane, forest, inBuilding,
    };
    if (team === observerTeam) observers.push(live);
    else enemies.push(live);
  }

  const result = new Map<number, UnitVisibility>();
  for (const target of enemies) {
    const firedRecently = recentlyFired.has(target.unit.id);
    const inForest = target.forest > 0.35;
    let stealth = stealthOf(target.unit, catalog);
    if (!target.unit.air) {
      let cover = 1.0;
      if (inForest) cover = Math.max(cover, rules.forestStealthBonus);
      if (target.inBuilding) cover = Math.max(cover, rules.buildingStealthBonus);
      stealth *= cover;
    }
    if (firedRecently) stealth = Math.max(0.32, stealth * rules.firingStealthFactor);

    let spotterId: number | null = null;
    let bestDist = Infinity;
    let bestRange = 0;

    // 精确复现 FogOfWarUnit_main.cs L755–774 与 AltitudeSystem：
    // - 直升机目标恒用 LowAlt；固定翼目标若自身高飞或观察者为高空战机则用 HighAlt；
    // - 防空雷达关闭时仅用被动光学（radarLowAlt / radarHighAlt 不生效）；开启时仅加成低/高空光学，对地光学不变。
    const targetIsHeli = isHeliUnit(target.unit);
    const isTargetHighAlt = target.unit.air && !targetIsHeli && target.agl >= highAltBorder;

    for (const obs of observers) {
      let baseOptics: number;
      if (!target.unit.air) {
        baseOptics = obs.optics.ground;
      } else if (!targetIsHeli && (isTargetHighAlt || obs.isHighAltPlane)) {
        const passive = obs.optics.highAlt ?? obs.optics.air;
        baseOptics = obs.radarActive ? Math.max(passive, obs.optics.radarHighAlt ?? 0) : passive;
      } else {
        const passive = obs.optics.lowAlt ?? obs.optics.air;
        baseOptics = obs.radarActive ? Math.max(passive, obs.optics.radarLowAlt ?? 0) : passive;
      }
      baseOptics *= obs.opticsScale;
      if (baseOptics <= 0) continue;
      const effectiveRange = baseOptics / Math.max(0.32, stealth);
      const dist = Math.hypot(target.x - obs.x, target.z - obs.z);
      if (dist > effectiveRange || dist >= bestDist) continue;
      // 贴脸最小强制发现距离（FowOfWarConfig.MinimumDetectionDistance = 45 wu = 90 UI m）
      const airbornePair = obs.unit.air || target.unit.air;
      if (dist <= FOW_CONFIG.minDetectionDistWu || hasLineOfSight(terrain, obs.x, obs.y, obs.z, target.x, target.y, target.z, airbornePair, rules, effectiveRange)) {
        spotterId = obs.unit.id;
        bestDist = dist;
        bestRange = effectiveRange;
      }
    }

    result.set(target.unit.id, {
      unitId: target.unit.id,
      state: spotterId === null ? "hidden" : firedRecently ? "firing_exposed" : "spotted",
      spotterId,
      distance: spotterId === null ? null : Math.round(bestDist),
      effectiveRange: spotterId === null ? null : Math.round(bestRange),
      inForest,
      inBuilding: target.inBuilding,
      firedRecently,
    });
  }
  return result;
}

export interface VisionAnomaly {
  id: string;
  t: number;
  shooterId: number;
  shooterName: string;
  shooterPlayerId: number;
  shooterPlayerName: string;
  shooterTeam: TeamSide;
  targetId: number;
  targetName: string;
  targetPos: [number, number];
  shooterPos: [number, number];
  ammoKind: "direct" | "missile" | "indirect" | "bomb";
  distanceM: number;
  nearestFriendlyDistM: number;
  cameraNearTarget: boolean | null;
  confidence: "high" | "medium";
  summary: string;
}

export interface VisionAuditReport {
  scannedEvents: number;
  anomalies: VisionAnomaly[];
  byPlayer: { playerId: number; playerName: string; team: TeamSide; highCount: number; totalCount: number }[];
  disclaimer: string;
}

/**
 * 反外挂 / 视野外开火异常扫描器：
 * 检出针对估算战争迷雾中未点亮目标的远程锁定、导弹发射或高精度盲炮打击，供结合 3D 阵营视野叠加层人工复核。
 */
export function detectVisionAnomalies(
  scene: ReplayScene,
  terrain: VisibilityTerrain,
  options: { catalog?: VisibilityCatalog; rules?: VisibilityRules; maxAnomalies?: number } = {},
): VisionAuditReport {
  const teamOfPlayer = new Map<number, TeamSide>(scene.players.map(p => [p.id, p.team]));
  const playerName = new Map<number, string>(scene.players.map(p => [p.id, p.name || `玩家 #${p.id}`]));
  const camByPlayer = new Map(scene.cameras.map(c => [c.player, c.track]));
  const rules = options.rules ?? DEFAULT_VISIBILITY_RULES;
  const maxAnomalies = options.maxAnomalies ?? 45;

  const visCache = new Map<string, Map<number, UnitVisibility>>();
  const getVis = (team: TeamSide, t: number) => {
    const bucket = Math.round(t / 2) * 2;
    const key = `${team}:${bucket}`;
    let map = visCache.get(key);
    if (!map) {
      map = estimateTeamVisibility(scene, terrain, team, t, options.catalog, rules);
      visCache.set(key, map);
    }
    return map;
  };

  const pShooter = { x: 0, y: 0, z: 0 };
  const pTarget = { x: 0, y: 0, z: 0 };
  const pCam = { x: 0, y: 0, z: 0 };
  const pUnit = { x: 0, y: 0, z: 0 };
  const dedupe = new Set<string>();
  const anomalies: VisionAnomaly[] = [];
  let scannedEvents = 0;

  const nearestFriendlyDist = (team: TeamSide, tx: number, tz: number, t: number) => {
    let best = Infinity;
    for (const u of scene.units) {
      if (teamOfPlayer.get(u.player) !== team) continue;
      if (unitPhase(u, t).phase !== "alive" || !sampleTrack(u.track, t, pUnit)) continue;
      const d = Math.hypot(pUnit.x - tx, pUnit.z - tz);
      if (d < best) best = d;
    }
    return Number.isFinite(best) ? Math.round(best) : 9999;
  };

  const checkCameraNear = (playerId: number, tx: number, tz: number, t: number): boolean | null => {
    const track = camByPlayer.get(playerId);
    if (!track || track.length < 4) return null;
    for (const dt of [-2, 0, 2]) {
      if (sampleTrack(track, t + dt, pCam) && Math.hypot(pCam.x - tx, pCam.z - tz) <= 1300) {
        return true;
      }
    }
    return false;
  };

  const inspectEngagement = (
    t: number,
    shooterId: number,
    targetId: number,
    ammoKind: VisionAnomaly["ammoKind"],
    explicitPoint: { x: number; z: number } | null,
  ) => {
    scannedEvents++;
    const shooter = scene.byId.get(shooterId);
    const target = scene.byId.get(targetId);
    if (!shooter || !target) return;
    const sTeam = teamOfPlayer.get(shooter.player);
    const tTeam = teamOfPlayer.get(target.player);
    if (!sTeam || !tTeam || sTeam === tTeam) return;
    if (unitPhase(target, t).phase !== "alive") return;
    if (!sampleTrack(shooter.track, t, pShooter) || !sampleTrack(target.track, t, pTarget)) return;

    const dKey = `${shooterId}:${targetId}:${Math.floor(t / 12)}`;
    if (dedupe.has(dKey)) return;

    const vis = getVis(sTeam, t).get(targetId);
    if (!vis || vis.state !== "hidden") return;
    const recentShotIdx = lowerBound(scene.shots, t - 10, s => s.t);
    for (let i = recentShotIdx; i < scene.shots.length && scene.shots[i].t <= t; i++) {
      if (scene.shots[i].shooter === targetId) return;
    }

    const tx = explicitPoint?.x ?? pTarget.x;
    const tz = explicitPoint?.z ?? pTarget.z;
    const distM = Math.round(Math.hypot(tx - pShooter.x, tz - pShooter.z));
    if (distM < 900) return;

    const nearestFriend = nearestFriendlyDist(sTeam, pTarget.x, pTarget.z, t);
    if (nearestFriend < 850) return;

    dedupe.add(dKey);
    const camNear = checkCameraNear(shooter.player, pTarget.x, pTarget.z, t);
    const confidence: "high" | "medium" =
      ((ammoKind === "direct" || ammoKind === "missile") && nearestFriend >= 1450)
      || (camNear === true && nearestFriend >= 1600)
        ? "high"
        : "medium";

    const kindText = ammoKind === "missile" ? "导弹锁定" : ammoKind === "bomb" ? "航弹打击" : ammoKind === "indirect" ? "间瞄落点" : "直瞄开火";
    anomalies.push({
      id: `va_${Math.round(t)}_${shooterId}_${targetId}`,
      t,
      shooterId,
      shooterName: shooter.name,
      shooterPlayerId: shooter.player,
      shooterPlayerName: playerName.get(shooter.player) ?? `#${shooter.player}`,
      shooterTeam: sTeam,
      targetId,
      targetName: target.name,
      targetPos: [Math.round(pTarget.x), Math.round(pTarget.z)],
      shooterPos: [Math.round(pShooter.x), Math.round(pShooter.z)],
      ammoKind,
      distanceM: distM,
      nearestFriendlyDistM: nearestFriend,
      cameraNearTarget: camNear,
      confidence,
      summary: `${shooter.name} ${kindText}未点亮目标 ${target.name}（射距 ${distM}m，最近友军 ${nearestFriend}m${camNear ? "，镜头正盯目标区" : ""}）`,
    });
  };

  for (const m of scene.missiles) {
    if (!m.source || !m.target) continue;
    const ammo = scene.ammo.get(m.ammo);
    const kind: VisionAnomaly["ammoKind"] = ammo?.kind === "bomb" ? "bomb" : "missile";
    inspectEngagement(m.born, m.source, m.target, kind, null);
  }
  for (const s of scene.shots) {
    const ammo = scene.ammo.get(s.ammo);
    if (!ammo || ammo.kind === "bullet") continue;
    if (s.target) {
      const kind: VisionAnomaly["ammoKind"] = ammo.kind === "indirect" ? "indirect" : ammo.kind === "bomb" ? "bomb" : "direct";
      inspectEngagement(s.t, s.shooter, s.target, kind, s.point);
    } else if (s.point && (ammo.kind === "indirect" || ammo.kind === "bomb")) {
      const shooter = scene.byId.get(s.shooter);
      const sTeam = shooter ? teamOfPlayer.get(shooter.player) : undefined;
      if (!shooter || !sTeam) continue;
      for (const u of scene.units) {
        if (teamOfPlayer.get(u.player) === sTeam || (u.cost ?? 0) < 120) continue;
        if (unitPhase(u, s.t).phase !== "alive" || !sampleTrack(u.track, s.t, pTarget)) continue;
        if (Math.hypot(pTarget.x - s.point.x, pTarget.z - s.point.z) <= 65) {
          inspectEngagement(s.t, s.shooter, u.id, ammo.kind === "bomb" ? "bomb" : "indirect", s.point);
          break;
        }
      }
    }
  }

  anomalies.sort((a, b) => (a.confidence === b.confidence ? b.nearestFriendlyDistM - a.nearestFriendlyDistM : a.confidence === "high" ? -1 : 1) || a.t - b.t);

  const playerAgg = new Map<number, { playerId: number; playerName: string; team: TeamSide; highCount: number; totalCount: number }>();
  for (const a of anomalies) {
    let row = playerAgg.get(a.shooterPlayerId);
    if (!row) {
      row = { playerId: a.shooterPlayerId, playerName: a.shooterPlayerName, team: a.shooterTeam, highCount: 0, totalCount: 0 };
      playerAgg.set(a.shooterPlayerId, row);
    }
    row.totalCount++;
    if (a.confidence === "high") row.highCount++;
  }
  const byPlayer = [...playerAgg.values()].sort((a, b) => b.highCount - a.highCount || b.totalCount - a.totalCount);

  return {
    scannedEvents,
    anomalies: anomalies.slice(0, maxAnomalies),
    byPlayer,
    disclaimer: "基于 30m 地形高程、3m 林地与默认光学参数估测，可能包含经验盲炮预判、反炮兵推算或边界视野误差；请开启 3D 阵营视野叠加层并结合镜头轨迹人工复核，勿单凭自动标记定性外挂。",
  };
}
