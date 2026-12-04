import { describe, expect, it, vi } from "vitest";

import { analyzeScene } from "../src/analysis/analyzer";
import { buildTeamPovFrame, exportTeamPovEpisode, ReplayAgentToolkit } from "../src/analysis/agent-tools";
import type { ReplayControlBridge, ReplayDisplayCommand, ReplayJumpTarget, ReplayPlaybackCommand } from "../src/analysis/schema";
import { OpenAIAgentProvider, normalizeBaseUrl } from "../src/llm/openai-agent";
import { buildAssistantPrompt, type AssistantChunk } from "../src/llm/types";
import { prepareScene, type SceneFile } from "../src/replay/scene";

function makeDualTeamScene(): SceneFile {
  return {
    format: 1,
    match: 9001,
    client: "1.3.0",
    map: "TestValley",
    mapName: "测试山谷",
    duration: 300,
    winner: "alpha",
    zoneCount: 1,
    players: [
      { id: 1, name: "AlphaLead", team: "alpha" },
      { id: 2, name: "AlphaWing", team: "alpha" },
      { id: 3, name: "BravoCmd", team: "bravo" },
    ],
    units: [
      // AlphaLead 位于 (0, 0)
      { id: 10, player: 1, unit: 100, name: "M1A2", kind: "tank", cost: 350, born: 0, death: null, end: 300, track: [0, 0, 0, 0, 300, 0, 0, 0] },
      // AlphaWing 队友前出到 (1600, 0)，帮整个 Alpha 阵营点亮 Bravo 的近距前哨
      { id: 11, player: 2, unit: 101, name: "ReconScout", kind: "recon", foot: true, cost: 80, born: 0, death: null, end: 300, track: [0, 1600, 0, 0, 300, 1600, 0, 0] },
      // Bravo 前哨在 (1950, 0)：距 AlphaLead 1950m（看不太清），但距 AlphaWing 仅 350m（队友共享视野必点亮）
      { id: 20, player: 3, unit: 200, name: "T-90M", kind: "tank", cost: 340, born: 0, death: null, end: 300, track: [0, 1950, 0, 0, 300, 1950, 0, 0] },
      // Bravo 隐藏后备在 (5500, 0)：距 Alpha 任何单位 >3900m，严格隐藏于战争迷雾
      { id: 21, player: 3, unit: 201, name: "Iskander", kind: "artillery", cost: 400, born: 0, death: null, end: 300, track: [0, 5500, 0, 0, 300, 5500, 0, 0] },
    ],
    shots: [],
    missiles: [],
    ammo: {},
    deaths: [],
    control: [{ t: 40, zone: 1, owner: "alpha", players: [1] }],
    zones: [{ uid: 1, name: "AlphaZone", outline: [[0, 0], [100, 0], [100, 100], [0, 100]] }],
  };
}

