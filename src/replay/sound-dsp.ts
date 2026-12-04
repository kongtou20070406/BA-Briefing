// 写实战场声学后处理（纯声学空间与母带处理，无合成器振荡器音色）：
// 搭配真实录制 CC0 / 公有领域枪炮、爆炸、旋翼与履带样本库（combat.ogg），提供：
// 1. 立体声室外开阔地/山谷脉冲响应卷积混响（近距干脆、远距厚重回荡）；
// 2. 适度压缩的声速传播延迟，保留远方重炮“先见闪光后闻雷声”的空间层次；
// 3. 轻度母带软饱和与限幅，避免大集群齐射破音，同时保持真实枪炮瞬态冲击力。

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

export interface CueAcousticProfile {
  /** 送入室外混响总线的基准权重 */
  reverbWeight: number;
  /** 对真实录制样本的混音电平修整 */
  sampleTrim: number;
  /** 允许的微小音高随机扰动（打破连发机械重复感，克制在真实物理范围内） */
  pitchSpread: number;
  /** 低频地面冲击补偿增益（0 表示不额外低频加重；仅用于重炮/航弹/核爆的真实低频滚降补偿，非振荡器合成） */
  lowShelfBoost: number;
}

export const CUE_PROFILES: Record<Cue, CueAcousticProfile> = {
  select: { reverbWeight: 0.04, sampleTrim: 0.58, pitchSpread: 0.015, lowShelfBoost: 0 },
  capture: { reverbWeight: 0.12, sampleTrim: 0.72, pitchSpread: 0, lowShelfBoost: 0 },
  rifle: { reverbWeight: 0.28, sampleTrim: 0.72, pitchSpread: 0.07, lowShelfBoost: 0 },
  machineGun: { reverbWeight: 0.34, sampleTrim: 0.78, pitchSpread: 0.06, lowShelfBoost: 0 },
  autocannon: { reverbWeight: 0.44, sampleTrim: 0.86, pitchSpread: 0.05, lowShelfBoost: 1.5 },
  mortar: { reverbWeight: 0.52, sampleTrim: 0.88, pitchSpread: 0.05, lowShelfBoost: 2.0 },
  mainGun: { reverbWeight: 0.62, sampleTrim: 0.94, pitchSpread: 0.045, lowShelfBoost: 2.8 },
  artillery: { reverbWeight: 0.72, sampleTrim: 0.96, pitchSpread: 0.04, lowShelfBoost: 3.4 },
  launch: { reverbWeight: 0.46, sampleTrim: 0.88, pitchSpread: 0.05, lowShelfBoost: 1.8 },
  hit: { reverbWeight: 0.34, sampleTrim: 0.84, pitchSpread: 0.07, lowShelfBoost: 1.0 },
  ground: { reverbWeight: 0.66, sampleTrim: 0.92, pitchSpread: 0.05, lowShelfBoost: 2.8 },
  airburst: { reverbWeight: 0.68, sampleTrim: 0.88, pitchSpread: 0.06, lowShelfBoost: 1.0 },
  destroy: { reverbWeight: 0.74, sampleTrim: 0.96, pitchSpread: 0.045, lowShelfBoost: 3.2 },
  bomb: { reverbWeight: 0.84, sampleTrim: 1.0, pitchSpread: 0.04, lowShelfBoost: 4.0 },
  nuclear: { reverbWeight: 0.92, sampleTrim: 1.05, pitchSpread: 0.015, lowShelfBoost: 5.0 },
  tracks: { reverbWeight: 0.16, sampleTrim: 0.64, pitchSpread: 0, lowShelfBoost: 1.5 },
  rotor: { reverbWeight: 0.26, sampleTrim: 0.72, pitchSpread: 0, lowShelfBoost: 1.2 },
};

/** 计算空间混响发送比例与声速延迟（远距离火炮/爆炸带轻微延迟与更厚山谷回响）。 */
export function computeAcousticSend(cue: Cue, distance: number): { wet: number; delaySec: number } {
  const profile = CUE_PROFILES[cue];
  if (cue === "select" || cue === "capture" || distance <= 0) {
    return { wet: profile.reverbWeight * 0.35, delaySec: 0 };
  }
  const distFactor = Math.min(1, Math.max(0, (distance - 160) / 2400));
  const wet = Math.min(0.84, profile.reverbWeight * (0.20 + 0.80 * distFactor));
  // 适度压缩声速延迟上限（<= 0.26s），既有远近层次感又不让画面与声音脱节
  const delaySec = cue === "tracks" || cue === "rotor" ? 0 : Math.min(0.26, Math.max(0, (distance - 220) / 3800));
  return { wet, delaySec };
}
