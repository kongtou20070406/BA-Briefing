import { describe, expect, it } from "vitest";

import {
  buildBattlefieldImpulse,
  buildNoiseSamples,
  buildWarmCurve,
  computeAcousticSend,
  CUE_PROFILES,
} from "../src/replay/sound-dsp";
import { distanceMix, movementCue } from "../src/replay/sound-space";
import type { SceneUnit } from "../src/replay/scene";

describe("战场音频 DSP 升级与空间声学参数", () => {
  it("立体声室外山谷脉冲响应左右耳独立、能量有界且单调衰减", () => {
    const ir = buildBattlefieldImpulse(24000, 1.5);
    expect(ir.left.length).toBe(36000);
    expect(ir.right.length).toBe(36000);
    // 左右耳不能完全相同，保证空间宽度
    let diff = 0;
    for (let i = 0; i < 4000; i++) diff += Math.abs(ir.left[i] - ir.right[i]);
    expect(diff).toBeGreaterThan(1);
    // 尾段衰减远小于前段
    const rms = (arr: Float32Array, a: number, b: number) => {
      let s = 0;
      for (let i = a; i < b; i++) s += arr[i] * arr[i];
      return Math.sqrt(s / (b - a));
    };
    expect(rms(ir.left, 0, 4000)).toBeGreaterThan(rms(ir.left, 30000, 36000) * 6);
  });

  it("噪声缓冲与软削波曲线保持在 [-1, 1] 且单调饱和", () => {
    const noise = buildNoiseSamples(16000, 1.0);
    expect(noise.length).toBe(16000);
    for (let i = 0; i < noise.length; i += 37) {
      expect(Math.abs(noise[i])).toBeLessThanOrEqual(1);
    }
    const curve = buildWarmCurve(1.5, 512);
    expect(curve[0]).toBeCloseTo(-1, 3);
    expect(curve[511]).toBeCloseTo(1, 3);
    expect(curve[256]).toBeGreaterThanOrEqual(-0.02);
    expect(curve[256]).toBeLessThanOrEqual(0.02);
  });

  it("远距炮火混响发送更高且带有合理声速传播延迟，UI 音效零延迟", () => {
    const near = computeAcousticSend("mainGun", 180);
    const far = computeAcousticSend("mainGun", 2200);
    expect(far.wet).toBeGreaterThan(near.wet);
    expect(far.delaySec).toBeGreaterThan(0.1);
    expect(far.delaySec).toBeLessThanOrEqual(0.28);

    const ui = computeAcousticSend("select", 2000);
    expect(ui.delaySec).toBe(0);
    expect(CUE_PROFILES.mainGun.lowShelfBoost).toBeGreaterThan(CUE_PROFILES.rifle.lowShelfBoost);
    expect(CUE_PROFILES.bomb.reverbWeight).toBeGreaterThan(CUE_PROFILES.select.reverbWeight);
    expect(distanceMix("artillery", 1200).distance).toBe(1200);
  });

  it("细分后的所有旋翼机型（武装/重型/无人直升机）均正确匹配旋翼空间音效", () => {
    const stub = (model: SceneUnit["model"]) => ({ model, unit: 99999 }) as unknown as SceneUnit;
    expect(movementCue(stub("helicopter"))).toBe("rotor");
    expect(movementCue(stub("attackHeli"))).toBe("rotor");
    expect(movementCue(stub("heavyTransportHeli"))).toBe("rotor");
    expect(movementCue(stub("rotorDrone"))).toBe("rotor");
  });
});