describe("阵营共享视野（Team FoW POV）与 AI 辅助操控 Agent Loop", () => {
  const flatTerrain = { height: () => 0 };

  it("队友共享视野点亮近距敌军，同时所有查询工具严格屏蔽未点亮后方敌军", () => {
    const scene = prepareScene(makeDualTeamScene());
    const frame = buildTeamPovFrame(scene, flatTerrain, "alpha", 60);
    expect(frame.friendlyUnits.map(u => u.id).sort()).toEqual([10, 11]);
    expect(frame.spottedEnemies.map(u => u.id)).toEqual([20]);
    expect(frame.spottedEnemies.some(u => u.id === 21)).toBe(false);

    const ep = exportTeamPovEpisode(scene, flatTerrain, "alpha", { stepSec: 60 });
    expect(ep.schemaVersion).toBe("1.0-team-pov");
    expect(ep.playerIds).toEqual([1, 2]);
    expect(ep.frames.every(f => f.spottedEnemies.every(e => e.id !== 21))).toBe(true);

    const toolkit = new ReplayAgentToolkit(scene, flatTerrain);
    const fowCtx = { perspective: { team: "alpha" as const } };

    // 阵营 FoW 下 trace_unit 严禁泄露未点亮的 Iskander (#21)
    const hiddenTrace = toolkit.executeTool("trace_unit", { unitId: 21 }, fowCtx) as { fogFiltered: boolean; spotted: boolean };
    expect(hiddenTrace.fogFiltered).toBe(true);
    expect(hiddenTrace.spotted).toBe(false);

    // 阵营 FoW 下 inspect_time_slice 即便未传 team 也自动强制过滤未点亮敌军
    const slice = toolkit.executeTool("inspect_time_slice", { t: 60 }, fowCtx) as { mode: string; spottedEnemies: { id: number }[] };
    expect(slice.mode).toBe("team_shared_fow");
    expect(slice.spottedEnemies.map(u => u.id)).toEqual([20]);

    // 阵营 FoW 初始 Prompt 不泄露未点亮敌军名称
    const bundle = analyzeScene(scene);
    const prompt = buildAssistantPrompt({ bundle, question: "敌方主力在哪？", loop: { perspective: { team: "alpha" } } });
    expect(prompt.user).not.toContain("Iskander");
    expect(prompt.system).toContain("ALPHA 阵营共享战争迷雾视角");
  });

  it("OpenAIAgentProvider 跑通多步工具调用 + 回放辅助操作（镜头/播放/选单位/图层）并解析跳转锚点", async () => {
    const scene = prepareScene(makeDualTeamScene());
    const jumps: ReplayJumpTarget[] = [];
    const playbacks: ReplayPlaybackCommand[] = [];
    const displays: ReplayDisplayCommand[] = [];
    const selected: (number | null)[] = [];

    const bridge: ReplayControlBridge = {
      jumpTo: t => { jumps.push(t); },
      setPlayback: cmd => { playbacks.push(cmd); },
      selectUnit: id => { selected.push(id); },
      setDisplay: cmd => { displays.push(cmd); },
      getContext: () => ({
        matchId: 9001, time: 60, duration: 300, selectedUnitId: selected.at(-1) ?? null,
        focus: [0, 0, 0], span: 1200, playing: false, speed: 4, projection: "orthographic", themeId: "briefing",
      }),
    };

    const toolkit = new ReplayAgentToolkit(scene, flatTerrain, { bridge });
    const bundle = toolkit.bundle;

    let callCount = 0;
    const fakeFetch = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "set_display", arguments: JSON.stringify({ themeId: "satellite", projection: "perspective", unitLabels: true }) } },
                { id: "c2", type: "function", function: { name: "select_unit", arguments: JSON.stringify({ queryName: "M1A2", follow: true }) } },
                { id: "c3", type: "function", function: { name: "set_playback", arguments: JSON.stringify({ playing: true, speed: 2 }) } },
                { id: "c4", type: "function", function: { name: "focus_camera", arguments: JSON.stringify({ t: 40, x: 50, z: 50 }) } },
              ],
            },
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: "已为你切换至卫星透视视角、锁定 M1A2 并以 2× 播放；关键占点发生在 [00:40 @ 50,50]。",
          },
        }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;

    const provider = new OpenAIAgentProvider({
      baseUrl: normalizeBaseUrl("https://api.example.com/v1/chat/completions"),
      apiKey: "sk-test-token",
      model: "deepseek-chat",
      maxSteps: 4,
    }, fakeFetch);

    expect(provider.isConfigured()).toBe(true);
    const chunks: AssistantChunk[] = [];
    for await (const chunk of provider.ask({
      bundle,
      question: "切卫星透视，跟拍 M1A2 并看 40 秒占点",
      toolkit,
      loop: { perspective: { team: "alpha" }, allowControl: true },
    })) {
      chunks.push(chunk);
    }

    expect(callCount).toBe(2);
    expect(displays).toEqual([{ themeId: "satellite", projection: "perspective", unitLabels: true }]);
    expect(selected).toEqual([10]);
    expect(playbacks).toEqual([{ playing: true, speed: 2 }]);
    expect(jumps).toHaveLength(1);
    expect(jumps[0]).toMatchObject({ t: 40, x: 50, z: 50 });

    const final = chunks.find(c => c.done);
    expect(final?.text).toContain("卫星透视视角");
    expect(final?.anchors).toMatchObject([{ t: 40, x: 50, z: 50 }]);

    // 关闭 allowControl 时，辅助操控工具应安全拒绝而不是执行
    const denied = toolkit.executeTool("set_playback", { playing: false }, { allowControl: false }) as { ok: boolean; skipped: boolean };
    expect(denied.ok).toBe(false);
    expect(denied.skipped).toBe(true);
  });
});
