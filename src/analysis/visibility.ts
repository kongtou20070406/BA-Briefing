// 规则驱动的战争迷雾 / 通视（LOS）估计器（v0，待后续对照真实游戏点亮录像校准）。
// 结合地形高度网格、3m 林地掩体、单位光学/隐蔽先验及开火暴露规则，估算某一方在 t 时刻可见的敌方单位。

import { lowerBound, sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "../replay/scene";
import type { ModelKind } from "../replay/models";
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
  sniperTeam: { ground: 2400, air: 2800 },
  reconFoot: { ground: 2200, air: 2800 },
  specOps: { ground: 1950, air: 2600 },
  recon: { ground: 2250, air: 3000 },
  reconIfv: { ground: 2100, air: 2800 },
  reconTank: { ground: 1950, air: 2600 },
  drone: { ground: 3000, air: 4000 },
  rotorDrone: { ground: 2200, air: 2800 },
  airDefense: { ground: 1350, air: 5500 },
  shorad: { ground: 1450, air: 4200 },
  // 战斗机/轰炸机主攻对空高空探测，对地隐蔽目标的真实光学搜索能力远低于专用侦察无人机
  jet: { ground: 1350, air: 6500 },
  attackJet: { ground: 1650, air: 4500 },
  bomber: { ground: 1200, air: 4500 },
  transportPlane: { ground: 1100, air: 3000 },
  helicopter: { ground: 1550, air: 2800 },
  attackHeli: { ground: 1850, air: 3200 },
  heavyTransportHeli: { ground: 1400, air: 2600 },
  infantry: { ground: 1250, air: 2200 },
  assaultInfantry: { ground: 1300, air: 2200 },
  manpadsTeam: { ground: 1450, air: 4000 },
  atgmTeam: { ground: 1550, air: 2200 },
  tank: { ground: 1450, air: 2200 },
  ifv: { ground: 1550, air: 2400 },
  atgmCarrier: { ground: 1600, air: 2200 },
  artillery: { ground: 1050, air: 1800 },
  mlrs: { ground: 1050, air: 1800 },
  mortar: { ground: 1050, air: 1800 },
  tacticalMissile: { ground: 1000, air: 1800 },
  transport: { ground: 1100, air: 1800 },
  supply: { ground: 950, air: 1600 },
  other: { ground: 1100, air: 1800 },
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

function opticsOf(u: SceneUnit, catalog?: VisibilityCatalog): UnitOpticsSpec {
  return catalog?.optics?.get(u.unit) ?? DEFAULT_OPTICS[u.model as ModelKind] ?? DEFAULT_OPTICS.other;
}

function stealthOf(u: SceneUnit, catalog?: VisibilityCatalog): number {
  const fromCatalog = catalog?.stealth?.get(u.unit);
  if (fromCatalog !== undefined && fromCatalog > 0) return fromCatalog;
  return DEFAULT_STEALTH[u.model as ModelKind] ?? 1.0;
}

/** 检查两点之间的地形、建筑与林地通视（空中观察者或空中目标不受地表林带横向深度阻挡，但仍受地形山脊与高楼遮蔽）。 */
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
  const steps = Math.max(2, Math.min(80, Math.ceil(horiz / rules.losStepMeters)));
  let forestDepth = 0;
  const stepLen = horiz / steps;
  for (let i = 1; i < steps; i++) {
    const k = i / steps;
    const x = ax + dx * k;
    const z = az + dz * k;
    const rayY = ay + (by - ay) * k;
    const ground = terrain.height(x, z);
    const blockY = terrain.occluderHeight ? Math.max(ground, terrain.occluderHeight(x, z)) : ground;
    if (blockY > rayY + 1.5) return false;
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
    const bTop = u.foot && terrain.buildingTop ? terrain.buildingTop(p.x, p.y, p.z) : null;
    const inBuilding = bTop !== null || (u.foot && !!terrain.inBuilding?.(p.x, p.y, p.z));
    const y = u.air
      ? Math.max(p.y, ground + 15)
      : bTop !== null
        ? Math.max(ground + 6, bTop + 1.5)
        : ground + (u.foot ? (inBuilding ? 8 : 1.8) : 2.8);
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
