// 回放场景：把回放压缩包（格式 1）里的对局模型和数据流整理成回放查看器用的 SceneFile。
// 与 BAX 的 Rust 实现（crates/bax-engine/src/replay_scene.rs）是同一套规则，两边改动时一起改；
// 规则最早来自 BriefingAtlas-Replay 设计预览（见 NOTICE.md）。
// 场景坐标为 (Unity X, Unity Y, −Unity Z)；时间为开战（FightStatistic.StartTime）后的秒数，按出生记录逐场对齐回放流的时钟。

import type { MatchReportExtras, PlayerReportExtra, SceneFile, UnitReportExtra } from "../replay/scene";
import { unitClass } from "../replay/unit-class";
import { ammoTable, tablesVersion, unitTable } from "./tables";
import { unitAppearance } from "./variants";
import { alignStatus, initialStatus, readComponentFrame, readStatusFrame, recordSupplyStock, type SupplyStock } from "./unit-status";
import type { UnitStatusTrack } from "../replay/unit-status";
import { Fields, sizedPacket, transforms, vector, WireError } from "./wire";

// ---------------------------------------------------------------- 压缩包里的 JSON

type RawNum = number | string | null | undefined;

interface RawUnitData {
  SpawnTime?: number | null;
  Cost?: RawNum;
  KilledCount?: RawNum;
  BuildingDestroyedCount?: RawNum;
  TotalDamageDealt?: RawNum;
  TotalDamageReceived?: RawNum;
  TotalSupplyPointsConsumed?: RawNum;
  WasRefunded?: boolean | null;
  WasAirdropped?: boolean | null;
  SelfDestruction?: boolean | null;
}

interface RawPlayerStat {
  OldRating?: RawNum;
  NewRating?: RawNum;
  TotalSpawnedUnitScore?: RawNum;
  TotalRefundedUnitScore?: RawNum;
  TotalKilledUnitScore?: RawNum;
  TotalLostUnitScore?: RawNum;
  TotalDamageDealt?: RawNum;
  TotalDamageReceived?: RawNum;
  SupplyPointsConsumed?: RawNum;
  SupplyPointsConsumedFromAllies?: RawNum;
  SupplyPointsConsumedByAllies?: RawNum;
  CapturePointCount?: RawNum;
  ObjectivesCaptured?: RawNum;
  UnitData?: Record<string, RawUnitData>;
  TransferredUnits?: Record<string, unknown>;
}

export interface ReplayModel {
  Id: number;
  ClientVersion?: string;
  Duration?: number;
  WinnerTeam?: number | null;
  Summary?: {
    Participants?: {
      UserId?: number | string | null;
      Id?: number | string | null;
      Specs?: string | number[] | null;
      OldRating?: RawNum;
      NewRating?: RawNum;
    }[];
  };
  Details: {
    FightStatistic: {
      StartTime: number;
      TotalObjectiveZonesCount?: number | null;
      Data?: Record<string, RawPlayerStat>;
    };
    UnitInfos?: { UnitId: number; Options?: number[]; Cost?: RawNum }[];
    Units?: Record<string, { ClientId?: number | null; InfoIndex?: number | null }>;
    UnitDeaths?: { Time?: number | null; KillerNetId?: number | null; VictimNetId?: number | null }[];
  };
}

export interface ReplayMetadata { mapSceneName?: string | null; mapName?: string; matchDurationSeconds?: number | null }
export interface ReplayRoster { players: { id: number; name?: string; teamSide: string }[] }

// ---------------------------------------------------------------- 分类

/** 兵种规则在 src/replay/unit-class.ts，图鉴也用它。 */
export { unitClass };

// ---------------------------------------------------------------- 整理

