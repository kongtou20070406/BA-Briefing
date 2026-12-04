// Agent Loop 工具集与单玩家视角（POV）观测/动作样本生成器。
// 设计目标：
// 1. 给未来 AI 复盘代理提供按需下钻工具（先看摘要 -> 查局部时段 -> 追单单位 -> 查视野 -> 飞镜头验证），而非硬塞 9MB 原始 JSON。
// 2. 模拟指定玩家的局部可观测视角（严格过滤未点亮敌军，维护最后目击记忆），用于单方视角学习与离线决策评测。

import { analyzeScene } from "./analyzer";
import type { BriefingBundle, ReplayControlBridge, ReplayJumpTarget, TacticalEventType, TeamSide } from "./schema";
import {
  DEFAULT_VISIBILITY_RULES,
  estimateTeamVisibility,
  type VisibilityCatalog,
  type VisibilityRules,
  type VisibilityTerrain,
} from "./visibility";
import { sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "../replay/scene";
import { statusAt } from "../replay/unit-status";

const r1 = (n: number) => Math.round(n * 10) / 10;

export interface AgentToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 兼容 OpenAI / Gemini / Anthropic Function Calling 的声明式工具表。 */
export const REPLAY_AGENT_TOOL_SCHEMAS: readonly AgentToolSchema[] = [
  {
    name: "get_match_overview",
    description: "获取本场对局的宏观战报摘要（地图、阵营战损、玩家专精与战损、热区、每分钟走势，不含冗长明细）。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "query_events",
    description: "按时间窗口、事件类型、阵营、目标区或重要度筛选关键战局事件，支持逐步下钻。",
    parameters: {
      type: "object",
      properties: {
        tStart: { type: "number" },
        tEnd: { type: "number" },
        types: { type: "array", items: { type: "string" } },
        team: { type: "string", enum: ["alpha", "bravo"] },
        zoneName: { type: "string" },
        minImportance: { type: "integer", minimum: 1, maximum: 3 },
        limit: { type: "integer", minimum: 1, maximum: 80 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "inspect_time_slice",
    description: "查看指定时刻 t（及可选圆形区域）的战场态势；指定 playerId 时严格按该玩家视角（含估计战争迷雾）返回可见信息。",
    parameters: {
      type: "object",
      properties: {
        t: { type: "number" },
        playerId: { type: "integer" },
        x: { type: "number" },
        z: { type: "number" },
        radius: { type: "number" },
      },
      required: ["t"],
      additionalProperties: false,
    },
  },
  {
    name: "trace_unit",
    description: "追踪单个单位实例的完整生命周期：型号、改装、造价、位置关键航点、开火/击杀、血量压制变化与阵亡原因。",
    parameters: {
      type: "object",
      properties: {
        unitId: { type: "integer" },
        tStart: { type: "number" },
        tEnd: { type: "number" },
        maxWaypoints: { type: "integer", minimum: 2, maximum: 40 },
      },
      required: ["unitId"],
      additionalProperties: false,
    },
  },
  {
    name: "check_visibility",
    description: "按当前规则视野模型（地形通视+林地隐蔽+开火暴露）估算指定阵营/玩家在 t 时刻能否发现目标敌方单位。",
    parameters: {
      type: "object",
      properties: {
        t: { type: "number" },
        observerTeam: { type: "string", enum: ["alpha", "bravo"] },
        observerPlayerId: { type: "integer" },
        targetUnitId: { type: "integer" },
      },
      required: ["t"],
      additionalProperties: false,
    },
  },
  {
    name: "focus_camera",
    description: "驱动 3D 回放查看器跳转到指定时间与坐标/单位，供人类复盘者直观核查论据。",
    parameters: {
      type: "object",
      properties: {
        t: { type: "number" },
        x: { type: "number" },
        z: { type: "number" },
        span: { type: "number" },
        unitId: { type: "integer" },
        pause: { type: "boolean" },
      },
      required: ["t"],
      additionalProperties: false,
    },
  },
];

export interface PovUnitSnapshot {
  id: number;
  name: string;
  kind: string;
  playerId: number;
  x: number;
  y: number;
  z: number;
  cost: number | null;
  hpRatio: number | null;
  stressLevel: number | null;
  inForest: boolean;
  inBuilding: boolean;
  air: boolean;
}

export interface SpottedEnemySnapshot extends PovUnitSnapshot {
  visibilityState: "spotted" | "firing_exposed";
  spotterId: number | null;
  distance: number | null;
}

export interface LastKnownEnemy {
  id: number;
  name: string;
  kind: string;
  lastSeenT: number;
  staleSec: number;
  x: number;
  z: number;
}

export interface PlayerActionDelta {
  windowStart: number;
  windowEnd: number;
  spawns: { unitId: number; name: string; kind: string; cost: number | null; t: number; x: number; z: number }[];
  moves: { unitId: number; name: string; from: [number, number]; to: [number, number]; distM: number }[];
  shotsFired: number;
  killsScored: number;
  unitsLost: number;
}

export interface PlayerPovFrame {
  t: number;
  playerId: number;
  team: TeamSide;
  /** 己方直接操控的在场单位 */
  ownUnits: PovUnitSnapshot[];
  /** 友方队友共享视野下的在场单位 */
  allyUnits: PovUnitSnapshot[];
  /** 严格经战争迷雾过滤后当前可见的敌军（未点亮敌军绝不泄露） */
  spottedEnemies: SpottedEnemySnapshot[];
  /** 历史曾目击但当前脱离视野的敌军记忆（供决策代理模拟人脑记忆） */
  lastKnownEnemies: LastKnownEnemy[];
  /** 当前目标区归属（全图公开信息） */
  zones: { uid: number; name: string; owner: TeamSide | null }[];
  /** 下一时间步 (t, t + stepSec] 内该玩家实际执行的宏观动作与结果，供离线学习/对比评测 */
  nextActionDelta?: PlayerActionDelta;
}

export interface PlayerPovEpisode {
  schemaVersion: "1.0-pov";
  visibilityModel: "estimated_los_v0";
  visibilityNote: string;
  matchId: number;
  clientVersion: string;
  mapName: string;
  duration: number;
  winner: TeamSide | null;
  playerId: number;
  playerName: string;
  team: TeamSide;
  stepSec: number;
  memoryDecaySec: number;
  frames: PlayerPovFrame[];
}

export interface PovExportOptions {
  stepSec?: number;
  memoryDecaySec?: number;
  tStart?: number;
  tEnd?: number;
  catalog?: VisibilityCatalog;
  rules?: VisibilityRules;
}

function makeUnitSnapshot(u: SceneUnit, t: number, terrain: VisibilityTerrain): PovUnitSnapshot | null {
  const p = { x: 0, y: 0, z: 0 };
  if (!sampleTrack(u.track, t, p)) return null;
  const ground = terrain.height(p.x, p.z);
  const inBuilding = u.foot && !!terrain.inBuilding?.(p.x, p.y, p.z);
  const inForest = !u.air && (terrain.forestAt?.(p.x, p.z) ?? 0) > 0.35;
  const st = u.status ? statusAt(u.status, u.foot, t) : undefined;
  const hpRatio = st?.health != null && st.maxHealth ? Math.round((st.health / st.maxHealth) * 100) / 100 : null;
  return {
    id: u.id,
    name: u.name,
    kind: u.kind,
    playerId: u.player,
    x: r1(p.x),
    y: r1(u.air ? p.y : ground),
    z: r1(p.z),
    cost: u.cost,
    hpRatio,
    stressLevel: st?.stressLevel ?? null,
    inForest,
    inBuilding,
    air: u.air,
  };
}

function zoneOwnersAt(scene: ReplayScene, t: number): { uid: number; name: string; owner: TeamSide | null }[] {
  const owners = new Map<number, TeamSide | null>();
  for (const c of scene.control) {
    if (c.t > t) break;
    owners.set(c.zone, c.owner);
  }
  if (scene.zones.length) {
    return scene.zones.map(z => ({ uid: z.uid, name: z.name, owner: owners.get(z.uid) ?? null }));
  }
  return [...owners.entries()].map(([uid, owner]) => ({ uid, name: `点位 #${uid}`, owner }));
}

function computePlayerActionDelta(scene: ReplayScene, playerId: number, t0: number, t1: number): PlayerActionDelta {
  const spawns: PlayerActionDelta["spawns"] = [];
  const moves: PlayerActionDelta["moves"] = [];
  let unitsLost = 0;
  const p0 = { x: 0, y: 0, z: 0 };
  const p1 = { x: 0, y: 0, z: 0 };

  for (const u of scene.units) {
    if (u.player !== playerId) continue;
    if (u.born > t0 && u.born <= t1 && sampleTrack(u.track, u.born, p0)) {
      spawns.push({ unitId: u.id, name: u.name, kind: u.kind, cost: u.cost, t: r1(u.born), x: r1(p0.x), z: r1(p0.z) });
    }
    if (u.death !== null && u.death > t0 && u.death <= t1) unitsLost++;
    if (unitPhase(u, t0).phase === "alive" && unitPhase(u, t1).phase === "alive"
      && sampleTrack(u.track, t0, p0) && sampleTrack(u.track, t1, p1)) {
      const dist = Math.hypot(p1.x - p0.x, p1.z - p0.z);
      if (dist >= 35) {
        moves.push({ unitId: u.id, name: u.name, from: [r1(p0.x), r1(p0.z)], to: [r1(p1.x), r1(p1.z)], distM: Math.round(dist) });
      }
    }
  }
  let shotsFired = 0;
  for (const s of scene.shots) {
    if (s.t > t1) break;
    if (s.t > t0 && scene.byId.get(s.shooter)?.player === playerId) shotsFired++;
  }
  let killsScored = 0;
  for (const [t, killerId] of scene.deaths) {
    if (t > t1) break;
    if (t > t0 && scene.byId.get(killerId)?.player === playerId) killsScored++;
  }
  moves.sort((a, b) => b.distM - a.distM);
  return { windowStart: r1(t0), windowEnd: r1(t1), spawns, moves: moves.slice(0, 12), shotsFired, killsScored, unitsLost };
}

/** 构造指定玩家在单个时刻 t 的局部可观测视角快照（严格过滤未点亮敌军）。 */
export function buildPlayerPovFrame(
  scene: ReplayScene,
  terrain: VisibilityTerrain,
  playerId: number,
  t: number,
  options: {
    catalog?: VisibilityCatalog;
    rules?: VisibilityRules;
    memory?: Map<number, { name: string; kind: string; t: number; x: number; z: number }>;
    memoryDecaySec?: number;
    nextWindowSec?: number;
  } = {},
): PlayerPovFrame {
  const player = scene.players.find(p => p.id === playerId);
  if (!player) throw new Error(`找不到玩家 #${playerId}`);
  const team = player.team;
  const teamOfPlayer = new Map<number, TeamSide>(scene.players.map(p => [p.id, p.team]));
  const vis = estimateTeamVisibility(scene, terrain, team, t, options.catalog, options.rules ?? DEFAULT_VISIBILITY_RULES);

  const ownUnits: PovUnitSnapshot[] = [];
  const allyUnits: PovUnitSnapshot[] = [];
  const spottedEnemies: SpottedEnemySnapshot[] = [];
  const spottedIds = new Set<number>();

  for (const u of scene.units) {
    if (unitPhase(u, t).phase !== "alive") continue;
    const uTeam = teamOfPlayer.get(u.player);
    if (!uTeam) continue;
    if (uTeam === team) {
      const snap = makeUnitSnapshot(u, t, terrain);
      if (!snap) continue;
      if (u.player === playerId) ownUnits.push(snap);
      else allyUnits.push(snap);
    } else {
      const v = vis.get(u.id);
      if (!v || v.state === "hidden") continue;
      const snap = makeUnitSnapshot(u, t, terrain);
      if (!snap) continue;
      spottedIds.add(u.id);
      spottedEnemies.push({
        ...snap,
        visibilityState: v.state,
        spotterId: v.spotterId,
        distance: v.distance,
      });
      options.memory?.set(u.id, { name: u.name, kind: u.kind, t, x: snap.x, z: snap.z });
    }
  }

  const lastKnownEnemies: LastKnownEnemy[] = [];
  const decay = options.memoryDecaySec ?? 90;
  if (options.memory) {
    for (const [id, rec] of [...options.memory.entries()]) {
      const u = scene.byId.get(id);
      if (spottedIds.has(id) || !u || (u.death !== null && u.death <= t) || t - rec.t > decay) {
        if (!u || (u.death !== null && u.death <= t) || t - rec.t > decay) options.memory.delete(id);
        continue;
      }
      lastKnownEnemies.push({
        id,
        name: rec.name,
        kind: rec.kind,
        lastSeenT: r1(rec.t),
        staleSec: r1(t - rec.t),
        x: rec.x,
        z: rec.z,
      });
    }
  }

  return {
    t: r1(t),
    playerId,
    team,
    ownUnits,
    allyUnits,
    spottedEnemies,
    lastKnownEnemies,
    zones: zoneOwnersAt(scene, t),
    ...(options.nextWindowSec && options.nextWindowSec > 0
      ? { nextActionDelta: computePlayerActionDelta(scene, playerId, t, Math.min(scene.duration, t + options.nextWindowSec)) }
      : {}),
  };
}

/** 导出指定玩家的整局单方视角（POV）观测-动作序列，供 AI 离线模仿学习或无透视决策评测。 */
export function exportPlayerPovEpisode(
  scene: ReplayScene,
  terrain: VisibilityTerrain,
  playerId: number,
  options: PovExportOptions = {},
): PlayerPovEpisode {
  const player = scene.players.find(p => p.id === playerId);
  if (!player) throw new Error(`找不到玩家 #${playerId}`);
  const stepSec = Math.max(5, options.stepSec ?? 15);
  const memoryDecaySec = options.memoryDecaySec ?? 90;
  const tStart = Math.max(0, options.tStart ?? 0);
  const tEnd = Math.min(scene.duration, options.tEnd ?? scene.duration);
  const memory = new Map<number, { name: string; kind: string; t: number; x: number; z: number }>();
  const frames: PlayerPovFrame[] = [];

  for (let t = tStart; t <= tEnd; t += stepSec) {
    frames.push(buildPlayerPovFrame(scene, terrain, playerId, t, {
      catalog: options.catalog,
      rules: options.rules,
      memory,
      memoryDecaySec,
      nextWindowSec: stepSec,
    }));
  }

  return {
    schemaVersion: "1.0-pov",
    visibilityModel: "estimated_los_v0",
    visibilityNote: "基于地形高程、3m 林地掩体、单位隐蔽/光学先验及开火暴露规则估测，未点亮敌军已严格剔除；后续可对照游戏实录点亮帧校准参数。",
    matchId: scene.match,
    clientVersion: scene.client || "unknown",
    mapName: scene.mapName || scene.map || "未知地图",
    duration: r1(scene.duration),
    winner: scene.winner,
    playerId,
    playerName: player.name || `玩家 #${playerId}`,
    team: player.team,
    stepSec,
    memoryDecaySec,
    frames,
  };
}

/** 给未来多步 Agent Loop 使用的统一只读查询 + 镜头联动工具箱。 */
export class ReplayAgentToolkit {
  private cachedBundle: BriefingBundle | null = null;

  constructor(
    private readonly scene: ReplayScene,
    private readonly terrain: VisibilityTerrain,
    private readonly options: {
      bridge?: ReplayControlBridge;
      catalog?: VisibilityCatalog;
      specNames?: ReadonlyMap<number, string>;
      rules?: VisibilityRules;
    } = {},
  ) {}

  get bundle(): BriefingBundle {
    return (this.cachedBundle ??= analyzeScene(this.scene, { specNames: this.options.specNames }));
  }

  getMatchOverview() {
    const b = this.bundle;
    return {
      schemaVersion: b.schemaVersion,
      meta: b.meta,
      teams: b.teams,
      players: b.players,
      hotspots: b.hotspots,
      eventCount: b.events.length,
      sliceCount: b.slices.length,
      visibility: b.visibility,
    };
  }

  queryEvents(args: {
    tStart?: number;
    tEnd?: number;
    types?: TacticalEventType[];
    team?: TeamSide;
    zoneName?: string;
    minImportance?: number;
    limit?: number;
  } = {}) {
    const typeSet = args.types?.length ? new Set(args.types) : null;
    const limit = Math.min(80, Math.max(1, args.limit ?? 25));
    const filtered = this.bundle.events.filter(ev => {
      if (args.tStart !== undefined && ev.t < args.tStart) return false;
      if (args.tEnd !== undefined && ev.t > args.tEnd) return false;
      if (typeSet && !typeSet.has(ev.type)) return false;
      if (args.team && ev.team !== args.team) return false;
      if (args.zoneName && ev.zoneName !== args.zoneName) return false;
      if (args.minImportance !== undefined && ev.importance < args.minImportance) return false;
      return true;
    });
    return { total: filtered.length, events: filtered.slice(0, limit) };
  }

  inspectTimeSlice(args: { t: number; playerId?: number; x?: number; z?: number; radius?: number }) {
    const within = (u: { x: number; z: number }) =>
      args.x === undefined || args.z === undefined || args.radius === undefined
        ? true
        : Math.hypot(u.x - args.x, u.z - args.z) <= args.radius;

    if (args.playerId !== undefined) {
      const pov = buildPlayerPovFrame(this.scene, this.terrain, args.playerId, args.t, {
        catalog: this.options.catalog,
        rules: this.options.rules,
      });
      return {
        mode: "player_pov_estimated_los",
        ...pov,
        ownUnits: pov.ownUnits.filter(within),
        allyUnits: pov.allyUnits.filter(within),
        spottedEnemies: pov.spottedEnemies.filter(within),
      };
    }

    const units: PovUnitSnapshot[] = [];
    for (const u of this.scene.units) {
      if (unitPhase(u, args.t).phase !== "alive") continue;
      const snap = makeUnitSnapshot(u, args.t, this.terrain);
      if (snap && within(snap)) units.push(snap);
    }
    return {
      mode: "omniscient",
      t: r1(args.t),
      zones: zoneOwnersAt(this.scene, args.t),
      unitsCount: units.length,
      units: units.slice(0, 80),
    };
  }

  traceUnit(args: { unitId: number; tStart?: number; tEnd?: number; maxWaypoints?: number }) {
    const u = this.scene.byId.get(args.unitId);
    if (!u) return { error: `单位 #${args.unitId} 不存在` };
    const t0 = args.tStart ?? u.born;
    const t1 = args.tEnd ?? (u.death ?? u.end ?? this.scene.duration);
    const maxPts = Math.min(40, Math.max(2, args.maxWaypoints ?? 12));
    const waypoints: [number, number, number][] = [];
    const totalSamples = u.track.length / 4;
    const stride = Math.max(1, Math.floor(totalSamples / maxPts));
    for (let i = 0; i < totalSamples; i += stride) {
      const t = u.track[i * 4];
      if (t < t0 || t > t1) continue;
      waypoints.push([r1(t), r1(u.track[i * 4 + 1]), r1(u.track[i * 4 + 3])]);
    }
    const kills = this.scene.deaths
      .filter(([t, k]) => k === u.id && t >= t0 && t <= t1)
      .map(([t, , v]) => ({ t: r1(t), victimId: v, victimName: this.scene.byId.get(v)?.name ?? `#${v}`, victimCost: this.scene.byId.get(v)?.cost ?? null }));
    const deathRec = this.scene.deaths.find(([, , v]) => v === u.id);
    const shotsCount = this.scene.shots.filter(s => s.shooter === u.id && s.t >= t0 && s.t <= t1).length;
    return {
      id: u.id,
      name: u.name,
      kind: u.kind,
      playerId: u.player,
      cost: u.cost,
      options: u.options ?? [],
      born: u.born,
      death: u.death,
      end: u.end,
      killedBy: deathRec ? { id: deathRec[1], name: this.scene.byId.get(deathRec[1])?.name ?? "未知" } : null,
      shotsCount,
      kills,
      carried: u.carried,
      reportMetric: this.scene.report?.unitMetrics[String(u.id)] ?? null,
      waypoints,
    };
  }

  checkVisibility(args: { t: number; observerTeam?: TeamSide; observerPlayerId?: number; targetUnitId?: number }) {
    const team: TeamSide | undefined = args.observerTeam
      ?? (args.observerPlayerId !== undefined ? this.scene.players.find(p => p.id === args.observerPlayerId)?.team : undefined);
    if (!team) return { error: "请提供 observerTeam 或有效的 observerPlayerId" };
    const map = estimateTeamVisibility(this.scene, this.terrain, team, args.t, this.options.catalog, this.options.rules);
    if (args.targetUnitId !== undefined) {
      return { t: r1(args.t), observerTeam: team, target: map.get(args.targetUnitId) ?? null };
    }
    const spotted = [...map.values()].filter(v => v.state !== "hidden");
    return { t: r1(args.t), observerTeam: team, totalEnemiesAlive: map.size, spottedCount: spotted.length, spotted: spotted.slice(0, 50) };
  }

  focusCamera(args: ReplayJumpTarget) {
    if (!this.options.bridge) return { ok: false, reason: "无可用 3D 镜头桥接实例" };
    this.options.bridge.jumpTo(args);
    return { ok: true, context: this.options.bridge.getContext() };
  }

  /** 供外部 Agent Loop 统一按工具名分派执行。 */
  executeTool(name: string, args: Record<string, unknown> = {}): unknown {
    switch (name) {
      case "get_match_overview": return this.getMatchOverview();
      case "query_events": return this.queryEvents(args as Parameters<ReplayAgentToolkit["queryEvents"]>[0]);
      case "inspect_time_slice": return this.inspectTimeSlice(args as Parameters<ReplayAgentToolkit["inspectTimeSlice"]>[0]);
      case "trace_unit": return this.traceUnit(args as Parameters<ReplayAgentToolkit["traceUnit"]>[0]);
      case "check_visibility": return this.checkVisibility(args as Parameters<ReplayAgentToolkit["checkVisibility"]>[0]);
      case "focus_camera": return this.focusCamera(args as unknown as ReplayJumpTarget);
      default: return { error: `未知工具：${name}` };
    }
  }
}
