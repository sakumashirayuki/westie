import type { ProviderAttachment } from "../provider-protocol.js";
import type { TranscriptMessage } from "../transcript.js";
import {
  serializeStopHookResultForModel,
  serializeSubAgentResultForModel,
} from "./tool-result-boundary.js";

export function prepareUserMessage(
  message: Extract<TranscriptMessage, { role: "user" }>,
  attachments?: ReadonlyMap<string, ProviderAttachment>,
): { text: string; imageUrls: string[] } {
  let text = message.content;
  if ("source" in message) {
    if (message.source === "sub_agent") {
      text = serializeSubAgentResultForModel(message);
    } else {
      text = serializeStopHookResultForModel(message);
    }
  }

  const imageUrls = ("attachmentIds" in message ? message.attachmentIds : [])
    .map((id) => {
      const attachment = attachments?.get(id);
      if (attachment === undefined) return undefined;
      return `data:${attachment.mediaType};base64,${attachment.data.toString("base64")}`;
    })
    .filter((url): url is string => url !== undefined);

  return { text, imageUrls };
}