function recordedCost(raw: RawNum) {
  const value = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 解析战报里的非负数值（兼容十进制字符串、过滤 -1 等无效哨兵）。 */
function validNumber(raw: RawNum): number | undefined {
  const v = typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : raw;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function decodeSpecs(raw: string | number[] | null | undefined): number[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(n => typeof n === "number" && Number.isInteger(n) && n > 0);
  if (typeof raw !== "string") return [];
  try {
    const bin = atob(raw);
    const out: number[] = [];
    for (let i = 0; i < bin.length; i++) {
      const code = bin.charCodeAt(i);
      if (code > 0) out.push(code);
    }
    return out;
  } catch {
    return [];
  }
}

function extractReportExtras(model: ReplayModel): MatchReportExtras | undefined {
  const participants: Record<string, PlayerReportExtra> = {};
  const unitMetrics: Record<string, UnitReportExtra> = {};
  const ensurePlayer = (id: number) => (participants[String(id)] ??= { id });

  for (const p of model.Summary?.Participants ?? []) {
    const id = validNumber(p.UserId ?? p.Id);
    if (id === undefined) continue;
    const entry = ensurePlayer(id);
    const specs = decodeSpecs(p.Specs);
    if (specs.length) entry.specs = specs;
    const oldR = validNumber(p.OldRating);
    const newR = validNumber(p.NewRating);
    if (oldR !== undefined) entry.oldRating = oldR;
    if (newR !== undefined) entry.newRating = newR;
  }

  const transferredFrom = new Map<string, number>();
  for (const [playerKey, stat] of Object.entries(model.Details.FightStatistic.Data ?? {})) {
    const pid = Number(playerKey);
    if (!Number.isSafeInteger(pid)) continue;
    for (const unitKey of Object.keys(stat.TransferredUnits ?? {})) transferredFrom.set(unitKey, pid);
  }

  for (const [playerKey, stat] of Object.entries(model.Details.FightStatistic.Data ?? {})) {
    const pid = Number(playerKey);
    if (!Number.isSafeInteger(pid)) continue;
    const fields: [keyof PlayerReportExtra, number | undefined][] = [
      ["oldRating", validNumber(stat.OldRating)],
      ["newRating", validNumber(stat.NewRating)],
      ["spawnedScore", validNumber(stat.TotalSpawnedUnitScore)],
      ["refundedScore", validNumber(stat.TotalRefundedUnitScore)],
      ["killedScore", validNumber(stat.TotalKilledUnitScore)],
      ["lostScore", validNumber(stat.TotalLostUnitScore)],
      ["damageDealt", validNumber(stat.TotalDamageDealt)],
      ["damageReceived", validNumber(stat.TotalDamageReceived)],
      ["supplyConsumed", validNumber(stat.SupplyPointsConsumed)],
      ["supplyFromAllies", validNumber(stat.SupplyPointsConsumedFromAllies)],
      ["supplyByAllies", validNumber(stat.SupplyPointsConsumedByAllies)],
      ["captureCount", validNumber(stat.CapturePointCount ?? stat.ObjectivesCaptured)],
    ];
    if (fields.some(([, v]) => v !== undefined)) {
      const entry = ensurePlayer(pid);
      for (const [k, v] of fields) {
        if (v !== undefined) (entry as unknown as Record<string, number>)[k] = v;
      }
    }
    for (const [unitKey, ud] of Object.entries(stat.UnitData ?? {})) {
      const extra: UnitReportExtra = {};
      const dd = validNumber(ud.TotalDamageDealt);
      const dr = validNumber(ud.TotalDamageReceived);
      const kc = validNumber(ud.KilledCount);
      const bd = validNumber(ud.BuildingDestroyedCount);
      const sc = validNumber(ud.TotalSupplyPointsConsumed);
      if (dd !== undefined) extra.damageDealt = dd;
      if (dr !== undefined) extra.damageReceived = dr;
      if (kc !== undefined) extra.killedCount = kc;
      if (bd !== undefined) extra.buildingDestroyed = bd;
      if (sc !== undefined) extra.supplyConsumed = sc;
      if (ud.WasRefunded) extra.wasRefunded = true;
      if (ud.WasAirdropped) extra.wasAirdropped = true;
      if (ud.SelfDestruction) extra.selfDestructed = true;
      const from = transferredFrom.get(unitKey);
      if (from !== undefined && from !== pid) extra.transferredFrom = from;
      if (Object.keys(extra).length) unitMetrics[unitKey] = extra;
    }
  }

  const client = (model.ClientVersion ?? "").trim();
  const catalogMatched = client ? client === tablesVersion || client.startsWith(`${tablesVersion}.`) : null;
  if (!Object.keys(participants).length && !Object.keys(unitMetrics).length) return undefined;
  return { catalogVersion: tablesVersion, catalogMatched, participants, unitMetrics };
}

type Xyz = [number, number, number];
interface Sample { t: number; p: Xyz }

interface Entity {
  id: number;
  player: number;
  born: number;
  end: number | null;
  /** 回放毫秒与 Unity 坐标。 */
  track: [number, Xyz][];
  unit?: number;
  cost?: number | null;
  status?: UnitStatusTrack;
  options?: number[];
  missile?: { ammo: number | null; source: number | null; target: number | null };
  stock?: SupplyStock;
  /** 防空雷达开关历史（回放毫秒与 0/1 状态；单位出生默认 0=关闭，由 0xd1 0x00 propId=0x0a cmd=22 解码）。 */
  radar?: [number, 0 | 1][];
  awaitingLanding?: boolean;
}

/**
 * 解析 0xd1 0x00（NetworkUnitValuesSync）同步包中的防空雷达开关命令：
 * - 包体为 entityCount × (netId: signed, propCount: varint, propCount × (propId: u8 [+ 2B when 0xff], blob: varint-len))
 * - propId === 0x0a（UnitCommand）内字段 1 === 22（0x16, RadarSwitchCommand），字段 2 首字节 bit 0 表示雷达开启（1）/ 关闭（0）
 *   （0x01 移动防空开 / 0x03 固定部署 SAM 开 / 0x00 或 0x02 关；单位出生默认关闭）。
 */
function readUnitSyncFrame(payload: Uint8Array, ms: number, entities: Map<number, Entity>) {
  const packet = sizedPacket(payload, 2);
  const entityCount = packet.varint();
  for (let i = 0; i < entityCount; i++) {
    const net = packet.signed();
    const propCount = packet.varint();
    const entity = entities.get(net);
    for (let j = 0; j < propCount; j++) {
      const propId = packet.byte();
      if (propId === 0xff) packet.take(2); // 扩展同步属性头（实测为 0x00 0xff）
      const blob = packet.blob();
      if (propId !== 0x0a || !entity || blob.length < 2) continue;
      const cmd = Fields.parse(blob);
      if (cmd.int(1) !== 22) continue;
      const data = cmd.bytes(2);
      if (!data || data.length < 1) continue;
      const active: 0 | 1 = (data[0] & 1) !== 0 ? 1 : 0;
      const list = (entity.radar ??= []);
      const last = list[list.length - 1];
      if (last && last[0] === ms) last[1] = active;
      else if (!last || last[1] !== active) list.push([ms, active]);
    }
  }
}

/** 与 Rust 的 f64::round 相同：.5 远离零取整。 */
const roundTo = (v: number, scale: number) => (Math.sign(v) * Math.round(Math.abs(v) * scale)) / scale;
const r2 = (v: number) => roundTo(v, 100);
const r1 = (v: number) => roundTo(v, 10);

export function buildScene(model: ReplayModel, metadata: ReplayMetadata, roster: ReplayRoster, stream: Uint8Array): SceneFile {
  const details = model.Details;
  const stats = details.FightStatistic;
  const start = stats.StartTime;
  const infos = details.UnitInfos ?? [];
  const instances = details.Units ?? {};

  const entities = new Map<number, Entity>();
  const cameras = new Map<number, { player: number; lastMs: number; lastXyz: Xyz; samples: [number, Xyz][] }>();
  const offsets: number[] = [];
  const statusOf = (net: number) => entities.get(net)?.status;
  const shots: { ms: number; shooter: number; ammo: number; target: number | null; point: Xyz | null }[] = [];
  const destroyedBuildings = new Map<number, number>();
  const supplyBlasts: { ms: number; position: Xyz; airborne: boolean }[] = [];
  const captures: { ms: number; zone: number; side: number | null; player: number; taken: boolean }[] = [];
  let hasRadarTelemetry = false;

  for (const [field, message] of Fields.parse(stream).entries()) {
    if (field !== 1 || !(message instanceof Uint8Array)) continue;
    const envelope = Fields.parse(message);
    const ms = envelope.int(2) ?? 0;
    const payload = envelope.needBytes(3);
    if (payload.length < 2) continue;
    const [a, b] = payload;
    if (a === 0xd2 && b === 0x00) {
      const packet = sizedPacket(payload, 2);
      const flags = packet.varint();
      const key = new TextDecoder().decode(packet.blob());
      if (key === "PlayerCamera") {
        if (flags & 2) packet.varint();
        const net = packet.signed(), player = packet.signed();
        if (flags & 16) packet.blob();
        const xyz: Xyz = packet.data.length - packet.pos >= 12 ? [packet.f32(), packet.f32(), packet.f32()] : [0, 0, 0];
        cameras.set(net, { player, lastMs: ms, lastXyz: xyz, samples: [[ms, xyz]] });
        continue;
      }
      if (key !== "Unit" && key !== "Missile" && key !== "Supply") continue;
      if (flags & 2) packet.varint(); // 预制体编号
      const net = packet.signed(), player = packet.signed();
      const descriptor = Fields.parse(packet.blob());
      const xyz: Xyz = [packet.f32(), packet.f32(), packet.f32()];
      const entity: Entity = { id: net, player, born: ms, end: null, track: [[ms, xyz]] };
      if (key === "Unit") {
        const instance = instances[String(net)];
        if (!instance) throw new WireError("回放里的单位不在对局模型中");
        const info = instance.InfoIndex == null ? undefined : infos[instance.InfoIndex];
        if (!info || info.UnitId === undefined) throw new WireError("回放里的单位缺少型号");
        const unit = info.UnitId;
        if (unit !== descriptor.int(1) || player !== instance.ClientId) throw new WireError(`回放里的单位 ${net} 与对局模型不符`);
        entity.unit = unit;
        entity.options = info.Options ?? [];
        entity.status = initialStatus(descriptor, unit, entity.options, ms);
        const record = stats.Data?.[String(player)]?.UnitData?.[String(net)];
        entity.cost = recordedCost(record?.Cost) ?? recordedCost(info.Cost);
        const spawn = record?.SpawnTime;
        if (spawn) offsets.push(ms - (spawn - start) * 1000);
      } else if (key === "Supply") {
        entity.stock = { points: null, weightKg: [], active: [] };
        if (descriptor.bytes(1)?.length === 4) recordSupplyStock(entity.stock, ms, descriptor.f32(1));
        entity.awaitingLanding = !!descriptor.int(7);
      } else {
        const shot = Fields.parse(Fields.parse(descriptor.needBytes(3)).needBytes(1));
        entity.missile = { ammo: shot.int(3), source: descriptor.int(4), target: shot.int(6) };
      }
      // 同一编号再次出生时替换原记录，但保持原来的先后顺序（Map 的 set 不改变已有键的位置）
      entities.set(net, entity);
    } else if (a === 0xd1 && b === 0x00) {
      hasRadarTelemetry = true;
      try {
        readUnitSyncFrame(payload, ms, entities);
      } catch {
        // 兼容未知未来版本的扩展同步属性，不中断回放导入
      }
    } else if (a === 0xdd && b === 0x00) {
      readStatusFrame(payload, ms, id => entities.get(id));
    } else if (a === 2 && b === 5) {
      // SupplyCode.PositionCompensation：空投堆落地后同步完整的位置与朝向。
      const packet = sizedPacket(payload, 2);
      const supply = entities.get(packet.signed());
      if (supply?.awaitingLanding) {
        packet.varint();
        if (packet.varint() === 33 && packet.data.length - packet.pos === 32) {
          supply.born = ms;
          supply.track = [[ms, [packet.f32(), packet.f32(), packet.f32()]]];
          supply.awaitingLanding = false;
        }
      }
    } else if (a === 0x02 && b === 0x18) {
      readComponentFrame(payload, ms, statusOf);
    } else if (a === 214) {
      for (const [net, change] of transforms(payload)) {
        const cam = cameras.get(net);
        if (cam) {
          if (change.every(v => v === null)) continue;
          const xyz = change.map((v, k) => v ?? cam.lastXyz[k]) as Xyz;
          cam.lastXyz = xyz;
          if (ms - cam.lastMs >= 950) {
            cam.lastMs = ms;
            cam.samples.push([ms, xyz]);
          }
          continue;
        }
        const entity = entities.get(net);
        if (!entity || change.every(v => v === null)) continue;
        const last = entity.track[entity.track.length - 1];
        const xyz = change.map((v, k) => v ?? last[1][k]) as Xyz;
        if (last[0] === ms) last[1] = xyz;
        else entity.track.push([ms, xyz]);
      }
    } else if (a === 0xd4 && b === 0x00) {
      const removal = sizedPacket(payload, 2).fields();
      const entity = entities.get(removal.needInt(1));
      if (entity) {
        // SupplyDestroyReason 在五字节移除负载的首字节。
        const reason = removal.bytes(2);
        if (entity.stock && entity.end === null && reason?.length === 5 && reason[0] === 0x14) {
          const airborne = !!entity.awaitingLanding;
          const position = airborne ? entity.track[entity.track.length - 1][1] : entity.track[0][1];
          supplyBlasts.push({ ms, position, airborne });
        }
        entity.end = ms;
      }
    } else if (a === 0x02 && b === 0x64) {
      const packet = sizedPacket(payload, 2);
      const shooter = packet.signed();
      packet.varint(); // 组件地址
      const body = packet.take(Math.max(0, packet.varint() - 1));
      const envelope = Fields.parse(body);
      if (envelope.int(1) === 101) {
        // WeaponShot
        const shot = Fields.parse(Fields.parse(envelope.needBytes(3)).needBytes(1));
        shots.push({ ms, shooter, ammo: shot.needInt(3), target: shot.int(6), point: vector(shot.bytes(5)) });
      }
    } else if (a === 0x00 && b === 0x54) {
      const id = sizedPacket(payload, 2).fields(1).int(1) ?? 0;
      const previous = destroyedBuildings.get(id);
      if (previous === undefined || ms < previous) destroyedBuildings.set(id, ms);
    } else if (a === 0x00 && b === 0x51) {
      const message = sizedPacket(payload, 2).fields();
      if (message.int(1) === 3) {
        // 目标区归属
        const update = Fields.parse(message.needBytes(2));
        const zone = Fields.parse(update.needBytes(1));
        captures.push({ ms, zone: zone.needInt(1), side: zone.int(2), player: update.needInt(3), taken: !!update.int(2) });
      }
    }
  }

  // 回放流的毫秒与开战时间的差：出生记录给出的差值取中间，留出一秒的出生延迟
  if (!offsets.length) throw new WireError("回放里没有可以对齐时钟的出生记录");
  const offset = (Math.max(...offsets) - 1000 + Math.min(...offsets)) / 2;
  const seconds = (ms: number) => (ms - offset) / 1000;

  const deaths = (details.UnitDeaths ?? [])
    .filter(d => d.Time != null && d.VictimNetId != null)
    .map(d => [d.Time! - start, d.KillerNetId ?? 0, d.VictimNetId!] as [number, number, number])
    .sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  const deathOf = new Map(deaths.map(([t, , victim]) => [victim, t]));

  const units: (SceneFile["units"][number] & { samples: Sample[]; slots: number })[] = [];
  const missiles: (SceneFile["missiles"][number] & { samples: Sample[] })[] = [];
  const supplies: NonNullable<SceneFile["supplies"]> = [];
  for (const e of entities.values()) {
    const samples = e.track.map(([ms, [x, y, z]]) => ({ t: seconds(ms), p: [x, y, -z] as Xyz }));
    const born = r2(seconds(e.born));
    const end = e.end === null ? null : r2(seconds(e.end));
    if (e.unit !== undefined) {
      const row = unitTable.get(e.unit);
      const variant = unitAppearance(e.unit, e.options ?? []);
      const status = e.status && alignStatus(e.status, seconds);
      const radar = e.radar?.length ? e.radar.flatMap(([ms, active]) => [r2(seconds(ms)), active]) : undefined;
      units.push({
        id: e.id, player: e.player, unit: e.unit,
        kind: unitClass(row?.category ?? null, row?.role ?? null),
        // 游戏的名称表里有的名字带尾随空格
        name: (variant?.name ?? row?.name ?? "").trim() || `型号 #${e.unit}`,
        thumbnail: variant?.thumbnail ?? null, cost: e.cost ?? null,
        foot: row?.type === 2,
        type: row?.type ?? null, role: row?.role ?? null,
        born, end, death: deathOf.get(e.id) ?? null, track: [], carried: [],
        ...(status && { status }),
        ...(e.options?.length ? { options: e.options } : {}),
        ...(radar ? { radar } : {}),
        samples, slots: row?.slots ?? 0,
      });
    } else if (e.stock && !e.awaitingLanding) {
      const [x, , z] = e.track[0][1];
      supplies.push({ id: e.id, x: r1(x), z: r1(-z), born: roundTo(seconds(e.born), 1000), end: e.end === null ? null : roundTo(seconds(e.end), 1000),
        weightKg: e.stock.weightKg.map(([ms, kg]) => [roundTo(seconds(ms), 1000), kg]),
        active: e.stock.active.map(([a, b]) => [roundTo(seconds(a), 1000), roundTo(seconds(b), 1000)]) });
    } else if (e.missile) {
      missiles.push({ id: e.id, player: e.player, ammo: e.missile.ammo ?? 0, source: e.missile.source, target: e.missile.target, born, end, track: [], samples });
    }
  }

  // 搭载：每名玩家能载步兵的非徒步单位
  const carriers = new Map<number, Carrier[]>();
  for (const u of units) {
    if (u.slots > 0 && !u.foot) {
      const list = carriers.get(u.player) ?? [];
      list.push(new Carrier(u.id, u.born, u.death, u.death ?? u.end, u.samples));
      carriers.set(u.player, list);
    }
  }
  for (const u of units) {
    const list = carriers.get(u.player);
    if (u.foot && list) u.carried = carriedIntervals(u.samples, u.death, list);
  }

  const ammo: SceneFile["ammo"] = {};
  const used = [...new Set([...shots.map(s => s.ammo), ...missiles.map(m => m.ammo)])].sort((x, y) => x - y);
  for (const id of used) {
    const row = ammoTable.get(id);
    if (row) ammo[String(id)] = { name: row.name, kind: row.kind, trajectory: row.trajectory, speed: row.speed, aoe: row.aoe };
  }

  const unitIds = new Set(units.map(u => u.id));
  const shotRows = shots
    .filter(s => unitIds.has(s.shooter) && ammo[String(s.ammo)])
    .map(s => {
      const row = [r2(seconds(s.ms)), s.shooter, s.ammo, s.target !== null && unitIds.has(s.target) ? s.target : 0];
      if (s.point) row.push(r1(s.point[0]), r1(s.point[1]), r1(-s.point[2]));
      return row;
    });

  // 目标区归属记录里的阵营编号：1 为 Alpha，4 为 Bravo（地图的 teamUids）
  const sideOf = (side: number | null): "alpha" | "bravo" | null => (side === 1 ? "alpha" : side === 4 ? "bravo" : null);
  const control: SceneFile["control"] = [];
  const latest = new Map<number, SceneFile["control"][number]>();
  for (const c of captures) {
    const owner = c.taken ? sideOf(c.side) : null;
    const previous = latest.get(c.zone);
    if (previous && previous.owner === owner) {
      if (!previous.players.includes(c.player)) previous.players.push(c.player);
      continue;
    }
    const change = { t: r2(seconds(c.ms)), zone: c.zone, owner, players: [c.player] };
    latest.set(c.zone, change);
    control.push(change);
  }

  const players: SceneFile["players"] = [];
  for (const p of roster.players) {
    const team = p.teamSide.toLowerCase();
    if (team === "alpha" || team === "bravo") players.push({ id: p.id, name: p.name ?? "", team });
  }

  const report = extractReportExtras(model);
  const cameraTracks = [...cameras.values()]
    .filter(c => c.samples.length > 1)
    .map(c => ({
      player: c.player,
      track: flatten(c.samples.map(([ms, [x, y, z]]) => ({ t: seconds(ms), p: [x, y, -z] as Xyz }))),
    }));
  return {
    format: 1,
    match: model.Id,
    client: model.ClientVersion ?? "",
    map: metadata.mapSceneName ?? null,
    mapName: metadata.mapName ?? "",
    duration: r1(metadata.matchDurationSeconds ?? model.Duration ?? 0),
    winner: model.WinnerTeam === 0 ? "alpha" : model.WinnerTeam === 1 ? "bravo" : null,
    players,
    supplies,
    supplyExplosions: supplyBlasts.map(({ ms, position: [x, y, z], airborne }) => ({
      t: roundTo(seconds(ms), 1000), x: r1(x), z: r1(-z), ...(airborne ? { airY: r1(y) } : {}),
    })).sort((a, b) => a.t - b.t),
    units: units.map(({ samples, slots: _slots, ...u }) => ({ ...u, track: flatten(compact(samples)) })),
    missiles: missiles.map(({ samples, ...m }) => ({ ...m, track: flatten(compact(samples)) })),
    shots: shotRows,
    buildingDestructions: Array.from(destroyedBuildings, ([id, ms]): [number, number] => [r2(seconds(ms)), id])
      .sort((a, b) => a[0] - b[0]),
    ammo,
    deaths: deaths.map(([t, k, v]) => [r2(t), k, v]),
    control,
    zoneCount: stats.TotalObjectiveZonesCount ?? null,
    ...(report ? { report } : {}),
    ...(cameraTracks.length ? { cameras: cameraTracks } : {}),
    ...(hasRadarTelemetry ? { hasRadarTelemetry: true } : {}),
  };
}

/** 去掉静止段中间的心跳采样，只留每段的两端。瞬移原样保留，由渲染器按速度区分（src/replay/tracks.ts）。 */
function compact(track: Sample[]) {
  const out: Sample[] = [];
  const same = (a: Xyz, b: Xyz) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  track.forEach((s, i) => {
    const prev = out[out.length - 1], next = track[i + 1];
    if (prev && next && same(s.p, prev.p) && same(s.p, next.p)) return;
    out.push(s);
  });
  return out;
}

function flatten(track: Sample[]) {
  return track.flatMap(s => [r2(s.t), r1(s.p[0]), r1(s.p[1]), r1(s.p[2])]);
}

// ---------------------------------------------------------------- 搭载

class Carrier {
  constructor(readonly id: number, readonly born: number, readonly death: number | null, readonly gone: number | null, readonly track: Sample[]) {}

  alive(t0: number, t1: number) {
    return this.born <= t1 && (this.gone === null || this.gone >= t0);
  }

  /** t 时刻的位置（相邻采样线性插值，两端保持）。 */
  at(t: number): Xyz {
    const track = this.track;
    let lo = 0, hi = track.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (track[mid].t <= t) lo = mid + 1; else hi = mid;
    }
    if (lo === 0) return track[0].p;
    if (lo >= track.length) return track[track.length - 1].p;
    const a = track[lo - 1], b = track[lo];
    const k = (t - a.t) / Math.max(1e-6, b.t - a.t);
    return [0, 1, 2].map(j => a.p[j] + (b.p[j] - a.p[j]) * k) as Xyz;
  }

  /** 载具第一次开到上车点附近、之后又开走的时刻；没有开走时为 null。 */
  pickup(here: Xyz, t0: number, t1: number) {
    let near: number | null = null;
    for (let t = t0; t <= t1; t += 1) {
      const d = flatDistance(this.at(t), here);
      if (near === null && d < 25) near = t;
      else if (near !== null && d > 80) return near;
    }
    return null;
  }
}

const flatDistance = (a: Xyz, b: Xyz) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const distance = (a: Xyz, b: Xyz) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * 徒步单位在载具里时不再报告位置：停在上车处，下车时出现在载具旁。
 * 一段静止以跳到同一玩家某个载具旁结束，或者和接走它的载具一起被击毁，就算在车上。
 */
function carriedIntervals(samples: Sample[], death: number | null, carriers: Carrier[]) {
  const runs: [number, number][] = [];
  let start = 0;
  for (let i = 1; i <= samples.length; i++) {
    if (i === samples.length || distance(samples[i].p, samples[start].p) > 0.5) {
      runs.push([start, i - 1]);
      start = i;
    }
  }
  const intervals: [number, number, number][] = [];
  for (const [first, last] of runs) {
    const t0 = samples[first].t, here = samples[first].p;
    const next = samples[last + 1];
    if (next && distance(samples[last].p, next.p) > 40) {
      const t1 = next.t;
      let best: { gap: number; carrier: Carrier } | null = null;
      for (const c of carriers) {
        if (!c.alive(t1 - 5, t1)) continue;
        const gap = flatDistance(c.at(t1), next.p);
        if (!best || gap < best.gap || (gap === best.gap && c.id < best.carrier.id)) best = { gap, carrier: c };
      }
      if (!best || best.gap > 40) continue;
      const near = best.carrier.pickup(here, t0, t1);
      intervals.push([r2(near ?? t0), r2(t1), best.carrier.id]);
    } else if (!next && death !== null) {
      for (const c of carriers) {
        if (c.death !== null && Math.abs(c.death - death) <= 3 && c.alive(t0, death)) {
          const near = c.pickup(here, t0, death);
          if (near !== null) {
            intervals.push([r2(near), r2(death), c.id]);
            break;
          }
        }
      }
    }
  }
  const merged: [number, number, number][] = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && last[2] === iv[2] && iv[0] - last[1] < 1) last[1] = iv[1];
    else merged.push(iv);
  }
  return merged;
}

