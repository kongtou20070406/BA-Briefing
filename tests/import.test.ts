// 导入回放：用虚构对局检查时钟对齐、轨迹压缩、导弹、开火、搭载、目标区易手，以及坏文件的报错。
// 期望值与 BAX 的 Rust 实现（crates/bax-engine/src/replay_scene/tests.rs）相同。

import { strToU8, zipSync } from "fflate";
import { describe, expect, test } from "vitest";

import { readArchive } from "../src/import/archive";
import { unitClass } from "../src/import/scene";
import { Reader, sizedPacket } from "../src/import/wire";
import { archive, MATCH, stream } from "./fixture";
import { statusAt } from "../src/replay/unit-status";
import { supplyLabelAt } from "../src/replay/scene";

const scene = () => readArchive(archive());

describe("readArchive", () => {
  test("header, players and clock", () => {
    const s = scene();
    expect([s.format, s.match, s.client]).toEqual([1, MATCH, "test-1"]);
    expect([s.map, s.mapName]).toEqual(["Testland", "Testland"]);
    expect(s.duration).toBe(118);
    expect(s.winner).toBe("bravo");
    expect(s.zoneCount).toBe(5);
    expect(s.players).toEqual([{ id: 11, name: "Ash", team: "alpha" }, { id: 12, name: "Birch", team: "bravo" }]);
    // 出生记录与统计里的出生时间差 2 秒，按 1.5 秒对齐：第 10 秒出生的单位落在 10.5 秒
    expect([s.units[0].id, s.units[0].born]).toEqual([20, 10.5]);
    expect(s.buildingDestructions).toEqual([[57.5, -620688562]]);
    expect(s.deaths).toEqual([[65, 0, 21], [70, 30, 20]]);
  });

  test("units take names, classes and compacted tracks", () => {
    const s = scene();
    expect(s.units).toHaveLength(3); // 未知类型的实体不进场景
    const [bmp, squad, tank] = s.units;
    expect([bmp.cost, squad.cost, tank.cost]).toEqual([0, 45, null]);
    expect(bmp.thumbnail).toBe("RU_BMP3_EPOKHA-Label.webp");
    expect(bmp.name).toBe("BMP-3M Epokha"); // 按改型选项取名
    expect([bmp.kind, bmp.type, bmp.foot, bmp.death]).toEqual(["ifv", 4, false, 70]);
    // 前 5 秒原地不动：心跳采样只留首尾（10.5、15.5 秒）；之后每秒 20 米
    expect(bmp.track.filter((_, i) => i % 4 === 0).slice(0, 3)).toEqual([10.5, 15.5, 16.5]);
    expect(bmp.track.slice(4, 8)).toEqual([15.5, 100, 10, -200]); // 场景 z 是 −Unity z
    expect([squad.kind, squad.foot, squad.type]).toEqual(["infantry", true, 2]);
    expect([tank.kind, tank.name, tank.track]).toEqual(["tank", "T-72B", [12.5, 2000, 30, -200]]);
  });

  test("ground supply spans follow deployment, confirmed landings, consumption and removal", () => {
    const supplies = scene().supplies!;
    expect(supplies).toEqual([
      { id: 80, x: 106, z: -206, born: 62.5, end: 73.5, active: [[64.5, 66], [72.5, 73.5]],
        weightKg: [[62.5, 500], [64.5, 482], [65, 461], [70.5, 580], [72.5, 400]] },
      { id: 81, x: 480, z: -811, born: 82.5, end: null, active: [], weightKg: [[75.5, 90]] },
    ]);
    expect([62, 62.5, 64.499, 64.5, 70.5, 74, 65].map(t => supplyLabelAt(supplies[0], t)))
      .toEqual([null, "Supply 500 kg", "Supply 500 kg", "Supply 482 kg", "Supply 580 kg", null, "Supply 461 kg"]);
    expect(supplyLabelAt({ ...supplies[0], weightKg: undefined }, 65)).toBe("Supply — kg");
  });

  test("only confirmed explosive supply removals produce a blast", () => {
    expect(readArchive(archive(MATCH, [20, 30, 0, 0, 0])).supplyExplosions)
      .toEqual([{ t: 73.5, x: 106, z: -206 }]);
    for (const reason of [undefined, [5, 0, 0, 0, 0], [10, 0, 0, 0, 0], [0, 0, 0, 0, 0], [20]]) {
      expect(readArchive(archive(MATCH, reason)).supplyExplosions).toEqual([]);
    }
  });

  test("unit status follows the instance clock through damage, repair and rewind", () => {
    const [vehicle, other] = scene().units;
    const at = (t: number) => statusAt(vehicle.status, false, t);
    expect(at(10).health).toBeUndefined();
    expect(at(45.499)).toMatchObject({ health: 18, stressLevel: 0 });
    expect(at(45.5)).toMatchObject({ health: 11.5, stressLevel: 2, components: [45.5, 0, 1, 0, 2] });
    expect(at(48.5).components).toEqual([48.5, 0, 0, 0, 0]);
    expect(at(49.5)).toMatchObject({ health: 14, stressLevel: 0 });
    expect(at(45.5).components).toEqual([45.5, 0, 1, 0, 2]);
    expect(other.status).toBeUndefined();
    expect(statusAt(undefined, true, 50).stressLevel).toBeNull();
  });

  test("infantry and vehicles use their respective suppression thresholds", () => {
    const track = { ...scene().units[0].status!, stress: [[1, 400], [2, 500], [3, 800]] as [number, number][] };
    expect(statusAt(track, true, 1).stressLevel).toBe(1);
    expect(statusAt(track, false, 1).stressLevel).toBe(0);
    expect(statusAt(track, false, 2).stressLevel).toBe(1);
    expect(statusAt(track, true, 3).stressLevel).toBe(2);
    expect(statusAt({ ...track, maxStress: 0 }, false, 2).stressImmune).toBe(true);
  });

  test("foot units ride the carrier they get out of", () => {
    const s = scene();
    // 第 10.5 秒在 BMP 旁边上车，第 40.5 秒在 BMP 停下的地方出现
    expect(s.units[1].carried).toEqual([[10.5, 40.5, 20]]);
    expect(s.units[0].carried).toEqual([]);
  });

  test("missiles, shots and ammo", () => {
    const s = scene();
    const [m] = s.missiles;
    expect([m.id, m.player, m.ammo, m.source, m.target, m.born, m.end]).toEqual([40, 12, 5, 30, 20, 50.5, 52.5]);
    expect(m.track).toEqual([50.5, 2000, 33, -200, 51.5, 1250, 25, -200]);
    expect(s.shots).toEqual([[53.5, 30, 1, 20], [54.5, 30, 4, 0, 600, 0, -250]]);
    expect(Object.entries(s.ammo).map(([id, a]) => [id, a?.kind])).toEqual([["1", "shell"], ["4", "indirect"], ["5", "missile"]]);
    expect(s.ammo["5"]?.name).toBe("TOW-2A");
  });

  test("zone control merges players until the owner changes", () => {
    expect(scene().control).toEqual([
      { t: 60.5, zone: 7, owner: "alpha", players: [11, 12] },
      { t: 90.5, zone: 7, owner: null, players: [12] },
    ]);
  });

  test("the scene survives a JSON round trip unchanged", () => {
    const s = scene();
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });

  test("decodes 0xd1 0x00 RadarSwitchCommand (cmd=22) including 0xff extended props", () => {
    const varint = (v: number) => {
      const out: number[] = [];
      do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v);
      return out;
    };
    const signed = (v: number) => varint(v >= 0 ? v * 2 : -v * 2 - 1);
    const envelope = (ms: number, payload: number[]) => {
      const body = [0x10, ...varint(ms), 0x1a, ...varint(payload.length), ...payload];
      return [0x0a, ...varint(body.length), ...body];
    };
    const radarSync = (netId: number, flagsByte: number) => {
      // prop 1: 0xff 0x00 0xff + 4B dummy blob; prop 2: 0x0a (UnitCommand) -> field 1 = 22 (0x16), field 2 = 5B [flags,0,0,0,0]
      const cmdBlob = [0x08, 22, 0x12, 5, flagsByte, 0, 0, 0, 0];
      const inner = [
        ...varint(1), // entityCount = 1
        ...signed(netId),
        ...varint(2), // propCount = 2
        0xff, 0x00, 0xff, 4, 1, 2, 3, 4, // extended 0xff prop
        0x0a, ...varint(cmdBlob.length), ...cmdBlob, // RadarSwitchCommand
      ];
      return [0xd1, 0x00, inner.length & 0xff, (inner.length >> 8) & 0xff, ...inner];
    };

    const baseStream = stream();
    // 单位 20 在 30.5s 开雷达 (0x03 static ON)，在 45.5s 关雷达 (0x02 static OFF)，在 60.5s 再开 (0x01 mobile ON)
    const extra = Uint8Array.from([
      ...envelope(32000, radarSync(20, 0x03)),
      ...envelope(47000, radarSync(20, 0x02)),
      ...envelope(62000, radarSync(20, 0x01)),
    ]);
    const merged = new Uint8Array(baseStream.length + extra.length);
    merged.set(baseStream, 0);
    merged.set(extra, baseStream.length);

    const json = (v: unknown) => strToU8(JSON.stringify(v));
    const zip = zipSync({
      "manifest.json": json({ formatVersion: 1, replayModelPath: "model.json", metadataPath: "meta.json", playersPath: "players.json", streamPath: "stream.bin" }),
      "model.json": json({
        Id: MATCH, ClientVersion: "test-1", Duration: 120, WinnerTeam: 1,
        Details: {
          FightStatistic: { StartTime: 1000, TotalObjectiveZonesCount: 5, Data: { 11: { UnitData: { 20: { SpawnTime: 1010, Cost: 0 }, 21: { SpawnTime: 1010, Cost: 45 } } }, 12: { UnitData: { 30: { SpawnTime: 1012 } } } } },
          UnitInfos: [{ UnitId: 3, Options: [471] }, { UnitId: 60 }, { UnitId: 9 }],
          Units: { 20: { ClientId: 11, InfoIndex: 0 }, 21: { ClientId: 11, InfoIndex: 1 }, 30: { ClientId: 12, InfoIndex: 2 } },
          UnitDeaths: [],
        },
      }),
      "meta.json": json({ mapSceneName: "Testland", mapName: "Testland", matchDurationSeconds: 118 }),
      "players.json": json({ players: [{ id: 11, name: "Ash", teamSide: "Alpha" }, { id: 12, name: "Birch", teamSide: "Bravo" }] }),
      "stream.bin": merged,
    });
    const decoded = readArchive(zip);
    expect(decoded.hasRadarTelemetry).toBe(true);
    expect(decoded.units[0].radar).toEqual([30.5, 1, 45.5, 0, 60.5, 1]);
  });
});

