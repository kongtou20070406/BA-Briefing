// 复盘分析中间层（BriefingBundle）、战争迷雾规则估测与 BATrace 适配器回归测试。

import { readFileSync } from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, test } from "vitest";

import { analyzeScene, formatBriefingMarkdown, parseBriefingAnchors } from "../src/analysis/analyzer";
import {
  buildPlayerPovFrame,
  exportPlayerPovEpisode,
  REPLAY_AGENT_TOOL_SCHEMAS,
  ReplayAgentToolkit,
} from "../src/analysis/agent-tools";
import { estimateTeamVisibility, hasLineOfSight } from "../src/analysis/visibility";
import { readArchive } from "../src/import/archive";
import { BatraceClient, BatraceError, extractSpecNameMap, extractUnitStealthMap } from "../src/integrations/batrace";
import { buildAssistantPrompt } from "../src/llm/types";
import { prepareScene, type SceneFile } from "../src/replay/scene";
import { archive, MATCH, stream } from "./fixture";

describe("match report extras & BriefingBundle", () => {
  test("extracts Base64 specs, ratings, unit metrics and transfers losslessly", () => {
    const json = (v: unknown) => strToU8(JSON.stringify(v));
    const model = {
      Id: MATCH,
      ClientVersion: "1.3.0.1",
      Duration: 120,
      WinnerTeam: 1,
      Summary: {
        Participants: [
          { UserId: 11, Specs: btoa(String.fromCharCode(3, 7)), OldRating: 1850, NewRating: 1835 },
          { UserId: 12, Specs: btoa(String.fromCharCode(1, 5)), OldRating: 1900, NewRating: 1915 },
        ],
      },
      Details: {
        FightStatistic: {
          StartTime: 1000,
          TotalObjectiveZonesCount: 5,
          Data: {
            11: {
              TotalSpawnedUnitScore: 500,
              SupplyPointsConsumed: 1200,
              SupplyPointsConsumedFromAllies: 300,
              TransferredUnits: { 30: {} },
              UnitData: {
                20: { SpawnTime: 1010, Cost: "180", TotalDamageDealt: 45, WasRefunded: false },
                21: { SpawnTime: 1010, Cost: 45, WasAirdropped: true },
              },
            },
            12: {
              TotalSpawnedUnitScore: 600,
              TotalKilledUnitScore: 225,
              UnitData: {
                30: { SpawnTime: 1012, Cost: 220, KilledCount: 2, TotalDamageDealt: 120 },
              },
            },
          },
        },
        UnitInfos: [{ UnitId: 3, Options: [471], Cost: 180 }, { UnitId: 60, Cost: 45 }, { UnitId: 9, Cost: 220 }],
        Units: { 20: { ClientId: 11, InfoIndex: 0 }, 21: { ClientId: 11, InfoIndex: 1 }, 30: { ClientId: 12, InfoIndex: 2 } },
        UnitDeaths: [{ Time: 1070, KillerNetId: 30, VictimNetId: 20 }, { Time: 1065, VictimNetId: 21 }],
      },
    };
    const zip = zipSync({
      "manifest.json": json({ formatVersion: 1, replayModelPath: "model.json", metadataPath: "meta.json", playersPath: "players.json", streamPath: "stream.bin" }),
      "model.json": json(model),
      "meta.json": json({ mapSceneName: "Testland", mapName: "Testland", matchDurationSeconds: 118 }),
      "players.json": json({ players: [{ id: 11, name: "Ash", teamSide: "Alpha" }, { id: 12, name: "Birch", teamSide: "Bravo" }] }),
      "stream.bin": stream(),
    });
    const file = readArchive(zip);
    expect(file.report?.catalogMatched).toBe(true);
    expect(file.report?.participants["11"]).toMatchObject({ specs: [3, 7], oldRating: 1850, newRating: 1835, supplyConsumed: 1200, supplyFromAllies: 300 });
    expect(file.report?.unitMetrics["30"]).toMatchObject({ killedCount: 2, damageDealt: 120, transferredFrom: 11 });
    expect(file.report?.unitMetrics["21"]).toMatchObject({ wasAirdropped: true });

    const bundle = analyzeScene(prepareScene(file), { specNames: new Map([[3, "USMC"], [7, "Airborne"]]) });
    expect(bundle.players[0].specNames).toEqual(["USMC", "Airborne"]);
    expect(bundle.events.some(e => e.type === "high_value_kill")).toBe(true);
    const md = formatBriefingMarkdown(bundle);
    expect(md).toContain("USMC + Airborne");
    const prompt = buildAssistantPrompt({ bundle, question: "为什么失利？" });
    expect(prompt.system).toContain("战争迷雾");
    expect(prompt.user).toContain("为什么失利");
  });

  test("compresses the real 10007718 showcase into a compact BriefingBundle", () => {
    const raw = JSON.parse(readFileSync(path.resolve("public/showcase/10007718.json"), "utf8")) as SceneFile;
    const bundle = analyzeScene(prepareScene(raw), { bucketSec: 60 });
    expect(bundle.meta.matchId).toBe(10007718);
    expect(bundle.players).toHaveLength(10);
    expect(bundle.slices.length).toBeGreaterThanOrEqual(39);
    expect(bundle.events.some(e => e.type === "engagement_cluster")).toBe(true);
    expect(bundle.events.some(e => e.type === "supply_explosion")).toBe(true);
    expect(bundle.hotspots.length).toBeGreaterThan(0);
    const md = formatBriefingMarkdown(bundle, 35);
    expect(md.length).toBeLessThan(12000);
    const anchors = parseBriefingAnchors(md);
    expect(anchors.length).toBeGreaterThan(10);
    expect(anchors.some(a => a.x !== undefined && a.z !== undefined)).toBe(true);
  });
});

