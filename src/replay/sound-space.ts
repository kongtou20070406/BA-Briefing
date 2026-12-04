import bank from "../replay-soundbank/bank.json";
import { sampleTrack, unitPhase, type Point3, type SceneUnit } from "./scene";
import type { Cue } from "./sound-events";
import type { ReplayStage } from "./stage";

export type MovementCue = "tracks" | "rotor";
export interface SpatialMix { gain: number; cutoff: number; pan: number; distance: number }
const reach: Record<Cue, number> = {
  select: 0, capture: 0, rifle: 770, machineGun: 870, autocannon: 1150, mortar: 1300,
  mainGun: 1500, artillery: 1850, ground: 1500, hit: 980, airburst: 1750,
  launch: 1480, destroy: 1800, bomb: 2400, nuclear: 5700, tracks: 330, rotor: 620,
};

/** Artistic mix in replay map units. Keep close transients, then roll off level and high end together. */
export function distanceMix(cue: Cue, distance: number, pan = 0): SpatialMix {
  if (!reach[cue]) return { gain: 1, cutoff: 20000, pan: 0, distance: 0 };
  const travel = Math.max(0, distance - 180);
  const gain = 1 / (1 + (travel / reach[cue]) ** 1.45);
  // A loud blast carries farther, but its sharp attack still softens across the map.
  const air = 1 / (1 + (travel / 800) ** 2);
  return { gain, cutoff: 360 + 15000 * Math.min(air, gain ** 1.4), pan, distance };
}

export class ReplayListener {
  private x = 0; private y = 0; private z = 0;
  private cosYaw = 1; private sinYaw = 0;

  update(stage: ReplayStage) {
    const d = stage.viewDistance;
    this.cosYaw = Math.cos(stage.yaw);
    this.sinYaw = Math.sin(stage.yaw);
    this.x = stage.focus.x + this.sinYaw * Math.cos(stage.tilt) * d;
    this.y = stage.focus.y + Math.sin(stage.tilt) * d;
    this.z = stage.focus.z + this.cosYaw * Math.cos(stage.tilt) * d;
  }

  mix(cue: Cue, pos: Point3) {
    const dx = pos.x - this.x, dy = pos.y - this.y, dz = pos.z - this.z;
    const distance = Math.hypot(dx, dy, dz);
    const pan = (dx * this.cosYaw - dz * this.sinYaw) / Math.max(1, distance);
    return distanceMix(cue, distance, pan * .86);
  }
}

const tracked = new Set(bank.tracked);
export function movementCue(unit: SceneUnit): MovementCue | null {
  if (unit.model === "helicopter" || unit.model === "attackHeli" || unit.model === "heavyTransportHeli" || unit.model === "rotorDrone") {
    return "rotor";
  }
  return tracked.has(unit.unit) ? "tracks" : null;
}

export function movementSpeed(unit: SceneUnit, at: number, pos: Point3, previous: Point3) {
  const before = at - .45;
  if (unitPhase(unit, at).phase !== "alive" || unitPhase(unit, before).phase !== "alive"
      || unit.breaks.some(t => t > before && t <= at)
      || !sampleTrack(unit.track, before, previous) || !sampleTrack(unit.track, at, pos)) return 0;
  const speed = Math.hypot(pos.x - previous.x, pos.y - previous.y, pos.z - previous.z) / .45;
  return speed > 1.2 && speed < (unit.air ? 170 : 45) ? speed : 0;
}
