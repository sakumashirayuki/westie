/**
 * 继承历史里的转录消息。结构对齐 `src/transcript.ts` 的 `TranscriptMessage`，
 * 用于预览消息、打开图片和查看工具调用与结果。
 *
 * 解析函数返回 `null` 表示结构无效，由调用方统一抛出 `RunProtocolError`。
 */

export interface TranscriptToolCall {
  callId: string;
  name: string;
  arguments: string;
}

export interface TranscriptToolResult {
  toolCallId: string;
  status: "success" | "error";
  tool?: string;
  output?: unknown;
  error?: unknown;
}

export type TranscriptMessage =
  | {
      role: "user";
      content: string;
      /** 本轮开场用户消息携带的图片附件 ID；无图片时省略。 */
      attachmentIds?: readonly string[];
      /** harness 自动交付的子任务结果或完成检查记录。 */
      source?: "sub_agent" | "stop_hook";
    }
  | {
      role: "assistant";
      /** 纯工具调用的助手消息 content 为 null。 */
      content: string | null;
      toolCalls?: readonly TranscriptToolCall[];
    }
  | {
      role: "tool";
      results: readonly TranscriptToolResult[];
    };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readToolCalls(value: unknown): TranscriptToolCall[] | null {
  if (!Array.isArray(value)) return null;
  const calls: TranscriptToolCall[] = [];
  for (const call of value) {
    if (
      !isObject(call) ||
      typeof call.callId !== "string" ||
      call.callId.length === 0 ||
      typeof call.name !== "string" ||
      typeof call.arguments !== "string"
    ) {
      return null;
    }
    calls.push({ callId: call.callId, name: call.name, arguments: call.arguments });
  }
  return calls;
}

function readToolResults(value: unknown): TranscriptToolResult[] | null {
  if (!Array.isArray(value)) return null;
  const results: TranscriptToolResult[] = [];
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.toolCallId !== "string" || !isObject(entry.result)) {
      return null;
    }
    const status = entry.result.status;
    if (status !== "success" && status !== "error") return null;
    results.push({
      toolCallId: entry.toolCallId,
      status,
      ...(typeof entry.result.tool === "string" ? { tool: entry.result.tool } : {}),
      ...(entry.result.output === undefined ? {} : { output: entry.result.output }),
      ...(entry.result.error === undefined ? {} : { error: entry.result.error }),
    });
  }
  return results;
}

export function readTranscriptMessage(value: unknown): TranscriptMessage | null {
  if (!isObject(value)) return null;
  if (value.role === "user") {
    if (typeof value.content !== "string") return null;
    const attachmentIds = value.attachmentIds === undefined
      ? undefined
      : Array.isArray(value.attachmentIds) &&
          value.attachmentIds.every((id) => typeof id === "string" && id.length > 0)
        ? (value.attachmentIds as string[])
        : null;
    if (attachmentIds === null) return null;
    const source = value.source === undefined
      ? undefined
      : value.source === "sub_agent" || value.source === "stop_hook"
        ? value.source
        : null;
    if (source === null) return null;
    return {
      role: "user",
      content: value.content,
      ...(attachmentIds === undefined ? {} : { attachmentIds }),
      ...(source === undefined ? {} : { source }),
    };
  }
  if (value.role === "assistant") {
    if (!(value.content === null || typeof value.content === "string")) return null;
    const toolCalls = value.toolCalls === undefined ? undefined : readToolCalls(value.toolCalls);
    if (toolCalls === null) return null;
    if (value.content === null && (toolCalls === undefined || toolCalls.length === 0)) {
      return null;
    }
    return {
      role: "assistant",
      content: value.content,
      ...(toolCalls === undefined ? {} : { toolCalls }),
    };
  }
  if (value.role === "tool") {
    const results = readToolResults(value.results);
    if (results === null || results.length === 0) return null;
    return { role: "tool", results };
  }
  return null;
}

/** 继承历史的角色标签，沿用原型里的称呼。 */
export function transcriptMessageRoleLabel(message: TranscriptMessage): string {
  if (message.role === "user") {
    if (message.source === "sub_agent") return "子任务结果";
    if (message.source === "stop_hook") return "完成检查";
    return "你";
  }
  if (message.role === "assistant") return "Westie";
  return "工具";
}

/** 纯文本预览：用户文本、助手回答，或工具调用与结果的名称列表。 */
export function transcriptMessagePreview(message: TranscriptMessage): string {
  if (message.role === "user") {
    const text = message.content.trim();
    const images = message.attachmentIds === undefined
      ? ""
      : `（含 ${message.attachmentIds.length} 张图片）`;
    if (text === "") return images === "" ? "（空消息）" : images;
    return `${text}${images}`;
  }
  if (message.role === "assistant") {
    if (message.content !== null && message.content.trim() !== "") {
      return message.content.trim();
    }
    const names = message.toolCalls?.map((call) => call.name) ?? [];
    return names.length === 0 ? "（无文字回答）" : `调用工具：${names.join("、")}`;
  }
  const names = message.results.map((result) => result.tool ?? result.toolCallId);
  return `工具结果：${names.join("、")}`;
}