describe("visibility estimator", () => {
  test("terrain ridge blocks LOS, while firing reveals ground units at longer range", () => {
    const ridgeTerrain = {
      height: (x: number) => (x > 900 && x < 1100 ? 120 : 10),
      forestAt: () => 0,
    };
    expect(hasLineOfSight(ridgeTerrain, 500, 13, 0, 1500, 13, 0, false)).toBe(false);
    expect(hasLineOfSight(ridgeTerrain, 500, 13, 0, 1500, 350, 0, true)).toBe(true);

    const flatScene = prepareScene(readArchive(archive()));
    const flatTerrain = { height: () => 10, forestAt: () => 0 };
    // t=53.6 时 30 号 T-72B 刚刚开火（53.5s），20 号 BMP-3 距其约 1500m，开火暴露应被发现
    const visAfterShot = estimateTeamVisibility(flatScene, flatTerrain, "alpha", 53.6);
    expect(visAfterShot.get(30)?.state).toBe("firing_exposed");
    // 在林地深处不开火时隐蔽增强，1500m 处坦克应隐藏
    const forestTerrain = { height: () => 10, forestAt: () => 0.9 };
    const visSilent = estimateTeamVisibility(flatScene, forestTerrain, "alpha", 42);
    expect(visSilent.get(30)?.state).toBe("hidden");
  });
});

