// 一场对局的逐帧绘制：单位、轨迹、导弹与开火、击毁扩散圈、目标区归属和击毁字幕。
// 只负责往各图层里添加内容；图层的 begin/end、镜头与控件由调用方（viewer.ts、预览页）管理。
// 取样只依赖当前时间，播放、拖动、倒放得到同一画面。

import { Color, Vector3 } from "three";

import bank from "../replay-soundbank/bank.json";
import { FLASH_SECONDS, IMPACT_SECONDS, NUCLEAR_SECONDS, PULSE_SECONDS, type EffectLayer } from "./effects";
import { projectileKinds, type ModelKind, type ProjectileKind } from "./models";
import type { ObjectiveLayer, ZoneOwner } from "./objectives";
import { projectileStyle, type ProjectileLayer } from "./projectiles";
import { flightAt, heading, lastBreak, lowerBound, sampleTrack, shotFlight, unitPhase, type Flight, type Point3, type ReplayScene, type SceneMissile, type SceneUnit } from "./scene";
import type { ReplayTerrain } from "./terrain";
import type { PlayerStyle, ReplayTheme } from "./theme";
import { appendTrail, type TrailLayer } from "./trails";
import type { UnitLayer } from "./unit-layer";

const nuclearAmmo = new Set<number>(bank.nuclear);

export interface MatchLayers {
  units: UnitLayer;
  trails: TrailLayer;
  projectiles: ProjectileLayer;
  effects: EffectLayer;
  zones: ObjectiveLayer;
  terrain: ReplayTerrain;
}

export interface MatchOptions { trails: boolean; shots: boolean; bullets: boolean; cover: boolean; garrison: boolean }

/** 开火记录里最长的飞行时间加落点/核爆特效时长：更早的开火不必再看。 */
const SHOT_WINDOW = 60 + NUCLEAR_SECONDS;

