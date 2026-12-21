import type {
  LlmProvider,
  ProviderTurn,
  ProviderUsage,
} from "../provider-protocol.js";
import { serializeTranscriptMessage, type TranscriptMessage } from "../transcript.js";
import { omitAttachmentImages } from "./attachment-collector.js";

/** 历史资料中的同名标签不能改变摘要请求的分段。转义后每条记录仍是合法 JSON。 */
function escapeSummaryTags(text: string): string {
  return text
    .replace(/<\/(fork_task|previous_summary|history)>/g, "<\\/$1>")
    .replace(/<(fork_task|previous_summary|history)>/g, "\\u003c$1>");
}

/** 上下文压缩和回传草稿共用一条 user 消息，历史之后再次说明本次任务。 */
export function buildSummarySource({
  forkTask,
  previousSummary,
  history,
  reminder,
}: {
  readonly forkTask?: string;
  readonly previousSummary?: string;
  readonly history: readonly TranscriptMessage[];
  readonly reminder: string;
}): string {
  const sections: string[] = [];
  if (forkTask !== undefined) {
    sections.push("<fork_task>\n" + escapeSummaryTags(forkTask) + "\n</fork_task>");
  }
  if (previousSummary !== undefined) {
    sections.push("<previous_summary>\n" + escapeSummaryTags(previousSummary) + "\n</previous_summary>");
  }
  sections.push("<history>", "本次新增历史（JSON Lines）：");
  for (const message of history) {
    sections.push(escapeSummaryTags(serializeTranscriptMessage(omitAttachmentImages(message))));
  }
  sections.push("</history>", reminder);
  return sections.join("\n\n");
}

export interface GenerateSummaryRequest {
  readonly provider: LlmProvider;
  readonly systemPrompt: string;
  readonly source: string;
  readonly maxOutputTokens: number;
  /** 摘要文本允许存储的 UTF-8 字节数。 */
  readonly maxSummaryBytes: number;
  readonly signal?: AbortSignal;
}

export async function generateProviderSummary(
  request: GenerateSummaryRequest,
): Promise<{ summary: string; usage?: ProviderUsage }> {
  let completedTurn: ProviderTurn | undefined;
  let usage: ProviderUsage | undefined;
  let sawToolArguments = false;
  for await (const event of request.provider.stream({
    systemPrompt: request.systemPrompt,
    transcript: [{ role: "user", content: request.source }],
    tools: [],
    maxOutputTokens: request.maxOutputTokens,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  })) {
    request.signal?.throwIfAborted();
    if (completedTurn !== undefined) {
      throw new Error("Summary provider emitted events after completion.");
    }
    if (event.type === "completed") {
      completedTurn = event.turn;
      usage = event.usage;
    } else if (event.type === "tool_arguments.delta") {
      sawToolArguments = true;
    } else if (event.type === "retrying") {
      sawToolArguments = false;
    }
  }
  request.signal?.throwIfAborted();
  if (
    completedTurn === undefined ||
    completedTurn.type !== "final" ||
    sawToolArguments
  ) {
    throw new Error("Summary provider returned an invalid response.");
  }
  const summary = completedTurn.content.trim();
  if (
    summary === "" ||
    Buffer.byteLength(summary, "utf8") > request.maxSummaryBytes
  ) {
    throw new Error("Summary provider returned an empty or oversized summary.");
  }
  return { summary, ...(usage === undefined ? {} : { usage }) };
}
