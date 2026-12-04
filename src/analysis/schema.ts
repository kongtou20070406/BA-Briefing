// 战术复盘中间表示（BriefingBundle v1）与视角联动契约。
// 前端复盘图表、一键战报导出、以及未来 LLM 复盘助手统一消费这一层，隔离底层回放协议与版本漂移。

import type { UnitClass } from "../replay/unit-class";

export const BRIEFING_SCHEMA_VERSION = "1.0" as const;

export type TeamSide = "alpha" | "bravo";

export type TacticalEventType =
  | "zone_capture"
  | "high_value_kill"
  | "engagement_cluster"
  | "supply_explosion"
  | "building_barrage";

export interface TacticalEventActor {
  unitId?: number;
  name: string;
  playerId?: number;
  team?: TeamSide;
  cost?: number | null;
  role: "killer" | "victim" | "capturer" | "participant";
}

export interface TacticalEvent {
  id: string;
  t: number;
  tEnd?: number;
  type: TacticalEventType;
  /** 1 普通、2 重要、3 关键转折 */
  importance: 1 | 2 | 3;
  position: [number, number] | null;
  zoneName?: string;
  team?: TeamSide | null;
  /** 相对 Alpha 为正、相对 Bravo 为负的净价值差，未知时省略 */
  costDelta?: number;
  actors: TacticalEventActor[];
  summary: string;
}

export interface TimelineSlice {
  tStart: number;
  tEnd: number;
  alphaAliveUnits: number;
  bravoAliveUnits: number;
  alphaAliveCost: number;
  bravoAliveCost: number;
  alphaSpawnedCost: number;
  bravoSpawnedCost: number;
  alphaLostCost: number;
  bravoLostCost: number;
  alphaZones: number;
  bravoZones: number;
  deathsCount: number;
  shotsCount: number;
}

export interface PlayerBriefingSummary {
  id: number;
  name: string;
  team: TeamSide;
  specs: number[];
  specNames: string[];
  oldRating?: number;
  newRating?: number;
  unitsSpawned: number;
  unitsLost: number;
  unitsRefunded: number;
  killsCount: number;
  spawnedCost: number;
  costCoverage: number;
  lostCost: number;
  killedCost: number;
  kdCostRatio: number | null;
  classCostMix: Partial<Record<UnitClass, number>>;
  supplyConsumed?: number;
  supplyFromAllies?: number;
  supplyByAllies?: number;
  topUnits: { name: string; count: number; cost: number; kills: number }[];
}

export interface SpatialHotspot {
  id: string;
  x: number;
  z: number;
  radius: number;
  deaths: number;
  alphaLostCost: number;
  bravoLostCost: number;
  nearestZone?: string;
}

export interface BriefingBundle {
  schemaVersion: typeof BRIEFING_SCHEMA_VERSION;
  generatedAt: string;
  meta: {
    matchId: number;
    clientVersion: string;
    catalogVersion: string;
    catalogMatched: boolean | null;
    map: string | null;
    mapName: string;
    duration: number;
    winner: TeamSide | null;
    zoneCount: number | null;
    playerCount: number;
    unitCount: number;
    hasReportExtras: boolean;
  };
  teams: Record<TeamSide, {
    spawnedCost: number;
    lostCost: number;
    killedCost: number;
    unitsSpawned: number;
    unitsLost: number;
    peakZones: number;
    endZones: number;
  }>;
  players: PlayerBriefingSummary[];
  slices: TimelineSlice[];
  events: TacticalEvent[];
  hotspots: SpatialHotspot[];
  visibility: {
    mode: "omniscient" | "estimated_los";
    note: string;
  };
}

/** 复盘面板与未来 LLM 助手驱动 3D 回放镜头的标准跳转指令。 */
export interface ReplayJumpTarget {
  t: number;
  x?: number;
  z?: number;
  span?: number;
  unitId?: number;
  pause?: boolean;
}

export interface ReplayViewContext {
  matchId: number | null;
  time: number;
  duration: number;
  selectedUnitId: number | null;
  focus: [number, number, number];
  span: number;
  playing?: boolean;
  speed?: number;
  projection?: "orthographic" | "perspective";
  themeId?: string;
  visionOverlay?: "off" | "alpha" | "bravo" | "both";
  trackCameraPlayerId?: number | null;
  layers?: {
    unitLabels: boolean;
    trails: boolean;
    shots: boolean;
    pads: boolean;
    supplies: boolean;
    focus: boolean;
    captions: boolean;
  };
}

export interface ReplayPlaybackCommand {
  playing?: boolean;
  speed?: number;
  seek?: number;
}

export interface ReplayDisplayCommand {
  projection?: "orthographic" | "perspective";
  themeId?: string;
  view?: "local" | "wide" | "top" | "objectives";
  visionOverlay?: "off" | "alpha" | "bravo" | "both";
  trackCameraPlayerId?: number | null;
  unitLabels?: boolean;
  trails?: boolean;
  shots?: boolean;
  pads?: boolean;
  supplies?: boolean;
  focus?: boolean;
  captions?: boolean;
}

export interface ReplayControlBridge {
  jumpTo(target: ReplayJumpTarget): void;
  getContext(): ReplayViewContext;
  setPlayback?(command: ReplayPlaybackCommand): void;
  selectUnit?(unitId: number | null, follow?: boolean): void;
  setDisplay?(command: ReplayDisplayCommand): void;
}
