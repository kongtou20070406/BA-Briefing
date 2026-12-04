// 确定性战术复盘分析器：把高密度 SceneFile 压缩成紧凑的 BriefingBundle v1 与 Markdown 摘要。
// 不依赖浏览器 DOM / WebGL，可在主线程、Web Worker 或 Node 批处理脚本里直接运行。

import { clock } from "../replay/playback";
import { sampleTrack, type ReplayScene, type SceneUnit } from "../replay/scene";
import type { UnitClass } from "../replay/unit-class";
import {
  BRIEFING_SCHEMA_VERSION,
  type BriefingBundle,
  type PlayerBriefingSummary,
  type SpatialHotspot,
  type TacticalEvent,
  type TeamSide,
  type TimelineSlice,
} from "./schema";

export interface AnalyzeOptions {
  /** 时间走势分桶秒数，默认 60 秒。 */
  bucketSec?: number;
  /** 可选专精 ID -> 名称映射（来自 BATrace 或本地目录）。 */
  specNames?: ReadonlyMap<number, string>;
  /** 认定高价值单体击毁的最低造价门槛（Pts），默认 180。 */
  highValueThreshold?: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

function zoneCentroid(outline: [number, number][]): [number, number] | null {
  if (!outline.length) return null;
  let sx = 0, sz = 0;
  for (const [x, z] of outline) { sx += x; sz += z; }
  return [r1(sx / outline.length), r1(sz / outline.length)];
}

function unitPosAt(u: SceneUnit, t: number): [number, number] | null {
  const out = { x: 0, y: 0, z: 0 };
  if (!sampleTrack(u.track, t, out)) return null;
  return [r1(out.x), r1(out.z)];
}

export function analyzeScene(scene: ReplayScene, options: AnalyzeOptions = {}): BriefingBundle {
  const bucketSec = Math.max(15, options.bucketSec ?? 60);
  const highValueThreshold = options.highValueThreshold ?? 180;
  const teamOfPlayer = new Map<number, TeamSide>(scene.players.map(p => [p.id, p.team]));
  const zoneInfo = new Map<number, { name: string; center: [number, number] | null }>();
  for (const z of scene.zones) zoneInfo.set(z.uid, { name: z.name, center: zoneCentroid(z.outline) });

  const nearestZone = (x: number, z: number): string | undefined => {
    let best: string | undefined;
    let bestD = 700;
    for (const info of zoneInfo.values()) {
      if (!info.center) continue;
      const d = Math.hypot(info.center[0] - x, info.center[1] - z);
      if (d < bestD) { bestD = d; best = info.name; }
    }
    return best;
  };

  // 1. 玩家与阵营汇总
  const report = scene.report;
  const killerStats = new Map<number, { kills: number; killedCost: number; perUnitName: Map<string, number> }>();
  for (const [, killerId, victimId] of scene.deaths) {
    const killer = scene.byId.get(killerId);
    const victim = scene.byId.get(victimId);
    if (!killer || !victim || teamOfPlayer.get(killer.player) === teamOfPlayer.get(victim.player)) continue;
    let entry = killerStats.get(killer.player);
    if (!entry) {
      entry = { kills: 0, killedCost: 0, perUnitName: new Map() };
      killerStats.set(killer.player, entry);
    }
    entry.kills++;
    entry.killedCost += victim.cost ?? 0;
    entry.perUnitName.set(killer.name, (entry.perUnitName.get(killer.name) ?? 0) + 1);
  }

  const players: PlayerBriefingSummary[] = scene.players.map(p => {
    const extra = report?.participants[String(p.id)];
    const owned = scene.units.filter(u => u.player === p.id);
    const classCostMix: Partial<Record<UnitClass, number>> = {};
    const byName = new Map<string, { count: number; cost: number }>();
    let knownCostUnits = 0;
    let spawnedCost = 0;
    let lostCost = 0;
    let unitsLost = 0;
    let unitsRefunded = 0;

    for (const u of owned) {
      const um = report?.unitMetrics[String(u.id)];
      if (um?.wasRefunded) unitsRefunded++;
      const c = u.cost ?? 0;
      if (u.cost != null) knownCostUnits++;
      spawnedCost += c;
      if (u.death !== null) {
        unitsLost++;
        lostCost += c;
      }
      if (c > 0) classCostMix[u.kind] = (classCostMix[u.kind] ?? 0) + c;
      const agg = byName.get(u.name) ?? { count: 0, cost: 0 };
      agg.count++;
      agg.cost += c;
      byName.set(u.name, agg);
    }

    const ks = killerStats.get(p.id);
    const finalSpawned = extra?.spawnedScore ?? spawnedCost;
    const finalLost = extra?.lostScore ?? lostCost;
    const finalKilled = extra?.killedScore ?? ks?.killedCost ?? 0;
    const specs = extra?.specs ?? [];
    const topUnits = [...byName.entries()]
      .map(([name, info]) => ({ name, count: info.count, cost: info.cost, kills: ks?.perUnitName.get(name) ?? 0 }))
      .sort((a, b) => b.cost - a.cost || b.count - a.count)
      .slice(0, 6);

    return {
      id: p.id,
      name: p.name || `玩家 #${p.id}`,
      team: p.team,
      specs,
      specNames: specs.map(id => options.specNames?.get(id) ?? `专精 #${id}`),
      ...(extra?.oldRating !== undefined ? { oldRating: extra.oldRating } : {}),
      ...(extra?.newRating !== undefined ? { newRating: extra.newRating } : {}),
      unitsSpawned: owned.length,
      unitsLost,
      unitsRefunded,
      killsCount: ks?.kills ?? 0,
      spawnedCost: Math.round(finalSpawned),
      costCoverage: owned.length ? r2(knownCostUnits / owned.length) : 0,
      lostCost: Math.round(finalLost),
      killedCost: Math.round(finalKilled),
      kdCostRatio: finalLost > 0 ? r2(finalKilled / finalLost) : null,
      classCostMix,
      ...(extra?.supplyConsumed !== undefined ? { supplyConsumed: Math.round(extra.supplyConsumed) } : {}),
      ...(extra?.supplyFromAllies !== undefined ? { supplyFromAllies: Math.round(extra.supplyFromAllies) } : {}),
      ...(extra?.supplyByAllies !== undefined ? { supplyByAllies: Math.round(extra.supplyByAllies) } : {}),
      topUnits,
    };
  });

  // 2. 时间分桶指标
  const duration = Math.max(1, scene.duration);
  const bucketCount = Math.max(1, Math.ceil(duration / bucketSec));
  const slices: TimelineSlice[] = Array.from({ length: bucketCount }, (_, i) => ({
    tStart: i * bucketSec,
    tEnd: Math.min(duration, (i + 1) * bucketSec),
    alphaAliveUnits: 0,
    bravoAliveUnits: 0,
    alphaAliveCost: 0,
    bravoAliveCost: 0,
    alphaSpawnedCost: 0,
    bravoSpawnedCost: 0,
    alphaLostCost: 0,
    bravoLostCost: 0,
    alphaZones: 0,
    bravoZones: 0,
    deathsCount: 0,
    shotsCount: 0,
  }));

  for (const u of scene.units) {
    const team = teamOfPlayer.get(u.player);
    if (!team) continue;
    const c = u.cost ?? 0;
    const bornIdx = Math.min(bucketCount - 1, Math.max(0, Math.floor(u.born / bucketSec)));
    if (team === "alpha") slices[bornIdx].alphaSpawnedCost += c;
    else slices[bornIdx].bravoSpawnedCost += c;

    const gone = Math.min(u.death ?? Infinity, u.end ?? Infinity);
    for (let i = bornIdx; i < bucketCount; i++) {
      const mid = (slices[i].tStart + slices[i].tEnd) / 2;
      if (u.born <= mid && mid < gone) {
        if (team === "alpha") { slices[i].alphaAliveUnits++; slices[i].alphaAliveCost += c; }
        else { slices[i].bravoAliveUnits++; slices[i].bravoAliveCost += c; }
      }
    }
    if (u.death !== null && u.death >= 0 && u.death <= duration) {
      const di = Math.min(bucketCount - 1, Math.floor(u.death / bucketSec));
      if (team === "alpha") slices[di].alphaLostCost += c;
      else slices[di].bravoLostCost += c;
    }
  }
  for (const [t] of scene.deaths) {
    if (t >= 0 && t <= duration) slices[Math.min(bucketCount - 1, Math.floor(t / bucketSec))].deathsCount++;
  }
  for (const s of scene.shots) {
    if (s.t >= 0 && s.t <= duration) slices[Math.min(bucketCount - 1, Math.floor(s.t / bucketSec))].shotsCount++;
  }

  // 逐桶统计目标区控制
  const zoneOwners = new Map<number, TeamSide | null>();
  let ci = 0;
  let peakAlpha = 0, peakBravo = 0;
  for (const sl of slices) {
    while (ci < scene.control.length && scene.control[ci].t <= sl.tEnd) {
      zoneOwners.set(scene.control[ci].zone, scene.control[ci].owner);
      ci++;
    }
    let a = 0, b = 0;
    for (const owner of zoneOwners.values()) {
      if (owner === "alpha") a++;
      else if (owner === "bravo") b++;
    }
    sl.alphaZones = a;
    sl.bravoZones = b;
    peakAlpha = Math.max(peakAlpha, a);
    peakBravo = Math.max(peakBravo, b);
  }

  // 3. 确定性关键事件抽取
  const events: TacticalEvent[] = [];
  let seq = 1;

  // 3a. 占点易手
  for (const c of scene.control) {
    const info = zoneInfo.get(c.zone);
    const zName = info?.name ?? `点位 #${c.zone}`;
    const ownerLabel = c.owner === "alpha" ? "Alpha 占领" : c.owner === "bravo" ? "Bravo 占领" : "变为中立";
    events.push({
      id: `ev-${seq++}`,
      t: r1(c.t),
      type: "zone_capture",
      importance: c.owner ? 2 : 1,
      position: info?.center ?? null,
      zoneName: zName,
      team: c.owner,
      actors: c.players.map(pid => ({
        playerId: pid,
        name: scene.players.find(p => p.id === pid)?.name || `玩家 #${pid}`,
        team: teamOfPlayer.get(pid),
        role: "capturer",
      })),
      summary: `${zName} ${ownerLabel}`,
    });
  }

  // 3b. 补给堆殉爆
  for (const blast of scene.supplyExplosions) {
    const zName = nearestZone(blast.x, blast.z);
    events.push({
      id: `ev-${seq++}`,
      t: r1(blast.t),
      type: "supply_explosion",
      importance: 2,
      position: [r1(blast.x), r1(blast.z)],
      ...(zName ? { zoneName: zName } : {}),
      actors: [],
      summary: zName ? `${zName} 附近补给堆被引爆` : "补给堆被引爆",
    });
  }

  // 3c. 建筑成片摧毁（炮击/轰炸）
  const bEvents = scene.buildingDestructions;
  for (let i = 0; i < bEvents.length; ) {
    let j = i + 1;
    while (j < bEvents.length && bEvents[j][0] - bEvents[i][0] <= 20) j++;
    if (j - i >= 4) {
      events.push({
        id: `ev-${seq++}`,
        t: r1(bEvents[i][0]),
        tEnd: r1(bEvents[j - 1][0]),
        type: "building_barrage",
        importance: j - i >= 8 ? 3 : 2,
        position: null,
        actors: [],
        summary: `短时密集摧毁 ${j - i} 栋建筑（疑似重炮/航弹打击）`,
      });
      i = j;
    } else {
      i++;
    }
  }

  // 3d. 高价值单体击毁 + 时空团战聚类 + 空间热区
  interface DeathSample {
    t: number;
    killer: SceneUnit | undefined;
    victim: SceneUnit;
    victimTeam: TeamSide | undefined;
    pos: [number, number] | null;
  }
  const deathSamples: DeathSample[] = [];
  const grid = new Map<string, { gx: number; gz: number; sx: number; sz: number; deaths: number; alphaLost: number; bravoLost: number }>();
  const CELL = 600;

  for (const [t, killerId, victimId] of scene.deaths) {
    const victim = scene.byId.get(victimId);
    if (!victim) continue;
    const killer = scene.byId.get(killerId);
    const victimTeam = teamOfPlayer.get(victim.player);
    const pos = unitPosAt(victim, t);
    deathSamples.push({ t, killer, victim, victimTeam, pos });

    if (pos) {
      const gx = Math.floor(pos[0] / CELL), gz = Math.floor(pos[1] / CELL);
      const key = `${gx}:${gz}`;
      const cell = grid.get(key) ?? { gx, gz, sx: 0, sz: 0, deaths: 0, alphaLost: 0, bravoLost: 0 };
      cell.sx += pos[0]; cell.sz += pos[1]; cell.deaths++;
      if (victimTeam === "alpha") cell.alphaLost += victim.cost ?? 0;
      else if (victimTeam === "bravo") cell.bravoLost += victim.cost ?? 0;
      grid.set(key, cell);
    }

    const cost = victim.cost ?? 0;
    const highValue = cost >= highValueThreshold || (victim.air && cost >= 140);
    if (highValue) {
      const zName = pos ? nearestZone(pos[0], pos[1]) : undefined;
      const killerTeam = killer ? teamOfPlayer.get(killer.player) : undefined;
      events.push({
        id: `ev-${seq++}`,
        t: r1(t),
        type: "high_value_kill",
        importance: cost >= 280 ? 3 : 2,
        position: pos,
        ...(zName ? { zoneName: zName } : {}),
        team: killerTeam ?? null,
        costDelta: victimTeam === "bravo" ? cost : victimTeam === "alpha" ? -cost : undefined,
        actors: [
          ...(killer ? [{ unitId: killer.id, name: killer.name, playerId: killer.player, team: killerTeam, cost: killer.cost, role: "killer" as const }] : []),
          { unitId: victim.id, name: victim.name, playerId: victim.player, team: victimTeam, cost: victim.cost, role: "victim" as const },
        ],
        summary: `${killer ? killer.name : "未知火力"} 击毁 ${victim.name}（${cost} Pts${zName ? ` · ${zName}` : ""}）`,
      });
    }
  }

  // 团战聚类：30 秒 + 500 米内 >= 4 次阵亡
  const used = new Uint8Array(deathSamples.length);
  for (let i = 0; i < deathSamples.length; i++) {
    if (used[i] || !deathSamples[i].pos) continue;
    const members = [deathSamples[i]];
    used[i] = 1;
    let cx = deathSamples[i].pos![0], cz = deathSamples[i].pos![1], tMax = deathSamples[i].t;
    for (let j = i + 1; j < deathSamples.length; j++) {
      const cand = deathSamples[j];
      if (cand.t - tMax > 30) break;
      if (used[j] || !cand.pos) continue;
      if (Math.hypot(cand.pos[0] - cx, cand.pos[1] - cz) <= 500) {
        used[j] = 1;
        members.push(cand);
        const n = members.length;
        cx += (cand.pos[0] - cx) / n;
        cz += (cand.pos[1] - cz) / n;
        tMax = Math.max(tMax, cand.t);
      }
    }
    if (members.length >= 4) {
      let aLost = 0, bLost = 0;
      for (const m of members) {
        if (m.victimTeam === "alpha") aLost += m.victim.cost ?? 0;
        else if (m.victimTeam === "bravo") bLost += m.victim.cost ?? 0;
      }
      const zName = nearestZone(cx, cz);
      const totalLost = aLost + bLost;
      events.push({
        id: `ev-${seq++}`,
        t: r1(members[0].t),
        tEnd: r1(tMax),
        type: "engagement_cluster",
        importance: members.length >= 8 || totalLost >= 900 ? 3 : 2,
        position: [r1(cx), r1(cz)],
        ...(zName ? { zoneName: zName } : {}),
        team: bLost > aLost ? "alpha" : aLost > bLost ? "bravo" : null,
        costDelta: Math.round(bLost - aLost),
        actors: members.slice(0, 6).map(m => ({
          unitId: m.victim.id,
          name: m.victim.name,
          playerId: m.victim.player,
          team: m.victimTeam,
          cost: m.victim.cost,
          role: "victim",
        })),
        summary: `${zName ? `${zName} 附近` : "局部"}爆发团战（${members.length} 次击毁，Alpha 损 ${Math.round(aLost)} / Bravo 损 ${Math.round(bLost)} Pts）`,
      });
    }
  }

  events.sort((a, b) => a.t - b.t || b.importance - a.importance);

  const hotspots: SpatialHotspot[] = [...grid.values()]
    .filter(c => c.deaths >= 3)
    .sort((a, b) => (b.alphaLost + b.bravoLost) - (a.alphaLost + a.bravoLost) || b.deaths - a.deaths)
    .slice(0, 8)
    .map((c, idx) => {
      const x = r1(c.sx / c.deaths), z = r1(c.sz / c.deaths);
      const nz = nearestZone(x, z);
      return {
        id: `hs-${idx + 1}`,
        x,
        z,
        radius: CELL / 2,
        deaths: c.deaths,
        alphaLostCost: Math.round(c.alphaLost),
        bravoLostCost: Math.round(c.bravoLost),
        ...(nz ? { nearestZone: nz } : {}),
      };
    });

  const sumTeam = (team: TeamSide) => {
    const list = players.filter(p => p.team === team);
    const last = slices[slices.length - 1];
    return {
      spawnedCost: list.reduce((s, p) => s + p.spawnedCost, 0),
      lostCost: list.reduce((s, p) => s + p.lostCost, 0),
      killedCost: list.reduce((s, p) => s + p.killedCost, 0),
      unitsSpawned: list.reduce((s, p) => s + p.unitsSpawned, 0),
      unitsLost: list.reduce((s, p) => s + p.unitsLost, 0),
      peakZones: team === "alpha" ? peakAlpha : peakBravo,
      endZones: team === "alpha" ? (last?.alphaZones ?? 0) : (last?.bravoZones ?? 0),
    };
  };

  return {
    schemaVersion: BRIEFING_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    meta: {
      matchId: scene.match,
      clientVersion: scene.client || "unknown",
      catalogVersion: report?.catalogVersion ?? "1.3.0",
      catalogMatched: report?.catalogMatched ?? null,
      map: scene.map,
      mapName: scene.mapName || scene.map || "未知地图",
      duration: r1(scene.duration),
      winner: scene.winner,
      zoneCount: scene.zoneCount,
      playerCount: scene.players.length,
      unitCount: scene.units.length,
      hasReportExtras: !!report,
    },
    teams: { alpha: sumTeam("alpha"), bravo: sumTeam("bravo") },
    players,
    slices,
    events,
    hotspots,
    visibility: {
      mode: "omniscient",
      note: "当前基于回放全图实录轨迹计算，不含原局战争迷雾点亮状态；后续可切换规则估测视野层。",
    },
  };
}

/** 导出给人类阅读或直接粘贴给外部 LLM 复盘的紧凑 Markdown 摘要。 */
export function formatBriefingMarkdown(bundle: BriefingBundle, maxEvents = 40): string {
  const { meta, teams, players, events, hotspots } = bundle;
  const lines: string[] = [
    `# Broken Arrow 战局复盘摘要 · #${meta.matchId}`,
    `- 地图：${meta.mapName} | 时长：${clock(meta.duration)} | 胜方：${meta.winner ? meta.winner.toUpperCase() : "未知"} | 客户端：${meta.clientVersion}`,
    `- 阵营战损：Alpha 出兵 ${teams.alpha.spawnedCost} / 损失 ${teams.alpha.lostCost} Pts（${teams.alpha.unitsLost}/${teams.alpha.unitsSpawned} 单位）；Bravo 出兵 ${teams.bravo.spawnedCost} / 损失 ${teams.bravo.lostCost} Pts（${teams.bravo.unitsLost}/${teams.bravo.unitsSpawned} 单位）`,
    `- 数据口径：${bundle.visibility.note}`,
    "",
    "## 玩家概览",
    "| 阵营 | 玩家 | 专精 | 出兵分 | 击毁分 | 损失分 | 战损比 | 补给(kg) |",
    "|---|---|---|---:|---:|---:|---:|---:|",
  ];
  for (const p of players) {
    const specs = p.specNames.length ? p.specNames.join(" + ") : "—";
    const kd = p.kdCostRatio == null ? "—" : p.kdCostRatio.toFixed(2);
    const sup = p.supplyConsumed == null ? "—" : String(p.supplyConsumed);
    lines.push(`| ${p.team.toUpperCase()} | ${p.name} | ${specs} | ${p.spawnedCost} | ${p.killedCost} | ${p.lostCost} | ${kd} | ${sup} |`);
  }
  if (hotspots.length) {
    lines.push("", "## 主战场热区");
    for (const h of hotspots.slice(0, 5)) {
      lines.push(`- ${h.nearestZone ? `${h.nearestZone} 附近 ` : ""}(${h.x}, ${h.z})：${h.deaths} 次击毁，Alpha 损 ${h.alphaLostCost} / Bravo 损 ${h.bravoLostCost} Pts`);
    }
  }
  const topEvents = [...events]
    .sort((a, b) => b.importance - a.importance || Math.abs(b.costDelta ?? 0) - Math.abs(a.costDelta ?? 0))
    .slice(0, maxEvents)
    .sort((a, b) => a.t - b.t);
  if (topEvents.length) {
    lines.push("", `## 关键时间线（精选 ${topEvents.length}/${events.length} 条）`);
    for (const ev of topEvents) {
      const coord = ev.position ? ` @ ${ev.position[0]},${ev.position[1]}` : "";
      lines.push(`- [${clock(ev.t)}${coord}] ${ev.summary}`);
    }
  }
  return lines.join("\n") + "\n";
}

export interface ParsedAnchor {
  raw: string;
  t: number;
  x?: number;
  z?: number;
}

/** 解析文本中的 `[mm:ss]` 或 `[mm:ss @ x,z]` 锚点，供未来 LLM 回复点击直飞镜头。 */
export function parseBriefingAnchors(text: string): ParsedAnchor[] {
  const out: ParsedAnchor[] = [];
  const re = /\[(\d{1,2}):(\d{2})(?:\s*@\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?))?\]/g;
  for (const m of text.matchAll(re)) {
    const t = Number(m[1]) * 60 + Number(m[2]);
    const x = m[3] !== undefined ? Number(m[3]) : undefined;
    const z = m[4] !== undefined ? Number(m[4]) : undefined;
    out.push({ raw: m[0], t, ...(x !== undefined && z !== undefined ? { x, z } : {}) });
  }
  return out;
}
