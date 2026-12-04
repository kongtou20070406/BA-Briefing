// LLM 复盘助手与多步 Agent Loop 接口规范。
// 统一约束上帝视角 vs 阵营共享战争迷雾视角（Team FoW POV）、多轮对话历史与回放辅助操控契约。

import type { BriefingBundle, ReplayControlBridge, ReplayJumpTarget, TeamSide } from "../analysis/schema";
import type { AgentToolSchema, ReplayAgentToolkit } from "../analysis/agent-tools";
import { formatBriefingMarkdown } from "../analysis/analyzer";

export type AgentPerspective = "omniscient" | { team: TeamSide; playerId?: number };

export interface AssistantMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AssistantFocusWindow {
  tStart: number;
  tEnd: number;
  selectedUnitId?: number | null;
  playerId?: number | null;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentToolResult {
  callId: string;
  name: string;
  output: unknown;
}

export interface AgentLoopConfig {
  /** 单次提问最多允许的多步工具调用轮数，避免死循环。 */
  maxSteps: number;
  /** 限制视角：omniscient 上帝复盘视角，或绑定某方阵营共享战争迷雾（可选聚焦阵营内某位玩家）。 */
  perspective: AgentPerspective;
  /** 是否允许代理通过控制工具主动操控 3D 回放镜头、播放状态、选单位与图层。 */
  allowControl: boolean;
  /** 兼容旧字段名。 */
  allowCameraControl?: boolean;
}

export interface AssistantRequest {
  bundle: BriefingBundle;
  question: string;
  history?: readonly AssistantMessage[];
  focus?: AssistantFocusWindow;
  /** 多步 Agent Loop 工具箱；传入后代理可按需下钻查时刻/单位/视野并辅助操作回放。 */
  toolkit?: ReplayAgentToolkit;
  tools?: readonly AgentToolSchema[];
  loop?: Partial<AgentLoopConfig>;
  signal?: AbortSignal;
}

export interface AssistantChunk {
  status?: string;
  text?: string;
  toolCall?: AgentToolCall;
  toolResult?: AgentToolResult;
  anchors?: ReplayJumpTarget[];
  done?: boolean;
}

export interface BriefingAssistantProvider {
  readonly id: string;
  readonly label: string;
  /** 是否已在当前环境中就绪（例如用户已填 API Token 或指向本地端点）。 */
  isConfigured(): boolean;
  ask(request: AssistantRequest): AsyncIterable<AssistantChunk>;
}

function formatTeamFowBrief(bundle: BriefingBundle, team: TeamSide, playerId?: number): string {
  const { meta, players, teams } = bundle;
  const ownPlayers = players.filter(p => p.team === team);
  const focusPlayer = playerId !== undefined ? ownPlayers.find(p => p.id === playerId) : undefined;
  const own = teams[team];
  const lines = [
    `# 《Broken Arrow》阵营共享视野复盘摘要（${team.toUpperCase()} 阵营 FoW）`,
    `- 对局：#${meta.matchId} | 地图：${meta.mapName} | 时长：${Math.round(meta.duration)}s | 客户端：${meta.clientVersion}`,
    `- 视野边界：队友之间完全共享视野；未点亮敌军的部署、造价和路线已按战争迷雾规则隐藏。`,
    `- 己方（${team.toUpperCase()}）概览：出兵 ${own.spawnedCost} Pts · 阵亡 ${own.lostCost} Pts · 终局占点 ${own.endZones}`,
  ];
  if (focusPlayer) {
    lines.push(`- 重点扮演/评估玩家：${focusPlayer.name} (#${focusPlayer.id}) | 专精：${focusPlayer.specNames.join(" + ") || "未知"}`);
  }
  lines.push("## 己方阵营玩家（共享视野）");
  for (const p of ownPlayers) {
    lines.push(`- #${p.id} ${p.name}（${p.specNames.join("+") || "—"}）：出兵 ${p.spawnedCost} / 阵亡 ${p.lostCost}`);
  }
  const publicCaptures = bundle.events.filter(e => e.type === "zone_capture").slice(0, 20);
  if (publicCaptures.length) {
    lines.push("## 公开目标区易手记录");
    for (const ev of publicCaptures) {
      const m = Math.floor(ev.t / 60);
      const s = Math.floor(ev.t % 60);
      lines.push(`- [${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}] ${ev.summary}`);
    }
  }
  return lines.join("\n");
}

/** 构造统一系统上下文，严格区分上帝视角与阵营共享战争迷雾边界，并指导工具调用与锚点引用。 */
export function buildAssistantPrompt(request: AssistantRequest): { system: string; user: string } {
  const perspective: AgentPerspective = request.loop?.perspective ?? "omniscient";
  const allowControl = request.loop?.allowControl ?? request.loop?.allowCameraControl ?? true;
  const ctx = request.toolkit?.getViewContext?.() ?? null;

  const isFow = perspective !== "omniscient";
  const povRule = isFow
    ? `当前严格处于 **${perspective.team.toUpperCase()} 阵营共享战争迷雾视角（Team FoW POV）**（阵营内所有队友共享点亮视野，未点亮敌军不可见）`
      + (perspective.playerId !== undefined ? `，并重点站在玩家 #${perspective.playerId} 的指挥角度做决策分析。` : "。")
      + "严禁假设或推测未点亮敌军的确切型号与埋伏位置；需要核对任意时刻态势时请调用 inspect_time_slice / query_events / trace_unit。"
    : "当前为上帝复盘视角（全图实录数据），但评估玩家走位与决策失误时仍须考虑其所属阵营在实战中的共享战争迷雾盲区（可调用 check_visibility 核验能否看到敌军）。";

  const controlRule = allowControl
    ? "你可以直接调用 focus_camera、set_playback、select_unit、set_display 辅助用户操作 3D 回放（跳转时刻与坐标、播放/暂停/调倍速、选中并跟拍单位、切换正交/透视/卫星底图/兵牌等）。当用户提出查看、定位、跟拍、切视角或切换显示指令时，应主动调用对应工具执行。"
    : "当前用户已关闭 AI 自动操控，请勿假设已移动镜头，改为在回答中给出 [mm:ss] 或 [mm:ss @ x,z] 锚点供用户手动点击。";

  const viewNote = ctx
    ? `当前查看器状态：时刻 ${Math.round(ctx.time)}s / ${Math.round(ctx.duration)}s，`
      + `${ctx.playing ? "播放中" : "已暂停"}（${ctx.speed ?? 4}×），`
      + `投影=${ctx.projection ?? "orthographic"}，主题=${ctx.themeId ?? "briefing"}，`
      + `选中单位=${ctx.selectedUnitId ?? "无"}。`
    : "";

  const system = [
    "你是《Broken Arrow（断箭）》战术复盘教练兼 3D 回放操控助手。所有结论必须严格基于结构化数据与工具返回，禁止编造未出现的单位、击杀、时刻或数值。",
    povRule,
    controlRule,
    viewNote,
    "需要核实细节时优先调用工具下钻（先看事件或切片，再追踪具体单位或检查视野），不要盲猜。",
    "回答请简洁直给结论与关键数值；凡引用关键时刻或战场位置，请使用 `[mm:ss]` 或 `[mm:ss @ x,z]` 锚点格式，前端会自动渲染成一键飞镜头的按钮。",
  ].filter(Boolean).join("\n");

  const brief = isFow
    ? formatTeamFowBrief(request.bundle, perspective.team, perspective.playerId)
    : formatBriefingMarkdown(request.bundle, 48);

  const focusNote = request.focus
    ? `\n\n[关注窗口] ${Math.round(request.focus.tStart)}s - ${Math.round(request.focus.tEnd)}s`
      + (request.focus.selectedUnitId ? `，选中单位 #${request.focus.selectedUnitId}` : "")
    : "";

  return { system, user: `${brief}${focusNote}\n\n用户请求：${request.question}` };
}

/** 占位实现：未接入大模型前提示用户在复盘面板配置自备 API。 */
export class PlaceholderAssistantProvider implements BriefingAssistantProvider {
  readonly id = "placeholder";
  readonly label = "待接入 LLM 复盘助手";
  isConfigured() { return false; }
  async *ask(request: AssistantRequest): AsyncIterable<AssistantChunk> {
    void request;
    yield {
      text: "尚未配置 LLM 接口。请展开上方「接口配置」填入你的 OpenAI 兼容 Base URL、API Token 与 Model（支持 DeepSeek / OpenAI / OpenRouter / 硅基流动 / 本地 Ollama）。",
      done: true,
    };
  }
}

export interface AssistantRuntime {
  provider: BriefingAssistantProvider;
  bridge: ReplayControlBridge;
}
