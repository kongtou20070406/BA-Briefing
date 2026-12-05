// Agent Loop 工具集与单玩家视角（POV）观测/动作样本生成器。
// 设计目标：
// 1. 给未来 AI 复盘代理提供按需下钻工具（先看摘要 -> 查局部时段 -> 追单单位 -> 查视野 -> 飞镜头验证），而非硬塞 9MB 原始 JSON。
// 2. 模拟指定玩家的局部可观测视角（严格过滤未点亮敌军，维护最后目击记忆），用于单方视角学习与离线决策评测。

import { analyzeScene } from "./analyzer";
import type {
  BriefingBundle,
  ReplayControlBridge,
  ReplayDisplayCommand,
  ReplayJumpTarget,
  ReplayPlaybackCommand,
  ReplayViewContext,
  TacticalEventType,
  TeamSide,
} from "./schema";
import type { AgentPerspective } from "../llm/types";
import {
  DEFAULT_VISIBILITY_RULES,
  estimateTeamVisibility,
  type VisibilityCatalog,
  type VisibilityRules,
  type VisibilityTerrain,
} from "./visibility";
import { sampleTrack, unitPhase, type ReplayScene, type SceneUnit } from "../replay/scene";
import { statusAt } from "../replay/unit-status";
import { FOW_CONFIG, searchUnitSpecs, unitSpecById } from "../import/unit-specs";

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
    description: "查看指定时刻 t（及可选圆形区域）的战场态势；指定 team 或 playerId 时严格按该阵营队友共享战争迷雾（Team FoW POV）返回可见信息。",
    parameters: {
      type: "object",
      properties: {
        t: { type: "number" },
        team: { type: "string", enum: ["alpha", "bravo"] },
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
  {
    name: "set_playback",
    description: "控制回放播放状态：播放或暂停、调整播放倍速（0.5~32）、或跳转时间轴到指定秒数。",
    parameters: {
      type: "object",
      properties: {
        playing: { type: "boolean" },
        speed: { type: "number", minimum: 0.5, maximum: 32 },
        seek: { type: "number", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "select_unit",
    description: "选中或取消选中指定单位并可选开启镜头跟随；也可按名称关键词 queryName 查找当前时刻在场单位自动定位选中。",
    parameters: {
      type: "object",
      properties: {
        unitId: { type: ["integer", "null"] },
        queryName: { type: "string" },
        team: { type: "string", enum: ["alpha", "bravo"] },
        t: { type: "number" },
        follow: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_display",
    description: "调整 3D 回放显示模式：切换正交/透视投影、底图主题、阵营视野叠加层（off/alpha/bravo/both）、实录玩家镜头追踪、预设机位及各图层与兵牌开关。",
    parameters: {
      type: "object",
      properties: {
        projection: { type: "string", enum: ["orthographic", "perspective"] },
        themeId: { type: "string", enum: ["briefing", "satellite", "thermal"] },
        view: { type: "string", enum: ["local", "wide", "top", "objectives"] },
        visionOverlay: { type: "string", enum: ["off", "alpha", "bravo", "both"] },
        trackCameraPlayerId: { type: ["integer", "null"] },
        unitLabels: { type: "boolean" },
        trails: { type: "boolean" },
        shots: { type: "boolean" },
        pads: { type: "boolean" },
        supplies: { type: "boolean" },
        focus: { type: "boolean" },
        captions: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lookup_unit_specs",
    description: "查询《Broken Arrow》内置兵种数据库（对地/低空/高空光学、隐蔽倍率、防空雷达距离、速度、血量、装甲、造价）及视野规则常量（森林 15wu 树冠与 2x 掩体隐蔽等），支持按 unitId、回放实例 instanceId 或名称关键词检索。",
    parameters: {
      type: "object",
      properties: {
        unitId: { type: "integer" },
        instanceId: { type: "integer" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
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

export interface TeamPovFrame {
  t: number;
  team: TeamSide;
  /** 本阵营（含全部队友，共享视野）当前在场单位 */
  friendlyUnits: PovUnitSnapshot[];
  /** 经阵营共享视野与战争迷雾过滤后当前可见的敌军（未点亮敌军绝不泄露） */
  spottedEnemies: SpottedEnemySnapshot[];
  /** 阵营共享记忆中最近目击但当前脱离视野的敌军 */
  lastKnownEnemies: LastKnownEnemy[];
  /** 当前目标区归属（全图公开信息） */
  zones: { uid: number; name: string; owner: TeamSide | null }[];
}

export interface TeamPovEpisode {
  schemaVersion: "1.0-team-pov";
  visibilityModel: "estimated_los_v0";
  visibilityNote: string;
  matchId: number;
  clientVersion: string;
  mapName: string;
  duration: number;
  winner: TeamSide | null;
  team: TeamSide;
  playerIds: number[];
  stepSec: number;
  memoryDecaySec: number;
  frames: TeamPovFrame[];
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

/** 构造指定阵营在单个时刻 t 的共享视野（Team FoW POV）快照：队友视野完全共享，未点亮敌军严格剔除。 */
export function buildTeamPovFrame(
  scene: ReplayScene,
  terrain: VisibilityTerrain,
  team: TeamSide,
  t: number,
  options: {
    catalog?: VisibilityCatalog;
    rules?: VisibilityRules;
    memory?: Map<number, { name: string; kind: string; t: number; x: number; z: number }>;
    memoryDecaySec?: number;
  } = {},
): TeamPovFrame {
  const teamOfPlayer = new Map<number, TeamSide>(scene.players.map(p => [p.id, p.team]));
  const vis = estimateTeamVisibility(scene, terrain, team, t, options.catalog, options.rules ?? DEFAULT_VISIBILITY_RULES);

  const friendlyUnits: PovUnitSnapshot[] = [];
  const spottedEnemies: SpottedEnemySnapshot[] = [];
  const spottedIds = new Set<number>();

  for (const u of scene.units) {
    if (unitPhase(u, t).phase !== "alive") continue;
    const uTeam = teamOfPlayer.get(u.player);
    if (!uTeam) continue;
    if (uTeam === team) {
      const snap = makeUnitSnapshot(u, t, terrain);
      if (snap) friendlyUnits.push(snap);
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
    team,
    friendlyUnits,
    spottedEnemies,
    lastKnownEnemies,
    zones: zoneOwnersAt(scene, t),
  };
}

/** 导出指定阵营的整局共享视野（Team FoW POV）序列。 */
export function exportTeamPovEpisode(
  scene: ReplayScene,
  terrain: VisibilityTerrain,
  team: TeamSide,
  options: PovExportOptions = {},
): TeamPovEpisode {
  const stepSec = Math.max(5, options.stepSec ?? 15);
  const memoryDecaySec = options.memoryDecaySec ?? 90;
  const tStart = Math.max(0, options.tStart ?? 0);
  const tEnd = Math.min(scene.duration, options.tEnd ?? scene.duration);
  const memory = new Map<number, { name: string; kind: string; t: number; x: number; z: number }>();
  const frames: TeamPovFrame[] = [];

  for (let t = tStart; t <= tEnd; t += stepSec) {
    frames.push(buildTeamPovFrame(scene, terrain, team, t, {
      catalog: options.catalog,
      rules: options.rules,
      memory,
      memoryDecaySec,
    }));
  }

  return {
    schemaVersion: "1.0-team-pov",
    visibilityModel: "estimated_los_v0",
    visibilityNote: "阵营共享视野（队友间视野完全共享），基于地形高程、3m 林地掩体、单位隐蔽/光学先验及开火暴露规则估测，未点亮敌军已严格剔除。",
    matchId: scene.match,
    clientVersion: scene.client || "unknown",
    mapName: scene.mapName || scene.map || "未知地图",
    duration: r1(scene.duration),
    winner: scene.winner,
    team,
    playerIds: scene.players.filter(p => p.team === team).map(p => p.id),
    stepSec,
    memoryDecaySec,
    frames,
  };
}

/** 构造指定玩家在单个时刻 t 的局部可观测视角快照（采用所属阵营队友共享视野，严格过滤未点亮敌军）。 */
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
  const teamFrame = buildTeamPovFrame(scene, terrain, player.team, t, options);
  const ownUnits: PovUnitSnapshot[] = [];
  const allyUnits: PovUnitSnapshot[] = [];
  for (const snap of teamFrame.friendlyUnits) {
    if (snap.playerId === playerId) ownUnits.push(snap);
    else allyUnits.push(snap);
  }
  return {
    t: teamFrame.t,
    playerId,
    team: teamFrame.team,
    ownUnits,
    allyUnits,
    spottedEnemies: teamFrame.spottedEnemies,
    lastKnownEnemies: teamFrame.lastKnownEnemies,
    zones: teamFrame.zones,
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

export interface ToolExecutionContext {
  perspective?: AgentPerspective;
  allowControl?: boolean;
}

/** 给多步 Agent Loop 使用的统一查询 + 阵营战争迷雾隔离 + 回放辅助操控工具箱。 */
export class ReplayAgentToolkit {
  private cachedBundle: BriefingBundle | null = null;
  private readonly teamOfPlayer: Map<number, TeamSide>;

  constructor(
    private readonly scene: ReplayScene,
    private readonly terrain: VisibilityTerrain,
    private readonly options: {
      bridge?: ReplayControlBridge;
      catalog?: VisibilityCatalog;
      specNames?: ReadonlyMap<number, string>;
      rules?: VisibilityRules;
    } = {},
  ) {
    this.teamOfPlayer = new Map(scene.players.map(p => [p.id, p.team]));
  }

  get bundle(): BriefingBundle {
    return (this.cachedBundle ??= analyzeScene(this.scene, { specNames: this.options.specNames }));
  }

  getViewContext(): ReplayViewContext | null {
    return this.options.bridge?.getContext() ?? null;
  }

  getMatchOverview(ctx?: ToolExecutionContext) {
    const b = this.bundle;
    const persp = ctx?.perspective ?? "omniscient";
    if (persp !== "omniscient") {
      const team = persp.team;
      return {
        schemaVersion: b.schemaVersion,
        visibilityMode: "team_fow_shared",
        observerTeam: team,
        focusPlayerId: persp.playerId ?? null,
        meta: {
          matchId: b.meta.matchId,
          clientVersion: b.meta.clientVersion,
          map: b.meta.map,
          mapName: b.meta.mapName,
          duration: b.meta.duration,
          zoneCount: b.meta.zoneCount,
        },
        ownTeam: b.teams[team],
        ownPlayers: b.players.filter(p => p.team === team),
        note: "当前严格限定在己方阵营共享战争迷雾视角（队友间视野完全共享），未点亮敌方总出兵与隐藏编成已屏蔽；请用 inspect_time_slice / query_events 核查已点亮敌情。",
      };
    }
    return {
      schemaVersion: b.schemaVersion,
      visibilityMode: "omniscient",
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
  } = {}, ctx?: ToolExecutionContext) {
    const persp = ctx?.perspective ?? "omniscient";
    const typeSet = args.types?.length ? new Set(args.types) : null;
    const limit = Math.min(80, Math.max(1, args.limit ?? 25));
    const filtered = this.bundle.events.filter(ev => {
      if (args.tStart !== undefined && ev.t < args.tStart) return false;
      if (args.tEnd !== undefined && ev.t > args.tEnd) return false;
      if (typeSet && !typeSet.has(ev.type)) return false;
      if (args.team && ev.team !== args.team) return false;
      if (args.zoneName && ev.zoneName !== args.zoneName) return false;
      if (args.minImportance !== undefined && ev.importance < args.minImportance) return false;
      if (persp !== "omniscient") {
        // 阵营共享视野下：公开占点事件 + 己方直接参战/目击/战损事件可见，纯未点亮敌方事件过滤
        if (ev.type === "zone_capture") return true;
        if (ev.team === persp.team) return true;
        if (ev.actors.some(a => a.team === persp.team)) return true;
        return false;
      }
      return true;
    });
    return {
      visibilityMode: persp === "omniscient" ? "omniscient" : `team_fow_shared:${persp.team}`,
      total: filtered.length,
      events: filtered.slice(0, limit),
    };
  }

  inspectTimeSlice(args: { t: number; team?: TeamSide; playerId?: number; x?: number; z?: number; radius?: number }, ctx?: ToolExecutionContext) {
    const within = (u: { x: number; z: number }) =>
      args.x === undefined || args.z === undefined || args.radius === undefined
        ? true
        : Math.hypot(u.x - args.x, u.z - args.z) <= args.radius;

    const persp = ctx?.perspective ?? "omniscient";
    const effectivePlayerId = persp !== "omniscient" ? persp.playerId : args.playerId;
    const effectiveTeam = persp !== "omniscient"
      ? persp.team
      : args.team ?? (effectivePlayerId !== undefined ? this.teamOfPlayer.get(effectivePlayerId) : undefined);

    if (effectivePlayerId !== undefined) {
      const pov = buildPlayerPovFrame(this.scene, this.terrain, effectivePlayerId, args.t, {
        catalog: this.options.catalog,
        rules: this.options.rules,
      });
      return {
        mode: "team_shared_fow_player_focus",
        ...pov,
        ownUnits: pov.ownUnits.filter(within),
        allyUnits: pov.allyUnits.filter(within),
        spottedEnemies: pov.spottedEnemies.filter(within),
      };
    }

    if (effectiveTeam) {
      const pov = buildTeamPovFrame(this.scene, this.terrain, effectiveTeam, args.t, {
        catalog: this.options.catalog,
        rules: this.options.rules,
      });
      return {
        mode: "team_shared_fow",
        ...pov,
        friendlyUnits: pov.friendlyUnits.filter(within),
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

  traceUnit(args: { unitId: number; tStart?: number; tEnd?: number; maxWaypoints?: number }, ctx?: ToolExecutionContext) {
    const u = this.scene.byId.get(args.unitId);
    if (!u) return { error: `单位 #${args.unitId} 不存在` };
    const persp = ctx?.perspective ?? "omniscient";
    const uTeam = this.teamOfPlayer.get(u.player);
    const isEnemyUnderFow = persp !== "omniscient" && uTeam !== persp.team;

    const t0 = args.tStart ?? u.born;
    const t1 = args.tEnd ?? (u.death ?? u.end ?? this.scene.duration);
    const maxPts = Math.min(40, Math.max(2, args.maxWaypoints ?? 12));
    const waypoints: [number, number, number][] = [];
    const totalSamples = u.track.length / 4;
    const stride = Math.max(1, Math.floor(totalSamples / maxPts));
    for (let i = 0; i < totalSamples; i += stride) {
      const t = u.track[i * 4];
      if (t < t0 || t > t1) continue;
      if (isEnemyUnderFow) {
        const vis = estimateTeamVisibility(this.scene, this.terrain, persp.team, t, this.options.catalog, this.options.rules);
        const state = vis.get(u.id)?.state;
        if (!state || state === "hidden") continue;
      }
      waypoints.push([r1(t), r1(u.track[i * 4 + 1]), r1(u.track[i * 4 + 3])]);
    }
    const deathRec = this.scene.deaths.find(([, , v]) => v === u.id);
    const killedByOwnTeam = deathRec ? this.teamOfPlayer.get(this.scene.byId.get(deathRec[1])?.player ?? -1) === (persp === "omniscient" ? undefined : persp.team) : false;

    if (isEnemyUnderFow) {
      if (!waypoints.length && !killedByOwnTeam) {
        return {
          fogFiltered: true,
          observerTeam: persp.team,
          id: u.id,
          spotted: false,
          note: "该敌方单位在指定时段内未被己方阵营共享视野点亮，详细信息按战争迷雾规则隐藏。",
        };
      }
      return {
        fogFiltered: true,
        observerTeam: persp.team,
        id: u.id,
        name: u.name,
        kind: u.kind,
        spotted: true,
        killedByOwnTeam,
        death: killedByOwnTeam ? u.death : null,
        spottedWaypoints: waypoints,
      };
    }

    const kills = this.scene.deaths
      .filter(([t, k]) => k === u.id && t >= t0 && t <= t1)
      .map(([t, , v]) => ({ t: r1(t), victimId: v, victimName: this.scene.byId.get(v)?.name ?? `#${v}`, victimCost: this.scene.byId.get(v)?.cost ?? null }));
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
      specs: unitSpecById(u.unit) ?? null,
      hasRadarTelemetry: this.scene.hasRadarTelemetry,
      radarEvents: u.radar
        ? Array.from({ length: Math.floor(u.radar.length / 2) }, (_, i) => ({ t: u.radar![i * 2], active: u.radar![i * 2 + 1] !== 0 }))
        : [],
      waypoints,
    };
  }

  checkVisibility(args: { t: number; observerTeam?: TeamSide; observerPlayerId?: number; targetUnitId?: number }, ctx?: ToolExecutionContext) {
    const persp = ctx?.perspective ?? "omniscient";
    const team: TeamSide | undefined = persp !== "omniscient"
      ? persp.team
      : args.observerTeam ?? (args.observerPlayerId !== undefined ? this.teamOfPlayer.get(args.observerPlayerId) : undefined);
    if (!team) return { error: "请提供 observerTeam 或有效的 observerPlayerId" };
    const map = estimateTeamVisibility(this.scene, this.terrain, team, args.t, this.options.catalog, this.options.rules);
    if (args.targetUnitId !== undefined) {
      return { t: r1(args.t), observerTeam: team, target: map.get(args.targetUnitId) ?? null };
    }
    const spotted = [...map.values()].filter(v => v.state !== "hidden");
    return { t: r1(args.t), observerTeam: team, totalEnemiesAlive: persp === "omniscient" ? map.size : undefined, spottedCount: spotted.length, spotted: spotted.slice(0, 50) };
  }

  focusCamera(args: ReplayJumpTarget, ctx?: ToolExecutionContext) {
    if (ctx?.allowControl === false) {
      return { ok: false, skipped: true, reason: "用户当前关闭了 AI 辅助操控，请在回复中给出 [mm:ss @ x,z] 锚点供用户手动点击。" };
    }
    if (!this.options.bridge) return { ok: false, reason: "无可用 3D 镜头桥接实例" };
    this.options.bridge.jumpTo(args);
    return { ok: true, context: this.options.bridge.getContext() };
  }

  setPlayback(args: ReplayPlaybackCommand, ctx?: ToolExecutionContext) {
    if (ctx?.allowControl === false) {
      return { ok: false, skipped: true, reason: "用户当前关闭了 AI 辅助操控。" };
    }
    if (!this.options.bridge?.setPlayback) return { ok: false, reason: "当前查看器不支持播放控制桥接" };
    this.options.bridge.setPlayback(args);
    return { ok: true, context: this.options.bridge.getContext() };
  }

  selectUnit(args: { unitId?: number | null; queryName?: string; team?: TeamSide; t?: number; follow?: boolean }, ctx?: ToolExecutionContext) {
    if (ctx?.allowControl === false) {
      return { ok: false, skipped: true, reason: "用户当前关闭了 AI 辅助操控。" };
    }
    if (!this.options.bridge?.selectUnit) return { ok: false, reason: "当前查看器不支持单位选中桥接" };
    const persp = ctx?.perspective ?? "omniscient";
    const t = args.t ?? this.options.bridge.getContext().time;

    let targetId: number | null = args.unitId ?? null;
    if (targetId === null && args.queryName) {
      const needle = args.queryName.trim().toLowerCase();
      const vis = persp !== "omniscient"
        ? estimateTeamVisibility(this.scene, this.terrain, persp.team, t, this.options.catalog, this.options.rules)
        : null;
      const matches = this.scene.units.filter(u => {
        if (unitPhase(u, t).phase !== "alive") return false;
        if (args.team && this.teamOfPlayer.get(u.player) !== args.team) return false;
        if (!u.name.toLowerCase().includes(needle)) return false;
        if (persp !== "omniscient" && this.teamOfPlayer.get(u.player) !== persp.team) {
          const state = vis?.get(u.id)?.state;
          if (!state || state === "hidden") return false;
        }
        return true;
      });
      matches.sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || a.id - b.id);
      if (!matches.length) {
        return { ok: false, reason: `在 ${r1(t)}s 未找到匹配的可见在场单位「${args.queryName}」` };
      }
      targetId = matches[0].id;
    }

    if (targetId !== null && persp !== "omniscient") {
      const u = this.scene.byId.get(targetId);
      if (u && this.teamOfPlayer.get(u.player) !== persp.team) {
        const vis = estimateTeamVisibility(this.scene, this.terrain, persp.team, t, this.options.catalog, this.options.rules);
        const state = vis.get(u.id)?.state;
        if (!state || state === "hidden") {
          return { ok: false, reason: "该敌方单位在当前阵营共享视野下未被点亮，无法直接选中" };
        }
      }
    }

    if (args.t !== undefined) this.options.bridge.jumpTo({ t: args.t, unitId: targetId ?? undefined });
    else this.options.bridge.selectUnit(targetId, args.follow);
    const unit = targetId !== null ? this.scene.byId.get(targetId) : null;
    return {
      ok: true,
      selected: unit ? { id: unit.id, name: unit.name, kind: unit.kind, cost: unit.cost } : null,
      context: this.options.bridge.getContext(),
    };
  }

  setDisplay(args: ReplayDisplayCommand, ctx?: ToolExecutionContext) {
    if (ctx?.allowControl === false) {
      return { ok: false, skipped: true, reason: "用户当前关闭了 AI 辅助操控。" };
    }
    if (!this.options.bridge?.setDisplay) return { ok: false, reason: "当前查看器不支持显示图层控制桥接" };
    this.options.bridge.setDisplay(args);
    return { ok: true, context: this.options.bridge.getContext() };
  }

  lookupUnitSpecs(args: { unitId?: number; instanceId?: number; query?: string; limit?: number }) {
    let typeId = args.unitId;
    if (typeId === undefined && args.instanceId !== undefined) {
      typeId = this.scene.byId.get(args.instanceId)?.unit;
    }
    if (typeId !== undefined) {
      const spec = unitSpecById(typeId);
      if (!spec) return { error: `未找到兵种类型 #${typeId} 的参数记录` };
      return { spec, fowConfig: FOW_CONFIG };
    }
    if (args.query) {
      const matches = searchUnitSpecs(args.query, Math.min(25, Math.max(1, args.limit ?? 12)));
      return { count: matches.length, matches, fowConfig: FOW_CONFIG };
    }
    return { error: "请提供 unitId、instanceId 或 query 关键词" };
  }

  /** 供外部 Agent Loop 统一按工具名分派执行。 */
  executeTool(name: string, args: Record<string, unknown> = {}, ctx?: ToolExecutionContext): unknown {
    switch (name) {
      case "get_match_overview": return this.getMatchOverview(ctx);
      case "query_events": return this.queryEvents(args as Parameters<ReplayAgentToolkit["queryEvents"]>[0], ctx);
      case "inspect_time_slice": return this.inspectTimeSlice(args as Parameters<ReplayAgentToolkit["inspectTimeSlice"]>[0], ctx);
      case "trace_unit": return this.traceUnit(args as Parameters<ReplayAgentToolkit["traceUnit"]>[0], ctx);
      case "check_visibility": return this.checkVisibility(args as Parameters<ReplayAgentToolkit["checkVisibility"]>[0], ctx);
      case "focus_camera": return this.focusCamera(args as unknown as ReplayJumpTarget, ctx);
      case "set_playback": return this.setPlayback(args as ReplayPlaybackCommand, ctx);
      case "select_unit": return this.selectUnit(args as Parameters<ReplayAgentToolkit["selectUnit"]>[0], ctx);
      case "set_display": return this.setDisplay(args as ReplayDisplayCommand, ctx);
      case "lookup_unit_specs": return this.lookupUnitSpecs(args as Parameters<ReplayAgentToolkit["lookupUnitSpecs"]>[0]);
      default: return { error: `未知工具：${name}` };
    }
  }
}