export const clock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export class MatchPlayback {
  readonly modelKind = new Map<number, ModelKind>();
  private styles = new Map<number, PlayerStyle>();
  private colors = new Map<number, Color>();
  private kindColors = {} as Record<ProjectileKind, Color>;
  private wreck = new Color();
  private team = new Map<number, string>();
  private objectiveAlphaTeam: string | null = null;
  private flights = new Map<number, Flight | null>();
  private garrisons = new Map<number, Color>();
  private noGarrisons = new Map<number, Color>();
  /** 本帧驻守在建筑里的单位（信息卡用）。 */
  private inside = new Map<number, number>();
  private counts = { garrisoned: 0, carried: 0, covered: 0, wrecks: 0 };

  constructor(readonly scene: ReplayScene, private layers: MatchLayers) {
    layers.terrain.setBuildingDestructions(scene.buildingDestructions);
    for (const u of scene.units) this.modelKind.set(u.id, u.model);
    for (const p of scene.players) this.team.set(p.id, p.team);
    for (const k of projectileKinds) this.kindColors[k] = new Color();
  }

  setStyles(styles: Map<number, PlayerStyle>, theme: ReplayTheme, observer: number | null, absoluteTeamColors = false) {
    this.styles = styles;
    this.colors = new Map([...styles].map(([id, s]) => [id, new Color(s.color)]));
    for (const k of projectileKinds) this.kindColors[k].set(theme.projectile[k]);
    this.wreck.set(theme.unit.wreck);
    this.objectiveAlphaTeam = absoluteTeamColors ? "alpha" : observer === null ? null : this.team.get(observer) ?? null;
    this.garrisons.clear();
  }

  /** 单位在 t 时刻的视觉位置：地面单位贴视觉地表，空中单位按同一起伏增量抬升以保真实离地高度。 */
  position = (u: SceneUnit, t: number, out: Point3) => {
    if (!sampleTrack(u.track, t, out)) return false;
    out.y = u.air ? this.layers.terrain.liftY(out.x, out.y, out.z) : this.layers.terrain.height(out.x, out.z);
    return true;
  };

  private ground = (x: number, z: number) => this.layers.terrain.height(x, z);

  private flight(index: number) {
    let f = this.flights.get(index);
    if (f === undefined) {
      f = shotFlight(this.scene, this.scene.shots[index], this.position, this.ground);
      this.flights.set(index, f);
    }
    return f;
  }

  private ammoKind(id: number): ProjectileKind {
    return this.scene.ammo.get(id)?.kind ?? "missile";
  }

  private isNuclear(id: number): boolean {
    return nuclearAmmo.has(id) || /\b(nuke|nuclear)\b/i.test(this.scene.ammo.get(id)?.name ?? "");
  }

  /** 判断核弹头是真正引爆（贴地/末段俯冲或周边短时集群阵亡）而非高空被防空拦截。 */
  private nuclearDetonated(m: SceneMissile, endRaw: Point3): boolean {
    let terminalY = endRaw.y;
    const i = m.track.length - 4;
    if (i >= 4 && m.track[i] > m.track[i - 4]) {
      const dt = Math.min(0.25, Math.max(0, m.end - m.track[i]));
      terminalY += Math.min(0, m.track[i + 2] - m.track[i - 2]) * dt / (m.track[i] - m.track[i - 4]);
    }
    if (terminalY < this.layers.terrain.rawHeight(endRaw.x, endRaw.z) + 45) return true;
    const deaths = this.scene.deaths;
    for (let k = lowerBound(deaths, m.end - 0.6, d => d[0]); k < deaths.length && deaths[k][0] <= m.end + 0.8; k++) {
      const u = this.scene.byId.get(deaths[k][2]);
      if (u && sampleTrack(u.track, deaths[k][0], back) && Math.hypot(back.x - endRaw.x, back.z - endRaw.z) < 360) return true;
    }
    return false;
  }

  /** 战报使用队伍本身的颜色，独立查看器按观察者所在一方换算。 */
  zoneOwner(zone: number, t: number): ZoneOwner {
    let owner: string | null = null;
    for (const c of this.scene.control) {
      if (c.t > t) break;
      if (c.zone === zone) owner = c.owner;
    }
    return owner === null ? "neutral" : owner === this.objectiveAlphaTeam ? "alpha" : "bravo";
  }

  label(id: number) {
    const u = this.scene.byId.get(id);
    if (!u) return "";
    return `${this.styles.get(u.player)?.label ?? ""} ${u.name}`.trim();
  }

  draw(t: number, worldPerPixel: number, theme: ReplayTheme, opts: MatchOptions, hiddenUnits?: ReadonlySet<number>) {
    const { units, terrain, effects, zones } = this.layers;
    terrain.sampleBuildings(t);
    const wpp = worldPerPixel;
    this.garrisons.clear();
    this.inside.clear();
    this.counts = { garrisoned: 0, carried: 0, covered: 0, wrecks: 0 };

    for (const u of this.scene.units) {
      const { phase, carrier } = unitPhase(u, t);
      if (phase === "absent") continue;
      if (phase === "carried") {
        this.counts.carried++;
        const c = this.scene.byId.get(carrier);
        if (c && u.id === units.selected && this.position(c, t, pos)) units.ring(u.id, pos.x, terrain.height(pos.x, pos.z), pos.z, 10);
        continue;
      }
      const air = u.air;
      const at = phase === "wreck" ? u.death! : t;
      if (!sampleTrack(u.track, at, raw)) continue;
      const ground = terrain.height(raw.x, raw.z);
      const selected = u.id === units.selected;
      const color = this.colors.get(u.player) ?? this.wreck;
      const kind = this.modelKind.get(u.id)!;
      if (phase === "wreck") {
        // 击落的飞机不留残骸：坠落位置不在回放里
        if (air) continue;
        this.counts.wrecks++;
        units.add({ id: u.id, kind, position: pos.set(raw.x, ground, raw.z), ground, yaw: heading(u.track, at), color: this.wreck, fade: theme.unit.wreckOpacity, bare: true, air: false });
        continue;
      }
      if (u.foot && opts.garrison) {
        const b = terrain.buildingAt(raw.x, raw.y, raw.z);
        if (b >= 0) {
          this.counts.garrisoned++;
          this.inside.set(u.id, b);
          // 一栋楼里有几方的人时，先到者的颜色；本机优先
          if (!this.garrisons.has(b) || this.styles.get(u.player)?.role === "self") this.garrisons.set(b, color);
          const f = terrain.building(b)!;
          const r = Math.max(f.hx, f.hz);
          units.ring(u.id, f.x, f.base, f.z, r * 1.25);
          units.pickable(u.id, f.x, f.top, f.z, r);
          continue;
        }
      }
      pos.set(raw.x, air ? terrain.liftY(raw.x, raw.y, raw.z) : ground, raw.z);
      // 林地：周围约 9 米见方里林地占六成以上算完全隐蔽，填充降低并缓慢闪烁
      let cover = 0;
      if (!air && opts.cover && terrain.cover) {
        cover = Math.min(1, terrain.cover.forest(raw.x, raw.z) * 1.6);
        if (cover > 0) this.counts.covered++;
      }
      const fogHidden = hiddenUnits?.has(u.id) ?? false;
      const size = units.add({
        id: u.id, kind, position: pos, ground, yaw: heading(u.track, t), color, cover, air,
        scale: selected ? 1.25 : 1,
        fade: fogHidden ? 0.22 : 1,
      });
      if (opts.trails) {
        trailUnit = u;
        trailFloor = Math.max(u.born, lastBreak(u, t));
        trailAir = air;
        trailTerrain = terrain;
        const seconds = u.model === "jet" || u.model === "bomber" ? theme.trail.jetSeconds : air ? theme.trail.airSeconds : theme.trail.groundSeconds;
        const width = theme.trail.glowPx * wpp * (selected ? 1.45 : 1);
        const trailGain = theme.trail.gain * (1 - 0.35 * cover) * (fogHidden ? 0.16 : 1);
        appendTrail(this.layers.trails, unitAt, t, seconds, color, width, trailGain, 12, air ? 0 : 1.5 + 2 * wpp, size * theme.trail.head);
      }
    }
    terrain.setGarrisons(opts.garrison ? this.garrisons : this.noGarrisons);

    if (opts.shots) {
      this.drawMissiles(t, wpp, theme);
      this.drawShots(t, wpp, theme, opts.bullets);
    }

    // 击毁扩散圈
    for (let i = lowerBound(this.scene.deaths, t - PULSE_SECONDS, d => d[0]); i < this.scene.deaths.length; i++) {
      const [at, , victim] = this.scene.deaths[i];
      if (at > t) break;
      const v = this.scene.byId.get(victim);
      if (v && t - at < PULSE_SECONDS && this.position(v, at, pos)) effects.pulse(pos, t - at);
    }

    for (const z of this.scene.zones) zones.setOwner(z.uid, this.zoneOwner(z.uid, t));
  }

  private drawMissiles(t: number, wpp: number, theme: ReplayTheme) {
    const { projectiles, effects, trails } = this.layers;
    for (const m of this.scene.missiles) {
      if (m.born > t) break;
      const nuke = this.isNuclear(m.ammo);
      const maxAge = nuke ? NUCLEAR_SECONDS : IMPACT_SECONDS;
      if (t >= m.end + maxAge) continue;
      const kind = this.ammoKind(m.ammo);
      const style = projectileStyle[kind];
      if (t - m.born < FLASH_SECONDS && sampleTrack(m.track, m.born, pos)) {
        pos.y = this.layers.terrain.liftY(pos.x, pos.y, pos.z);
        effects.flash(pos, t - m.born, style.flash);
      }
      if (t < m.end) {
        sampleTrack(m.track, t, pos);
        sampleTrack(m.track, Math.max(m.born, t - 0.05), back);
        pos.y = this.layers.terrain.liftY(pos.x, pos.y, pos.z);
        back.y = this.layers.terrain.liftY(back.x, back.y, back.z);
        projectiles.add(kind, pos, dir.subVectors(pos, back));
        trailTrack = m.track;
        trailFloor = m.born;
        trailTerrain = this.layers.terrain;
        appendTrail(trails, trackAt, t, style.trailSeconds, this.kindColors[kind], theme.trail.glowPx * style.width * wpp, style.gain, 10);
      } else if (sampleTrack(m.track, m.end, raw)) {
        const age = t - m.end;
        if (nuke && this.nuclearDetonated(m, raw)) {
          pos.set(raw.x, this.layers.terrain.height(raw.x, raw.z), raw.z);
          effects.nuclear(pos, Math.max(this.scene.ammo.get(m.ammo)?.aoe ?? 280, 260), age);
        } else if (age < IMPACT_SECONDS) {
          pos.set(raw.x, this.layers.terrain.liftY(raw.x, raw.y, raw.z), raw.z);
          effects.impact(pos, this.scene.ammo.get(m.ammo)?.aoe ?? 0, age);
        }
      }
    }
  }

  private drawShots(t: number, wpp: number, theme: ReplayTheme, bullets: boolean) {
    const { projectiles, effects, trails } = this.layers;
    const shots = this.scene.shots;
    for (let i = lowerBound(shots, t - SHOT_WINDOW, s => s.t); i < shots.length && shots[i].t <= t; i++) {
      const s = shots[i];
      const kind = this.ammoKind(s.ammo);
      if (kind === "bullet" && !bullets) continue;
      const age = t - s.t;
      const f = this.flight(i);
      if (!f) continue;
      const style = projectileStyle[kind];
      if (age < FLASH_SECONDS) effects.flash(f.from, age, style.flash);
      if (age < f.duration) {
        if (f.apex > 0 || f.drop) effects.mark(f.to, Math.max(f.aoe, 4), age / f.duration, this.kindColors[kind]);
        flightAt(f, age / f.duration, pos);
        flightAt(f, Math.max(0, age - 0.03) / f.duration, back);
        flightAt(f, Math.min(f.duration, age + 0.03) / f.duration, ahead);
        projectiles.add(kind, pos, dir.subVectors(ahead, back));
        trailFlight = f;
        trailStart = s.t;
        appendTrail(trails, flightTrail, t, Math.min(style.trailSeconds, f.duration), this.kindColors[kind], theme.trail.glowPx * style.width * wpp, style.gain, kind === "bullet" ? 2 : 8);
      } else if (kind !== "bullet") {
        const impAge = age - f.duration;
        if (this.isNuclear(s.ammo) && impAge < NUCLEAR_SECONDS) {
          effects.nuclear(f.to, Math.max(f.aoe, 260), impAge);
        } else if (impAge < IMPACT_SECONDS) {
          effects.impact(f.to, Math.max(f.aoe, 2), impAge);
        }
      }
    }
  }

  /** 信息卡上的状态。 */
  status(id: number, t: number) {
    const u = this.scene.byId.get(id);
    if (!u) return "";
    const { phase, carrier } = unitPhase(u, t);
    if (phase === "carried") return `乘坐 ${this.scene.byId.get(carrier)?.name ?? "载具"}`;
    if (phase === "wreck" || (u.death !== null && t >= u.death)) return `已被击毁（${clock(u.death!)}）`;
    if (phase === "absent") return t < u.born ? `${clock(u.born)} 部署` : "已离场";
    if (this.inside.has(id)) return "驻守建筑";
    if (!u.air && sampleTrack(u.track, t, raw) && (this.layers.terrain.cover?.forest(raw.x, raw.z) ?? 0) > 0.3) return "在林地里";
    return "在场";
  }

  get stats() { return this.counts; }
}

// 轨迹取样函数共用的临时状态：每帧要画几百条轨迹，不为每条新建闭包
const pos = new Vector3(), raw = new Vector3(), back = new Vector3(), ahead = new Vector3(), dir = new Vector3();
let trailUnit: SceneUnit = null as unknown as SceneUnit;
let trailFloor = 0;
let trailAir = false;
let trailTerrain: ReplayTerrain = null as unknown as ReplayTerrain;
let trailTrack: Float32Array = new Float32Array();
let trailFlight: Flight = null as unknown as Flight;
let trailStart = 0;

function unitAt(time: number, out: Vector3) {
  if (time < trailFloor || !sampleTrack(trailUnit.track, time, out)) return false;
  out.y = trailAir ? trailTerrain.liftY(out.x, out.y, out.z) : trailTerrain.height(out.x, out.z);
  return true;
}
function trackAt(time: number, out: Vector3) {
  if (time < trailFloor || !sampleTrack(trailTrack, time, out)) return false;
  out.y = trailTerrain.liftY(out.x, out.y, out.z);
  return true;
}
function flightTrail(time: number, out: Vector3) {
  if (time < trailStart) return false;
  flightAt(trailFlight, (time - trailStart) / trailFlight.duration, out);
  return true;
}