describe("broken files", () => {
  test("a file that is not a zip", () => {
    expect(() => readArchive(strToU8("partial"))).toThrow(/ZIP/);
  });

  test("a zip without a manifest", () => {
    expect(() => readArchive(zipSync({ "notes.txt": strToU8("hello") }))).toThrow(/manifest\.json/);
  });

  test("a newer replay format", () => {
    const zip = zipSync({ "manifest.json": strToU8(JSON.stringify({ formatVersion: 2 })) });
    expect(() => readArchive(zip)).toThrow(/格式 2/);
  });

  test("a manifest that names a missing member", () => {
    const manifest = { formatVersion: 1, replayModelPath: "model.json", metadataPath: "meta.json", playersPath: "players.json", streamPath: "stream.bin" };
    expect(() => readArchive(zipSync({ "manifest.json": strToU8(JSON.stringify(manifest)) }))).toThrow(/缺少/);
  });

  test("truncated fields and packets with a wrong length", () => {
    expect(() => new Reader(Uint8Array.of(0x08)).fields()).toThrow();
    expect(() => sizedPacket(Uint8Array.of(0xd4, 0x00, 5, 0, 1), 2)).toThrow(/长度/);
  });
});

test("unit classes follow CategoryType and Role", () => {
  expect(unitClass(0, 11)).toBe("recon");
  expect(unitClass(2, 11)).toBe("tank");
  expect(unitClass(2, 13)).toBe("ifv");
  expect(unitClass(2, 12)).toBe("transport");
  expect(unitClass(3, 14)).toBe("supply");
  expect(unitClass(3, 16)).toBe("airDefense");
  expect(unitClass(3, 133)).toBe("artillery");
  expect(unitClass(6, 0)).toBe("jet");
  expect(unitClass(null, null)).toBe("other");
});
