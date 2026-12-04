import bank from "../replay-soundbank/bank.json";
import bankUrl from "../replay-soundbank/combat.ogg?url";
import { lowerBound, type Point3, type SceneUnit } from "./scene";
import {
  buildBattlefieldImpulse,
  buildNoiseSamples,
  buildWarmCurve,
  computeAcousticSend,
  CUE_PROFILES,
} from "./sound-dsp";
import { distanceMix, movementCue, movementSpeed, ReplayListener, type MovementCue, type SpatialMix } from "./sound-space";
import type { Cue, SoundEvent } from "./sound-events";
import type { ReplayStage } from "./stage";

// 同组共用真实时间冷却；放宽复音数并缩短轻武器冷却，让交火连贯饱满而非干瘪断音。
const mix: Record<Cue, [group: string, gap: number, priority: number]> = {
  select: ["ui", 0, 6], capture: ["capture", .48, 6], destroy: ["destroy", .24, 6],
  rifle: ["small", .11, 1], machineGun: ["small", .11, 2], autocannon: ["gun", .12, 3],
  mainGun: ["gun", .14, 4], artillery: ["gun", .15, 5], mortar: ["gun", .14, 3],
  launch: ["launch", .18, 4], hit: ["hit", .13, 2], ground: ["blast", .18, 4], airburst: ["blast", .18, 4],
  bomb: ["bomb", .20, 6], nuclear: ["nuclear", 1.2, 9], tracks: ["tracks", 0, 0], rotor: ["rotor", 0, 0],
};

const MAX_VOICES = 18;

interface Voice {
  cue: Cue;
  source: AudioBufferSourceNode;
  gain: GainNode;
  filter: BiquadFilterNode;
  stereo: StereoPannerNode;
  wetGain: GainNode | null;
  level: number;
  position: Point3 | null;
}

export class ReplayAudio {
  private ctx: AudioContext | null = null;
  private dryBus: GainNode | null = null;
  private reverbBus: ConvolverNode | null = null;
  private masterNodes: AudioNode[] = [];
  private master: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private ambientSource: AudioBufferSourceNode | null = null;
  private ambientGain: GainNode | null = null;
  private ambientFilter: BiquadFilterNode | null = null;
  private volume = 1;
  private buffer: AudioBuffer | null = null;
  private loading: Promise<void> | null = null;
  private voices = new Set<Voice>();
  private loops = new Map<MovementCue, Voice>();
  private movers: { unit: SceneUnit; cue: MovementCue }[] = [];
  private listener = new ReplayListener();
  private nextSpatial = 0;
  private last = new Map<string, number>();
  private generation = 0;
  private build: (() => SoundEvent[]) | null = null;
  private events: SoundEvent[] | null = null;

  setScene(build: (() => SoundEvent[]) | null, units: SceneUnit[] = []) {
    this.stop();
    this.build = build;
    this.events = null;
    this.movers = [];
    for (const unit of units) {
      const cue = movementCue(unit);
      if (cue) this.movers.push({ unit, cue });
    }
  }

  setVolume(value: number) {
    this.volume = value;
    if (!value) this.stop();
    if (!this.master) return;
    const { gain, context } = this.master;
    const now = context.currentTime, current = gain.value;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(current, now);
    gain.linearRampToValueAtTime(value, now + .015);
  }

