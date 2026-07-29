import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type JsonRecord = Record<string, unknown>;

const MODEL_ID = "MBZUAI-IFM/K2-Think-v2";

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeTextContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  if (
    !content.every(
      (part) =>
        isRecord(part) &&
        part.type === "text" &&
        typeof part.text === "string",
    )
  ) {
    return content;
  }

  return content.map((part) => part.text).join("");
}

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.model?.provider !== "ifm" || ctx.model.id !== MODEL_ID) return;
    if (!isRecord(event.payload) || !Array.isArray(event.payload.messages)) return;

    return {
      ...event.payload,
      messages: event.payload.messages.map((message) => {
        if (!isRecord(message)) return message;
        return { ...message, content: normalizeTextContent(message.content) };
      }),
    };
  });
}