describe("agent-loop toolkit & player POV simulation", () => {
  test("strictly hides unspotted enemies in player POV and exports action deltas", () => {
    const scene = prepareScene(readArchive(archive()));
    const forestTerrain = { height: () => 10, forestAt: () => 0.9 };
    // t=42 时敌方坦克在密林深处且未开火，Alpha 玩家 11 号的 POV 绝不能泄露 30 号敌军
    const povHidden = buildPlayerPovFrame(scene, forestTerrain, 11, 42);
    expect(povHidden.ownUnits.length).toBeGreaterThan(0);
    expect(povHidden.spottedEnemies).toHaveLength(0);

    // 整局 POV 序列导出包含时间步观测与玩家动作增量
    const flatTerrain = { height: () => 10, forestAt: () => 0 };
    const episode = exportPlayerPovEpisode(scene, flatTerrain, 11, { stepSec: 20 });
    expect(episode.schemaVersion).toBe("1.0-pov");
    expect(episode.frames.length).toBeGreaterThanOrEqual(5);
    expect(episode.frames.some(f => (f.nextActionDelta?.spawns.length ?? 0) > 0)).toBe(true);
    expect(episode.frames.some(f => (f.nextActionDelta?.moves.length ?? 0) > 0)).toBe(true);
  });

  test("ReplayAgentToolkit executes progressive-disclosure tool calls cleanly", () => {
    const raw = JSON.parse(readFileSync(path.resolve("public/showcase/10007718.json"), "utf8")) as SceneFile;
    const scene = prepareScene(raw);
    const flatTerrain = { height: () => 0, forestAt: () => 0 };
    let jumpedTo: number | null = null;
    const toolkit = new ReplayAgentToolkit(scene, flatTerrain, {
      bridge: {
        jumpTo: target => { jumpedTo = target.t; },
        getContext: () => ({ matchId: scene.match, time: jumpedTo ?? 0, duration: scene.duration, selectedUnitId: null, focus: [0, 0, 0], span: 1000 }),
      },
    });
    expect(REPLAY_AGENT_TOOL_SCHEMAS.map(s => s.name)).toContain("inspect_time_slice");
    const overview = toolkit.executeTool("get_match_overview") as { meta: { matchId: number }; eventCount: number };
    expect(overview.meta.matchId).toBe(10007718);
    expect(overview.eventCount).toBeGreaterThan(20);
    const evRes = toolkit.executeTool("query_events", { types: ["engagement_cluster"], limit: 5 }) as { events: { t: number }[] };
    expect(evRes.events.length).toBeGreaterThan(0);
    const slice = toolkit.executeTool("inspect_time_slice", { t: evRes.events[0].t, playerId: scene.players[0].id }) as { mode: string };
    expect(slice.mode).toBe("team_shared_fow_player_focus");
    const traced = toolkit.executeTool("trace_unit", { unitId: scene.units[0].id }) as { id: number; waypoints: unknown[] };
    expect(traced.id).toBe(scene.units[0].id);
    toolkit.executeTool("focus_camera", { t: 600, x: 2000, z: -2000 });
    expect(jumpedTo).toBe(600);
  });
});

describe("BatraceClient", () => {
  test("caches responses, extracts stealth/spec maps, rejects HTML challenges and respects 429 backoff", async () => {
    let calls = 0;
    let nowMs = 1_000_000;
    const client = new BatraceClient({
      baseUrl: "https://proxy.example/batrace",
      now: () => nowMs,
      fetchImpl: async (input) => {
        calls++;
        const url = String(input);
        if (url.endsWith("/units")) {
          return new Response(JSON.stringify({ units: [{ id: 1, name: "BTR-82", stealth: 1.5 }] }), {
            status: 200, headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/dek/specializations")) {
          return new Response(JSON.stringify({ specializations: [{ id: 3, name: "USMC" }] }), {
            status: 200, headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("blocked")) {
          return new Response("<html>challenge</html>", { status: 200, headers: { "Content-Type": "text/html" } });
        }
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "45" } });
      },
    });

    const units1 = await client.getUnitsCatalog();
    const units2 = await client.getUnitsCatalog();
    expect(calls).toBe(1);
    expect(extractUnitStealthMap(units1).get(1)).toBe(1.5);
    expect(units2).toHaveLength(1);

    const specs = await client.getSpecializationsCatalog();
    expect(extractSpecNameMap(specs).get(3)).toBe("USMC");

    await expect(client.searchPlayers("blocked")).rejects.toMatchObject({ kind: "blocked" } satisfies Partial<BatraceError>);
    await expect(client.getPlayerTrace(123)).rejects.toMatchObject({ kind: "rate_limit", retryAfterSec: 45 });
    // 冷却期内不再发请求
    const before = calls;
    await expect(client.getPlayerTrace(456)).rejects.toMatchObject({ kind: "rate_limit" });
    expect(calls).toBe(before);
    nowMs += 46_000;
  });
});
