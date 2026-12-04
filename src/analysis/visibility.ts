// 规则驱动的战争迷雾 / 通视（LOS）估计器（v0，待后续对照真实游戏点亮录像校准）。
// 结合地形高度网格、3m 林地掩体、单位光学/隐蔽先验及开火暴露规则，估算某一方在 t 时刻可见的敌方单位。

import { lowerBound, sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "../replay/scene";
import type { ModelKind } from "../replay/models";
import type { TeamSide } from "./schema";

export interface VisibilityTerrain {
  height(x: number, z: number): number;
  forestAt?(x: number, z: number): number;
  inBuilding?(x: number, y: number, z: number): boolean;
}

export interface UnitOpticsSpec {
  /** 对地基础视距（米，针对隐蔽度 1.0 的目标） */
  ground: number;
  /** 对空基础视距（米） */
  air: number;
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
}

export const DEFAULT_VISIBILITY_RULES: VisibilityRules = {
  firingExposureSec: 6,
  firingStealthFactor: 0.45,
  forestStealthBonus: 1.75,
  buildingStealthBonus: 1.85,
  forestLosBlockMeters: 160,
  losStepMeters: 45,
};

/** 按模型类别给出的默认光学与隐蔽先验（无精确单位表时兜底，后续可逐型号校准）。 */
const DEFAULT_OPTICS: Record<string, UnitOpticsSpec> = {
  reconFoot: { ground: 2400, air: 3200 },
  recon: { ground: 2400, air: 3200 },
  reconIfv: { ground: 2300, air: 3000 },
  reconTank: { ground: 2200, air: 2800 },
  drone: { ground: 3600, air: 4200 },
  rotorDrone: { ground: 2600, air: 3000 },
  airDefense: { ground: 1400, air: 5500 },
  shorad: { ground: 1500, air: 4200 },
  jet: { ground: 2200, air: 6500 },
  bomber: { ground: 2000, air: 4500 },
  helicopter: { ground: 1800, air: 3200 },
  attackHeli: { ground: 2000, air: 3400 },
  infantry: { ground: 1400, air: 2400 },
  tank: { ground: 1600, air: 2400 },
  ifv: { ground: 1700, air: 2600 },
  atgmCarrier: { ground: 1750, air: 2400 },
  artillery: { ground: 1200, air: 2000 },
  mlrs: { ground: 1200, air: 2000 },
  mortar: { ground: 1200, air: 2000 },
  transport: { ground: 1300, air: 2000 },
  supply: { ground: 1100, air: 1800 },
  other: { ground: 1200, air: 2000 },
};

const DEFAULT_STEALTH: Record<string, number> = {
  reconFoot: 3.0,
  infantry: 2.2,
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
  transport: 1.05,
  supply: 1.0,
  helicopter: 0.95,
  attackHeli: 0.95,
  jet: 0.85,
  bomber: 0.7,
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

function opticsOf(u: SceneUnit, catalog?: VisibilityCatalog): UnitOpticsSpec {
  return catalog?.optics?.get(u.unit) ?? DEFAULT_OPTICS[u.model as ModelKind] ?? DEFAULT_OPTICS.other;
}

function stealthOf(u: SceneUnit, catalog?: VisibilityCatalog): number {
  const fromCatalog = catalog?.stealth?.get(u.unit);
  if (fromCatalog !== undefined && fromCatalog > 0) return fromCatalog;
  return DEFAULT_STEALTH[u.model as ModelKind] ?? 1.0;
}

/** 检查两点之间的地形与林地通视（空中观察者或空中目标不受地表林带深度阻挡）。 */
export function hasLineOfSight(
  terrain: VisibilityTerrain,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  airbornePair: boolean,
  rules: VisibilityRules = DEFAULT_VISIBILITY_RULES,
): boolean {
  const dx = bx - ax, dz = bz - az;
  const horiz = Math.hypot(dx, dz);
  if (horiz < 25) return true;
  const steps = Math.max(2, Math.min(64, Math.ceil(horiz / rules.losStepMeters)));
  let forestDepth = 0;
  const stepLen = horiz / steps;
  for (let i = 1; i < steps; i++) {
    const k = i / steps;
    const x = ax + dx * k;
    const z = az + dz * k;
    const rayY = ay + (by - ay) * k;
    const ground = terrain.height(x, z);
    if (ground > rayY + 1.5) return false;
    if (!airbornePair && terrain.forestAt && rayY - ground < 14) {
      const f = terrain.forestAt(x, z);
      if (f > 0.35) {
        forestDepth += stepLen * f;
        if (forestDepth >= rules.forestLosBlockMeters) return false;
      }
    }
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
    optics: UnitOpticsSpec;
    forest: number;
    inBuilding: boolean;
  }

  const observers: LiveUnit[] = [];
  const enemies: LiveUnit[] = [];
  const p = { x: 0, y: 0, z: 0 };

  for (const u of scene.units) {
    const team = teamOfPlayer.get(u.player);
    if (!team) continue;
    const { phase } = unitPhase(u, t);
    if (phase !== "alive") continue;
    if (!sampleTrack(u.track, t, p)) continue;
    const ground = terrain.height(p.x, p.z);
    const inBuilding = u.foot && !!terrain.inBuilding?.(p.x, p.y, p.z);
    const y = u.air ? Math.max(p.y, ground + 15) : ground + (u.foot ? (inBuilding ? 6 : 1.8) : 2.8);
    const forest = !u.air && terrain.forestAt ? terrain.forestAt(p.x, p.z) : 0;
    const live: LiveUnit = { unit: u, x: p.x, y, z: p.z, optics: opticsOf(u, catalog), forest, inBuilding };
    if (team === observerTeam) observers.push(live);
    else enemies.push(live);
  }

  const result = new Map<number, UnitVisibility>();
  for (const target of enemies) {
    const firedRecently = recentlyFired.has(target.unit.id);
    const inForest = target.forest > 0.35;
    let stealth = stealthOf(target.unit, catalog);
    if (!target.unit.air) {
      if (inForest) stealth *= rules.forestStealthBonus;
      if (target.inBuilding) stealth *= rules.buildingStealthBonus;
    }
    if (firedRecently) stealth = Math.max(0.55, stealth * rules.firingStealthFactor);

    let spotterId: number | null = null;
    let bestDist = Infinity;
    let bestRange = 0;

    for (const obs of observers) {
      const baseOptics = target.unit.air ? obs.optics.air : obs.optics.ground;
      const effectiveRange = baseOptics / Math.max(0.5, stealth);
      const dist = Math.hypot(target.x - obs.x, target.z - obs.z);
      if (dist > effectiveRange || dist >= bestDist) continue;
      // 极近距离（<120m）默认短兵相接可见；其余需检查地形与林地通视
      const airbornePair = obs.unit.air || target.unit.air;
      if (dist < 120 || hasLineOfSight(terrain, obs.x, obs.y, obs.z, target.x, target.y, target.z, airbornePair, rules)) {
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
