// 单位模型的分派与建模约束（BAX 的 docs/guides/replay-modeling.md）：每个单位表条目都落到一个已有模型上，
// 面数、部件数、屏幕尺寸不超出预算，模型名不和射弹弹种重名。

import { expect, test } from "vitest";

import { unitTable } from "../src/import/tables";
import { modelKindOf, modelSpecs, projectileKinds, unitModel, unitModelKinds, UnitType } from "../src/replay";
import { unitClass } from "../src/replay/unit-class";

const kindOf = (category: number, type: number, role: number) => modelKindOf(unitClass(category, role), type, role);

test("variants split by Type and Role", () => {
  expect(kindOf(1, UnitType.Foot, 30)).toBe("infantry");
  expect(kindOf(1, UnitType.Foot, 31)).toBe("assaultInfantry");
  expect(kindOf(0, UnitType.Foot, 32)).toBe("reconFoot");
  expect(kindOf(1, UnitType.Foot, 32)).toBe("reconFoot");
  expect(kindOf(0, UnitType.Foot, 33)).toBe("sniperTeam");
  expect(kindOf(1, UnitType.Foot, 33)).toBe("sniperTeam");
  expect(kindOf(1, UnitType.Foot, 34)).toBe("manpadsTeam");
  expect(kindOf(1, UnitType.Foot, 35)).toBe("atgmTeam");
  expect(kindOf(0, UnitType.Foot, 36)).toBe("specOps");
  expect(kindOf(1, UnitType.Foot, 36)).toBe("specOps");
  // 火炮类：火箭炮、迫击炮、战术导弹车和自行榴弹炮
  expect(kindOf(3, UnitType.Vehicle, 130)).toBe("mlrs");
  expect(kindOf(3, UnitType.Vehicle, 131)).toBe("mortar");
  expect(kindOf(3, UnitType.Vehicle, 132)).toBe("tacticalMissile");
  expect(kindOf(3, UnitType.Vehicle, 133)).toBe("artillery");
  // 防空类：近程一个新模型，远程沿用原来的防空模型
  expect(kindOf(3, UnitType.Vehicle, 16)).toBe("shorad");
  expect(kindOf(3, UnitType.Vehicle, 15)).toBe("airDefense");
  // 步战类里的反坦克车；侦察类的 Role 13 仍是侦察车
  expect(kindOf(2, UnitType.Vehicle, 13)).toBe("atgmCarrier");
  expect(kindOf(2, UnitType.Vehicle, 10)).toBe("ifv");
  expect(kindOf(0, UnitType.Vehicle, 13)).toBe("recon");
  // 直升机：武装、通用、重型运输与无人直升机
  expect(kindOf(5, UnitType.Rotary, 73)).toBe("attackHeli");
  expect(kindOf(5, UnitType.Rotary, 70)).toBe("attackHeli");
  expect(kindOf(5, UnitType.Rotary, 71)).toBe("helicopter");
  expect(kindOf(5, UnitType.Rotary, 72)).toBe("heavyTransportHeli");
  expect(kindOf(0, UnitType.Rotary, 70)).toBe("rotorDrone");
  expect(kindOf(5, UnitType.Rotary, 100)).toBe("rotorDrone");
  // 固定翼：攻击、轰炸、运输、通用战机与侦察无人机
  expect(kindOf(6, UnitType.FixedWing, 160)).toBe("attackJet");
  expect(kindOf(6, UnitType.FixedWing, 161)).toBe("attackJet");
  expect(kindOf(6, UnitType.FixedWing, 162)).toBe("bomber");
  expect(kindOf(6, UnitType.FixedWing, 163)).toBe("transportPlane");
  expect(kindOf(6, UnitType.FixedWing, 164)).toBe("jet");
  expect(kindOf(0, UnitType.FixedWing, 100)).toBe("drone");
  expect(kindOf(4, UnitType.FixedWing, 100)).toBe("other");
  // 没有 Role 的旧场景按兵种
  expect(kindOf(1, UnitType.Foot, -1)).toBe("infantry");
  expect(kindOf(0, UnitType.Foot, -1)).toBe("reconFoot");
  expect(kindOf(3, UnitType.Vehicle, -1)).toBe("artillery");
  expect(kindOf(0, UnitType.Vehicle, -1)).toBe("recon");
  expect(kindOf(5, UnitType.Rotary, -1)).toBe("helicopter");
  expect(kindOf(0, UnitType.Rotary, -1)).toBe("rotorDrone");
  expect(kindOf(6, UnitType.FixedWing, -1)).toBe("jet");
  expect(kindOf(0, UnitType.FixedWing, -1)).toBe("drone");
});

test("every unit in the table has a model", () => {
  expect(unitModelKinds).toHaveLength(31);
  expect(new Set(unitModelKinds).size).toBe(unitModelKinds.length);
  const used = new Set<string>();
  for (const row of unitTable.values()) {
    const kind = modelKindOf(unitClass(row.category, row.role), row.type, row.role);
    expect(unitModelKinds, `${row.name} → ${kind}`).toContain(kind);
    used.add(kind);
  }
  // 每个模型都至少代表一个单位
  for (const kind of unitModelKinds) expect(used, kind).toContain(kind);
});

test("models stay within the modelling budget", () => {
  for (const kind of unitModelKinds) {
    const model = unitModel(kind);
    const spec = modelSpecs[kind];
    expect(spec.kind).toBe(kind);
    expect(projectileKinds as string[]).not.toContain(kind);
    expect(model.triangles, kind).toBeLessThanOrEqual(220);
    expect(spec.parts.length, kind).toBeGreaterThanOrEqual(2);
    expect(spec.parts.length, kind).toBeLessThanOrEqual(6);
    // 地面单位 15～30 像素；空中单位脚下没有光斑托住，可以大一档
    expect(spec.screenPx, kind).toBeGreaterThanOrEqual(15);
    expect(spec.screenPx, kind).toBeLessThanOrEqual(spec.airborne ? 36 : 30);
  }
  for (const kind of ["assaultInfantry", "specOps"] as const) {
    expect(unitModel(kind).triangles, kind).toBeLessThanOrEqual(200);
  }
});
