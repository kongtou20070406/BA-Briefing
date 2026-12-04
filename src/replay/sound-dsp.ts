// 战场音频 DSP 与物理分层合成：
// 在原有 142KB 高压缩干声样本之上，通过纯 WebAudio 补齐：
// 1. 立体声室外山谷卷积混响（Impulse Response）与远近干湿比 / 声速传播延迟；
// 2. 重炮、爆炸、导弹发射的物理次低频冲击（Sub-bass Punch）与气浪/破片噪声尾音；
// 3. 3 段母带均衡（去 2.8kHz 廉价塑料鼻音、补 65Hz 厚度）+ 温和饱和曲线 + 开阔战场底噪。

import type { Cue } from "./sound-events";

/** 确定性伪随机，保证脉冲响应与噪声缓冲跨帧稳定无杂音。 */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 生成 2.1 秒立体声室外开阔战场/山谷脉冲响应：前 45ms 地面早反射 + 逐渐低通衰减的宽广远场尾音。 */
export function buildBattlefieldImpulse(sampleRate: number, durationSec = 2.1): { left: Float32Array; right: Float32Array } {
  const length = Math.max(1024, Math.floor(sampleRate * durationSec));
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const randL = mulberry32(0xba171e1);
  const randR = mulberry32(0xba171e2);

  // 几个模拟山坡/建筑群的稀疏早反射抽头（左右耳微错开，拉开空间宽度）
  const tapsL: [number, number][] = [[0.011, 0.34], [0.023, 0.24], [0.041, 0.17], [0.068, 0.12], [0.105, 0.08]];
  const tapsR: [number, number][] = [[0.014, 0.32], [0.029, 0.22], [0.047, 0.16], [0.076, 0.11], [0.118, 0.08]];
  for (const [t, g] of tapsL) {
    const i = Math.floor(t * sampleRate);
    if (i < length) left[i] += g;
  }
  for (const [t, g] of tapsR) {
    const i = Math.floor(t * sampleRate);
    if (i < length) right[i] += g;
  }

  // 一阶低通随时间越往后越柔和，模拟空气对远场反射高频的吸收
  let lpL = 0, lpR = 0;
  for (let i = 0; i < length; i++) {
    const frac = i / length;
    const attack = Math.min(1, i / (sampleRate * 0.022));
    const decay = Math.exp(-frac * 4.4) * (1 - 0.18 * frac);
    const alpha = 0.08 + 0.36 * (1 - frac);
    const nL = randL() * 2 - 1;
    const nR = randR() * 2 - 1;
    lpL += alpha * (nL - lpL);
    lpR += alpha * (nR - lpR);
    left[i] += lpL * decay * attack * 0.28;
    right[i] += lpR * decay * attack * 0.28;
  }
  return { left, right };
}

/** 生成 3 秒无缝循环褐噪/粉噪混合缓冲，供爆炸气浪、火箭尾焰与战场微风复用。 */
export function buildNoiseSamples(sampleRate: number, durationSec = 3): Float32Array {
  const length = Math.max(1024, Math.floor(sampleRate * durationSec));
  const out = new Float32Array(length);
  const rand = mulberry32(0x9015e33);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < length; i++) {
    const white = rand() * 2 - 1;
    b0 = 0.997 * b0 + white * 0.029;
    b1 = 0.985 * b1 + white * 0.032;
    b2 = 0.950 * b2 + white * 0.048;
    out[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.18) * 1.45));
  }
  // 首尾 20ms 交叉淡化，循环播放零咔嗒声
  const fade = Math.min(Math.floor(sampleRate * 0.02), Math.floor(length / 8));
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    out[i] = out[i] * t + out[length - fade + i] * (1 - t);
  }
  return out;
}

/** 温和软削波曲线：让大口径火炮与爆炸更有模拟影院厚度，不破音刺耳。 */
export function buildWarmCurve(drive = 1.65, size = 1024): Float32Array {
  const curve = new Float32Array(size);
  const norm = Math.tanh(drive);
  for (let i = 0; i < size; i++) {
    const x = (i * 2) / (size - 1) - 1;
    curve[i] = Math.tanh(x * drive) / norm;
  }
  return curve;
}