  private buildAudioGraph(ctx: AudioContext) {
    // 主干总线：3 段影院战术均衡 -> 温和软饱和 -> 透明压缩限幅 -> 主音量
    const dryBus = ctx.createGain();
    dryBus.gain.value = 1;

    const subShelf = ctx.createBiquadFilter();
    subShelf.type = "lowshelf";
    subShelf.frequency.value = 90;
    subShelf.gain.value = 2.0;

    // 柔和压平 3.2kHz 刺耳枪爆峰，让连发射击自然耐听
    const harshDip = ctx.createBiquadFilter();
    harshDip.type = "peaking";
    harshDip.frequency.value = 3200;
    harshDip.Q.value = 1.0;
    harshDip.gain.value = -1.6;

    const airSmooth = ctx.createBiquadFilter();
    airSmooth.type = "highshelf";
    airSmooth.frequency.value = 9500;
    airSmooth.gain.value = -0.8;

    const saturator = ctx.createWaveShaper();
    saturator.curve = buildWarmCurve(1.25) as Float32Array<ArrayBuffer>;
    saturator.oversample = "2x";

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10;
    comp.knee.value = 10;
    comp.ratio.value = 4.0;
    comp.attack.value = 0.003;
    comp.release.value = 0.12;

    const master = ctx.createGain();
    master.gain.value = this.volume;

    // 立体声室外战场山谷卷积混响
    const ir = buildBattlefieldImpulse(ctx.sampleRate, 2.0);
    const irBuf = ctx.createBuffer(2, ir.left.length, ctx.sampleRate);
    irBuf.getChannelData(0).set(ir.left);
    irBuf.getChannelData(1).set(ir.right);
    const reverb = ctx.createConvolver();
    reverb.buffer = irBuf;

    const reverbPre = ctx.createBiquadFilter();
    reverbPre.type = "bandpass";
    reverbPre.frequency.value = 880;
    reverbPre.Q.value = 0.45;

    const reverbReturn = ctx.createGain();
    reverbReturn.gain.value = 0.54;

    // 共享 3 秒轻柔室外微风底噪（极低电平，仅在播放对局时托底）
    const noiseSamples = buildNoiseSamples(ctx.sampleRate, 3.0);
    const noiseBuf = ctx.createBuffer(1, noiseSamples.length, ctx.sampleRate);
    noiseBuf.getChannelData(0).set(noiseSamples);

    dryBus.connect(subShelf).connect(harshDip).connect(airSmooth).connect(saturator).connect(comp).connect(master).connect(ctx.destination);
    reverb.connect(reverbPre).connect(reverbReturn).connect(subShelf);

    this.dryBus = dryBus;
    this.reverbBus = reverb;
    this.master = master;
    this.noiseBuffer = noiseBuf;
    this.masterNodes = [dryBus, subShelf, harshDip, airSmooth, saturator, comp, master, reverb, reverbPre, reverbReturn];
  }

