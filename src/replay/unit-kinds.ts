// 单位画成哪种模型、放在空中还是地面。兵种（UnitClass）只看单位表的 CategoryType 与 Role，
// 同一兵种里形态可以差很远：侦察类有徒步小队、侦察坦克、侦察步战和无人机，火炮类有自行榴弹炮、火箭炮和迫击炮，
// “其他”类有指挥车、气球和舰船。这里再按单位表的 Type 与 Role 细分。不依赖 three，单元测试直接导入。

import type { UnitClass } from "./unit-class";

/** 同一兵种下按单位表区分的模型变体。 */
export type UnitVariant =
  | "reconFoot" | "assaultInfantry" | "sniperTeam" | "manpadsTeam" | "atgmTeam" | "specOps"
  | "reconTank" | "reconIfv" | "atgmCarrier" | "mlrs" | "mortar" | "tacticalMissile" | "shorad"
  | "rotorDrone" | "attackHeli" | "heavyTransportHeli"
  | "drone" | "attackJet" | "bomber" | "transportPlane";

/** 单位表的 Type 字段。 */
export const UnitType = { Foot: 2, Vehicle: 4, Rotary: 8, FixedWing: 16, Ship: 32 } as const;
/** 单位表 Role 字段的值，名称按同一 Type、Role 下的单位归纳。 */
const Role = {
  Ifv: 10, Tank: 11, AntiTank: 13, Supply: 14, ShortRangeAir: 16,
  Infantry: 30, Assault: 31, ReconFoot: 32, Sniper: 33, Manpads: 34, AtgmFoot: 35, SpecOps: 36,
  ScoutHeli: 70, HeavyHeli: 72, AttackHeli: 73, Uav: 100,
  Mlrs: 130, Mortar: 131, TacticalMissile: 132,
  AttackJet: 160, StrikeJet: 161, Bomber: 162, TransportPlane: 163,
} as const;

/**
 * 各类单位的最大合理速度（米每秒），用来区分快速移动和瞬移（下车、进楼、出生点调整）。
 * 取值远高于回放里实测的正常速度：车辆约 20、直升机约 80、固定翼约 200～400 米每秒。
 */
export function maxSpeedOf(type: number) {
  switch (type) {
    case UnitType.Foot: return 30;
    case UnitType.Rotary: return 200;
    case UnitType.FixedWing: return 1000;
    default: return 60;
  }
}

/** 旋翼与固定翼（含无人机、气象气球）在空中：按回放高度放置，不贴地、不进林、不留残骸。 */
export const isAirborneType = (type: number) => type === UnitType.Rotary || type === UnitType.FixedWing;

/**
 * 少数单位在游戏数据表中的 Role 与实际外形差异明显（如 2S40 Floks / Vena / Nona 系列为轮式/炮塔自行迫榴炮而非方箱迫击炮，
 * MH-6 / SOAR 黑鹰为常规单旋翼而非双旋翼重型运输直升机，AC-130 为四发炮艇机，Stryker MGS 为 105mm 炮塔机动炮），
 * 这里按单位表 ID 精确覆写模型外形，同时保持缺省 unitId 时与原按 Role 分派完全兼容。
 */
const UNIT_MODEL_OVERRIDES: Readonly<Record<number, UnitClass | UnitVariant>> = {
  // 自行迫榴炮（长身管炮塔/卡车底盘，视觉更接近自行火炮而非高仰角方箱迫击炮）
  207: "artillery", // 2S9 Nona-S
  210: "artillery", // 2S31 Vena
  218: "artillery", // 2S23 Nona-SVK
  382: "artillery", // 2S39 Magnolia
  635: "artillery", // 2S40 Floks
  // 扫雷破障两栖履带车（非迫击炮）
  391: "ifv", // AAVP MICLIC
  // 105mm 炮塔机动炮（非反坦克导弹车）
  24: "tank", // Stryker MGS
  // 轻/中型特种运输直升机（单旋翼，非双旋翼重型 CH-47 / Mi-26）
  79: "helicopter", // MH-6 Little Bird
  260: "helicopter", // MH-60X Silent Hawk
  262: "helicopter", // MH-60M SOAR
  273: "helicopter", // Ka-29
  // 四发螺旋桨炮艇机（C-130 机体，非双垂尾 A-10）
  301: "transportPlane", // AC-130
};

/**
 * 画哪个模型：先按单位 ID 纠偏少数外形特例，再按 Type 分出徒步、旋翼、固定翼，再在车辆里按 Role 细分。role 未知时传 -1。
 * 舰船和其余无法归类的单位用“其他”的标记。
 */
export function modelKindOf(kind: UnitClass, type: number, role: number, unitId?: number): UnitClass | UnitVariant {
  if (unitId !== undefined && unitId in UNIT_MODEL_OVERRIDES) return UNIT_MODEL_OVERRIDES[unitId];
  switch (type) {
    case UnitType.Foot:
      if (role === Role.Sniper) return "sniperTeam";
      if (role === Role.SpecOps) return "specOps";
      if (role === Role.Manpads) return "manpadsTeam";
      if (role === Role.AtgmFoot) return "atgmTeam";
      if (role === Role.Assault) return "assaultInfantry";
      return kind === "recon" || role === Role.ReconFoot ? "reconFoot" : "infantry";
    case UnitType.Rotary:
      if (kind !== "helicopter" || role === Role.Uav) return "rotorDrone";
      if (role === Role.AttackHeli || role === Role.ScoutHeli) return "attackHeli";
      if (role === Role.HeavyHeli) return "heavyTransportHeli";
      return "helicopter";
    case UnitType.FixedWing:
      // 气象气球也是“其他”类的无人机角色，画成悬空的标记
      if (kind === "other") return "other";
      if (kind === "recon" || role === Role.Uav) return "drone";
      if (role === Role.Bomber) return "bomber";
      if (role === Role.TransportPlane) return "transportPlane";
      if (role === Role.AttackJet || role === Role.StrikeJet) return "attackJet";
      return "jet";
  }
  switch (kind) {
    case "recon":
      return role === Role.Tank ? "reconTank" : role === Role.Ifv ? "reconIfv" : "recon";
    case "ifv":
      return role === Role.AntiTank ? "atgmCarrier" : "ifv";
    case "artillery":
      if (role === Role.Mlrs) return "mlrs";
      if (role === Role.Mortar) return "mortar";
      if (role === Role.TacticalMissile) return "tacticalMissile";
      return "artillery";
    case "airDefense":
      // 远程防空（Role 15）用原来的防空模型
      return role === Role.ShortRangeAir ? "shorad" : "airDefense";
    case "other":
      // 指挥车、训练靶车：形态按 Role 借用坦克、步战、运输车
      if (type !== UnitType.Vehicle) return "other";
      return role === Role.Tank ? "tank" : role === Role.Ifv ? "ifv" : role === Role.Supply ? "transport" : "other";
  }
  return kind;
}