export interface CueSynthProfile {
  /** 叠加次低频冲击（起始 Hz、终止 Hz、时长 s、增益） */
  sub?: { f0: number; f1: number; dur: number; gain: number };
  /** 叠加过滤噪声气浪/尾焰/碎裂层 */
  noise?: { filterType: BiquadFilterType; f0: number; f1: number; q: number; attack: number; dur: number; gain: number };
  /** 送入室外混响总线的基准权重 */
  reverbWeight: number;
  /** 对原 OGG 样本的音色增益修整 */
  sampleTrim: number;
  /** 允许的音高微扰幅度（打破机械节拍重复感） */
  pitchSpread: number;
}

export const CUE_PROFILES: Record<Cue, CueSynthProfile> = {
  select: { reverbWeight: 0.06, sampleTrim: 0.72, pitchSpread: 0.02 },
  capture: { reverbWeight: 0.22, sampleTrim: 0.9, pitchSpread: 0 },
  rifle: {
    noise: { filterType: "bandpass", f0: 2100, f1: 1100, q: 1.1, attack: 0.002, dur: 0.065, gain: 0.12 },
    reverbWeight: 0.34,
    sampleTrim: 0.72,
    pitchSpread: 0.11,
  },
  machineGun: {
    noise: { filterType: "bandpass", f0: 1500, f1: 780, q: 1.0, attack: 0.003, dur: 0.085, gain: 0.15 },
    reverbWeight: 0.38,
    sampleTrim: 0.78,
    pitchSpread: 0.09,
  },
  autocannon: {
    sub: { f0: 135, f1: 52, dur: 0.12, gain: 0.24 },
    noise: { filterType: "bandpass", f0: 950, f1: 420, q: 0.9, attack: 0.003, dur: 0.14, gain: 0.18 },
    reverbWeight: 0.48,
    sampleTrim: 0.85,
    pitchSpread: 0.08,
  },
  mortar: {
    sub: { f0: 115, f1: 44, dur: 0.22, gain: 0.34 },
    noise: { filterType: "lowpass", f0: 900, f1: 280, q: 0.7, attack: 0.005, dur: 0.26, gain: 0.18 },
    reverbWeight: 0.56,
    sampleTrim: 0.85,
    pitchSpread: 0.07,
  },
  mainGun: {
    sub: { f0: 112, f1: 36, dur: 0.34, gain: 0.52 },
    noise: { filterType: "lowpass", f0: 2400, f1: 320, q: 0.8, attack: 0.002, dur: 0.38, gain: 0.32 },
    reverbWeight: 0.64,
    sampleTrim: 0.88,
    pitchSpread: 0.07,
  },
  artillery: {
    sub: { f0: 92, f1: 28, dur: 0.48, gain: 0.60 },
    noise: { filterType: "lowpass", f0: 1900, f1: 240, q: 0.75, attack: 0.004, dur: 0.58, gain: 0.36 },
    reverbWeight: 0.74,
    sampleTrim: 0.90,
    pitchSpread: 0.06,
  },
  launch: {
    sub: { f0: 96, f1: 54, dur: 0.36, gain: 0.22 },
    noise: { filterType: "bandpass", f0: 780, f1: 2150, q: 1.5, attack: 0.035, dur: 0.58, gain: 0.34 },
    reverbWeight: 0.52,
    sampleTrim: 0.82,
    pitchSpread: 0.08,
  },
  hit: {
    sub: { f0: 160, f1: 58, dur: 0.14, gain: 0.26 },
    noise: { filterType: "highpass", f0: 1200, f1: 700, q: 0.9, attack: 0.002, dur: 0.16, gain: 0.18 },
    reverbWeight: 0.40,
    sampleTrim: 0.82,
    pitchSpread: 0.10,
  },
  ground: {
    sub: { f0: 84, f1: 28, dur: 0.45, gain: 0.54 },
    noise: { filterType: "lowpass", f0: 1650, f1: 210, q: 0.7, attack: 0.004, dur: 0.54, gain: 0.36 },
    reverbWeight: 0.68,
    sampleTrim: 0.86,
    pitchSpread: 0.08,
  },
  airburst: {
    sub: { f0: 118, f1: 42, dur: 0.24, gain: 0.36 },
    noise: { filterType: "bandpass", f0: 1850, f1: 480, q: 0.9, attack: 0.002, dur: 0.36, gain: 0.30 },
    reverbWeight: 0.72,
    sampleTrim: 0.86,
    pitchSpread: 0.08,
  },
  destroy: {
    sub: { f0: 78, f1: 24, dur: 0.62, gain: 0.64 },
    noise: { filterType: "lowpass", f0: 2100, f1: 190, q: 0.8, attack: 0.005, dur: 0.82, gain: 0.40 },
    reverbWeight: 0.76,
    sampleTrim: 0.92,
    pitchSpread: 0.07,
  },
  bomb: {
    sub: { f0: 68, f1: 22, dur: 0.85, gain: 0.74 },
    noise: { filterType: "lowpass", f0: 1500, f1: 160, q: 0.7, attack: 0.006, dur: 1.15, gain: 0.44 },
    reverbWeight: 0.86,
    sampleTrim: 0.94,
    pitchSpread: 0.06,
  },
  nuclear: {
    sub: { f0: 54, f1: 18, dur: 2.2, gain: 0.90 },
    noise: { filterType: "lowpass", f0: 1200, f1: 110, q: 0.65, attack: 0.015, dur: 2.8, gain: 0.52 },
    reverbWeight: 0.95,
    sampleTrim: 1.0,
    pitchSpread: 0.02,
  },
  tracks: { reverbWeight: 0.22, sampleTrim: 0.75, pitchSpread: 0 },
  rotor: { reverbWeight: 0.32, sampleTrim: 0.78, pitchSpread: 0 },
};