  private updateAmbient(active: boolean, viewDistance = 1800) {
    const ctx = this.ctx;
    if (!ctx || !this.noiseBuffer || !this.dryBus) return;
    if (!active || !this.volume) {
      if (this.ambientGain) {
        const now = ctx.currentTime;
        this.ambientGain.gain.setTargetAtTime(0, now, 0.12);
      }
      return;
    }
    if (!this.ambientSource) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      const flt = ctx.createBiquadFilter();
      flt.type = "lowpass";
      flt.frequency.value = 260;
      flt.Q.value = 0.6;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      src.connect(flt).connect(gain).connect(this.dryBus);
      src.start();
      this.ambientSource = src;
      this.ambientFilter = flt;
      this.ambientGain = gain;
    }
    const now = ctx.currentTime;
    const alt = Math.min(1, Math.max(0, (viewDistance - 400) / 3600));
    this.ambientFilter?.frequency.setTargetAtTime(175 + 240 * alt, now, 0.25);
    this.ambientGain?.gain.setTargetAtTime(0.022 + 0.024 * alt, now, 0.25);
  }

  async unlock() {
    if (this.volume === 0) return;
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.buildAudioGraph(this.ctx);
    }
    const ctx = this.ctx;
    const running = ctx.state === "running" ? Promise.resolve() : ctx.resume();
    this.loading ??= fetch(bankUrl).then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
      if (ctx === this.ctx) this.buffer = buffer;
    }).catch(error => { this.loading = null; throw error; });
    await Promise.all([this.loading, running]);
  }

  private fade(voice: Voice, seconds = .025) {
    const { source, gain } = voice;
    const now = gain.context.currentTime;
    const current = gain.gain.value;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(current, now);
    gain.gain.linearRampToValueAtTime(0, now + seconds);
    try { source.stop(now + seconds); } catch { /* already stopped */ }
    this.voices.delete(voice);
  }

  stop() {
    this.generation++;
    for (const voice of this.voices) this.fade(voice);
    for (const voice of this.loops.values()) this.fade(voice);
    this.loops.clear();
    this.updateAmbient(false);
    this.nextSpatial = 0;
    this.last.clear();
  }

  async audition(cue: Cue, distance = 0) {
    if (this.volume === 0) return;
    const generation = this.generation;
    await this.unlock();
    if (this.generation === generation && !document.hidden) this.play(cue, 1, distanceMix(cue, distance), 1, null);
  }

  private play(cue: Cue, level: number, spatial: SpatialMix, rate: number, position: Point3 | null, loop = false, delayOffset = 0) {
    const ctx = this.ctx;
    if (!ctx || !this.buffer || !this.dryBus || !this.reverbBus || !this.volume || ctx.state !== "running") return null;
    const priority = mix[cue][2];
    if (!loop && this.voices.size >= MAX_VOICES) {
      let lowest: Voice | null = null, value = priority;
      for (const voice of this.voices) {
        const other = mix[voice.cue][2];
        if (other < value) { lowest = voice; value = other; }
      }
      if (!lowest) return null;
      this.fade(lowest);
    }

    const profile = CUE_PROFILES[cue];
    const { wet, delaySec } = computeAcousticSend(cue, spatial.distance);
    const startAt = ctx.currentTime + (loop ? 0 : delaySec + delayOffset);

    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    const stereo = ctx.createStereoPanner();
    const filter = ctx.createBiquadFilter();
    source.buffer = this.buffer;
    source.playbackRate.value = rate;
    filter.type = "lowpass";
    filter.Q.value = .707;
    filter.frequency.value = spatial.cutoff;

    const trimmedLevel = level * profile.sampleTrim;
    gain.gain.value = loop ? 0 : trimmedLevel * spatial.gain;
    if (loop) gain.gain.setTargetAtTime(trimmedLevel * spatial.gain, ctx.currentTime, .060);
    stereo.pan.value = spatial.pan;

    let lowEq: BiquadFilterNode | null = null;
    if (profile.lowShelfBoost > 0) {
      lowEq = ctx.createBiquadFilter();
      lowEq.type = "lowshelf";
      lowEq.frequency.value = 110;
      lowEq.gain.value = profile.lowShelfBoost;
      source.connect(lowEq).connect(filter).connect(gain).connect(stereo);
    } else {
      source.connect(filter).connect(gain).connect(stereo);
    }
    stereo.connect(this.dryBus);

    let wetGain: GainNode | null = null;
    if (wet > 0.03) {
      wetGain = ctx.createGain();
      wetGain.gain.value = wet;
      stereo.connect(wetGain).connect(this.reverbBus);
    }

    const voice: Voice = { cue, source, filter, gain, stereo, wetGain, level: trimmedLevel, position };
    if (!loop) this.voices.add(voice);
    source.onended = () => {
      this.voices.delete(voice);
      source.disconnect();
      lowEq?.disconnect();
      filter.disconnect();
      gain.disconnect();
      stereo.disconnect();
      wetGain?.disconnect();
    };

    const [offset, duration] = bank.clips[cue];
    if (loop) {
      source.loop = true;
      source.loopStart = offset;
      source.loopEnd = offset + duration;
      source.start(0, offset);
    } else {
      if (cue === "rotor" || cue === "tracks") {
        const peak = trimmedLevel * spatial.gain;
        gain.gain.setValueAtTime(0, startAt);
        gain.gain.linearRampToValueAtTime(peak, startAt + .05);
        gain.gain.setValueAtTime(peak, startAt + duration - .08);
        gain.gain.linearRampToValueAtTime(0, startAt + duration);
      }
      source.start(startAt, offset, duration);
    }
    return voice;
  }

  private updateVoice(voice: Voice, spatial: SpatialMix, level: number) {
    const now = voice.gain.context.currentTime;
    voice.gain.gain.setTargetAtTime(level * spatial.gain, now, .055);
    voice.filter.frequency.setTargetAtTime(spatial.cutoff, now, .055);
    voice.stereo.pan.setTargetAtTime(spatial.pan, now, .055);
    if (voice.wetGain) {
      voice.wetGain.gain.setTargetAtTime(computeAcousticSend(voice.cue, spatial.distance).wet, now, .08);
    }
  }

  private updateMovement(at: number) {
    const best = new Map<MovementCue, { spatial: SpatialMix; level: number; rate: number }>();
    const pos = { x: 0, y: 0, z: 0 }, previous = { ...pos };
    for (const { unit, cue } of this.movers) {
      const speed = movementSpeed(unit, at, pos, previous);
      if (!speed) continue;
      const spatial = this.listener.mix(cue, pos);
      const stride = Math.min(1, speed / (cue === "tracks" ? 11 : 32));
      const level = .34 + .36 * stride;
      const other = best.get(cue);
      if (spatial.gain * level < .024 || (other && other.spatial.gain * other.level >= spatial.gain * level)) continue;
      const modelShift = unit.model === "heavyTransportHeli" ? 0.82 : unit.model === "rotorDrone" ? 1.24 : 1.0;
      best.set(cue, { spatial, level, rate: (.88 + .18 * stride) * modelShift });
    }
    for (const [cue, voice] of this.loops) {
      if (!best.has(cue)) { this.fade(voice, .14); this.loops.delete(cue); }
    }
    for (const [cue, { spatial, level, rate }] of best) {
      const voice = this.loops.get(cue);
      if (voice) {
        this.updateVoice(voice, spatial, level * CUE_PROFILES[cue].sampleTrim);
        voice.source.playbackRate.setTargetAtTime(rate, voice.source.context.currentTime, .10);
      } else {
        const created = this.play(cue, level, spatial, rate, null, true);
        if (created) this.loops.set(cue, created);
      }
    }
  }

  tick(from: number, to: number, stage: ReplayStage, shots: boolean, bullets: boolean, selected: number | null) {
    if (to <= from || !this.volume || !this.buffer || !this.ctx || !this.build || document.hidden) return;
    const events = this.events ??= this.build(), now = this.ctx.currentTime;
    this.listener.update(stage);
    this.updateAmbient(true, stage.viewDistance);
    if (now >= this.nextSpatial) {
      this.nextSpatial = now + .09;
      for (const voice of this.voices) {
        if (voice.position) this.updateVoice(voice, this.listener.mix(voice.cue, voice.position), voice.level);
      }
      this.updateMovement(to);
    }
    const picks = new Map<string, { e: SoundEvent; spatial: SpatialMix; rank: number }>();
    for (let i = lowerBound(events, from, e => e.at); i < events.length && events[i].at <= to; i++) {
      const e = events[i], [group, gap, priority] = mix[e.cue];
      if (e.at <= from || now - (this.last.get(group) ?? -Infinity) < gap) continue;
      if (!shots && e.cue !== "destroy" && e.cue !== "capture") continue;
      if (!bullets && group === "small") continue;
      const spatial = e.position ? this.listener.mix(e.cue, e.position) : distanceMix(e.cue, 0);
      const gain = e.gain * spatial.gain;
      if (gain < .022) continue;
      const rank = priority + gain + (e.unit === selected ? .7 : 0);
      if (rank > (picks.get(group)?.rank ?? -Infinity)) picks.set(group, { e, spatial, rank });
    }
    let slot = 0;
    for (const { e, spatial } of [...picks.values()].sort((a, b) => b.rank - a.rank).slice(0, 5)) {
      const spread = CUE_PROFILES[e.cue].pitchSpread;
      const hash = ((Math.round(e.at * 137) + e.unit * 31) % 19 - 9) / 9;
      const rate = spread ? 1 + hash * spread : 1;
      // 微小起音错位（0..24ms），避免齐射或同时命中叠成单声道咔嗒声
      const microOffset = slot * 0.008 + Math.abs(hash) * 0.006;
      if (this.play(e.cue, e.gain, spatial, rate, e.position, false, microOffset)) {
        this.last.set(mix[e.cue][0], now);
        slot++;
      }
    }
  }

  dispose() {
    this.setScene(null);
    try { this.ambientSource?.stop(); } catch { /* ignore */ }
    this.ambientSource?.disconnect();
    this.ambientFilter?.disconnect();
    this.ambientGain?.disconnect();
    this.ambientSource = this.ambientFilter = this.ambientGain = null;
    for (const node of this.masterNodes) node.disconnect();
    this.masterNodes = [];
    if (this.ctx) void this.ctx.close();
    this.ctx = this.dryBus = this.reverbBus = this.master = this.buffer = this.noiseBuffer = null;
  }
}