/** 计算空间混响发送比例与声速延迟（远距离火炮/爆炸带轻微延迟与更厚山谷回响）。 */
export function computeAcousticSend(cue: Cue, distance: number): { wet: number; delaySec: number } {
  const profile = CUE_PROFILES[cue];
  if (cue === "select" || cue === "capture" || distance <= 0) {
    return { wet: profile.reverbWeight * 0.4, delaySec: 0 };
  }
  const distFactor = Math.min(1, Math.max(0, (distance - 150) / 2400));
  const wet = Math.min(0.88, profile.reverbWeight * (0.26 + 0.74 * distFactor));
  // 适度压缩声速延迟上限（<= 0.28s），既有远近层次感又不让画面与声音脱节
  const delaySec = cue === "tracks" || cue === "rotor" ? 0 : Math.min(0.28, Math.max(0, (distance - 220) / 3800));
  return { wet, delaySec };
}

/** 触发与原样本同步的物理合成低频/气浪子层，补足高压缩 OGG 丢失的影院厚度。 */
export function triggerPhysicalLayer(
  ctx: AudioContext,
  noiseBuffer: AudioBuffer,
  cue: Cue,
  startAt: number,
  gainScale: number,
  cutoff: number,
  dryDest: AudioNode,
  wetDest: AudioNode,
  wetSend: number,
) {
  const profile = CUE_PROFILES[cue];
  if (!profile.sub && !profile.noise) return;
  const g = Math.min(1.2, Math.max(0, gainScale));
  if (g < 0.015) return;

  if (profile.sub) {
    const { f0, f1, dur, gain } = profile.sub;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(f0, startAt);
    osc.frequency.exponentialRampToValueAtTime(Math.max(16, f1), startAt + dur);
    const peak = gain * g * 0.46;
    env.gain.setValueAtTime(0.0001, startAt);
    env.gain.linearRampToValueAtTime(peak, startAt + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
    osc.connect(env);
    env.connect(dryDest);
    osc.start(startAt);
    osc.stop(startAt + dur + 0.02);
    osc.onended = () => { osc.disconnect(); env.disconnect(); };
  }

  if (profile.noise) {
    const { filterType, f0, f1, q, attack, dur, gain } = profile.noise;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;
    const flt = ctx.createBiquadFilter();
    flt.type = filterType;
    flt.Q.value = q;
    const startFreq = Math.max(80, Math.min(cutoff * 1.15, f0));
    const endFreq = Math.max(70, Math.min(cutoff, f1));
    flt.frequency.setValueAtTime(startFreq, startAt);
    flt.frequency.exponentialRampToValueAtTime(endFreq, startAt + dur);

    const env = ctx.createGain();
    const peak = gain * g * 0.42;
    env.gain.setValueAtTime(0.0001, startAt);
    env.gain.linearRampToValueAtTime(peak, startAt + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);

    src.connect(flt).connect(env);
    env.connect(dryDest);
    if (wetSend > 0.05) {
      const send = ctx.createGain();
      send.gain.value = wetSend * 0.85;
      env.connect(send).connect(wetDest);
      src.onended = () => { src.disconnect(); flt.disconnect(); env.disconnect(); send.disconnect(); };
    } else {
      src.onended = () => { src.disconnect(); flt.disconnect(); env.disconnect(); };
    }
    const offset = (startAt * 1.37) % Math.max(0.5, noiseBuffer.duration - 0.1);
    src.start(startAt, offset, dur + 0.03);
  }
}
