import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type JsonRecord = Record<string, any>;

const DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
const RESPONSES_API = "openai-responses";
const RESPONSES_PROVIDERS = new Set(["abelworkflow", "gpt"]);
const UNSUPPORTED_SPARK_REASONING_EFFORTS = new Set(["none", "minimal"]);
const TRANSIENT_UPSTREAM_ERROR = /\bupstream(?:[_ -]error|\s+request\s+failed)\b/i;
const EXPLICIT_ERROR_STATUS = /(?:^\s*|\b(?:upstream(?:[_ -]error|\s+request\s+failed)|code|error(?:[_ -]?code)?|http(?:\/\d+(?:\.\d+)*)?(?:[_ -]?status(?:[_ -]?code)?)?|status(?:[_ -]?code)?)\b\s*["']?\s*[:=(]?\s*)["']?([45]\d{2})["']?(?!\d)/i;

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isCompatibleResponsesModel(model: unknown): boolean {
  return isRecord(model) &&
    model.api === RESPONSES_API &&
    RESPONSES_PROVIDERS.has(model.provider);
}

function textFromContent(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return undefined;

  const text = content
    .map((part) => {
      if (!isRecord(part)) return "";
      if (typeof part.text === "string") return part.text;
      if (typeof part.refusal === "string") return part.refusal;
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();

  return text || undefined;
}

function normalizeUserContent(content: unknown): unknown {
  if (typeof content === "string") {
    return [{ type: "input_text", text: content }];
  }

  if (!Array.isArray(content)) return content;

  return content
    .map((part) => {
      if (!isRecord(part)) return undefined;
      if (part.type === "input_text" && typeof part.text === "string") {
        return { type: "input_text", text: part.text };
      }
      if (part.type === "input_image" && typeof part.image_url === "string") {
        return {
          type: "input_image",
          image_url: part.image_url,
          ...(typeof part.detail === "string" ? { detail: part.detail } : {}),
        };
      }
      return undefined;
    })
    .filter(Boolean);
}

function normalizeAssistantContent(content: unknown): unknown {
  if (typeof content === "string") {
    return [{ type: "output_text", text: content, annotations: [] }];
  }

  if (!Array.isArray(content)) return content;

  return content
    .map((part) => {
      if (!isRecord(part)) return undefined;
      if (part.type === "output_text" && typeof part.text === "string") {
        return { type: "output_text", text: part.text, annotations: [] };
      }
      if (part.type === "refusal" && typeof part.refusal === "string") {
        return { type: "refusal", refusal: part.refusal };
      }
      return undefined;
    })
    .filter(Boolean);
}

function normalizeInputItem(item: unknown): unknown {
  if (!isRecord(item)) return undefined;

  // The Codex passthrough endpoint requires the prompt in `instructions`.
  // Replaying developer/system messages inside `input` is redundant and can
  // confuse proxies that only partially implement the Responses API.
  if (item.role === "system" || item.role === "developer") return undefined;

  // Reasoning items contain model-bound encrypted payloads. They are unsafe to
  // replay when switching between GPT/Codex variants and are a common cause of
  // upstream 5xx errors from passthrough providers. Dropping them preserves all
  // visible conversation text and tool state.
  if (item.type === "reasoning") return undefined;

  if (item.type === "message") {
    const content = normalizeAssistantContent(item.content);
    if (Array.isArray(content) && content.length === 0) return undefined;
    return { role: "assistant", content };
  }

  if (item.role === "user") {
    const content = normalizeUserContent(item.content);
    if (Array.isArray(content) && content.length === 0) return undefined;
    return { role: "user", content };
  }

  if (item.role === "assistant") {
    const content = normalizeAssistantContent(item.content);
    if (Array.isArray(content) && content.length === 0) return undefined;
    return { role: "assistant", content };
  }

  if (item.type === "function_call") {
    if (typeof item.call_id !== "string" || typeof item.name !== "string") return undefined;
    return {
      type: "function_call",
      call_id: item.call_id,
      name: item.name,
      arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
    };
  }

  if (item.type === "function_call_output") {
    if (typeof item.call_id !== "string") return undefined;
    return {
      type: "function_call_output",
      call_id: item.call_id,
      output: Array.isArray(item.output) ? normalizeUserContent(item.output) : String(item.output ?? ""),
    };
  }

  return item;
}

function normalizeInput(input: unknown): unknown[] {
  const rawItems = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? [{ role: "user", content: input }]
      : isRecord(input)
        ? [input]
        : [];

  return rawItems.map(normalizeInputItem).filter((item) => item !== undefined);
}

function normalizeReasoning(payload: JsonRecord, modelId: string | undefined): void {
  if (modelId !== "gpt-5.3-codex-spark") return;
  if (!isRecord(payload.reasoning)) return;
  if (!UNSUPPORTED_SPARK_REASONING_EFFORTS.has(payload.reasoning.effort)) return;

  payload.reasoning = { ...payload.reasoning, effort: "low" };
}

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload as unknown;
    if (!isRecord(payload)) return;
    if (!isCompatibleResponsesModel(ctx.model)) return;

    const input = normalizeInput(payload.input);
    const first = Array.isArray(payload.input) ? payload.input.find(isRecord) : undefined;
    const firstIsPrompt = first?.role === "system" || first?.role === "developer";
    const instructions =
      textFromContent(payload.instructions) ||
      (firstIsPrompt ? textFromContent(first.content) : undefined) ||
      ctx.getSystemPrompt().trim() ||
      DEFAULT_INSTRUCTIONS;

    const nextPayload: JsonRecord = { ...payload, instructions, input, store: false };

    // Unsupported or risky for this Codex passthrough endpoint.
    delete nextPayload.max_output_tokens;
    delete nextPayload.prompt_cache_key;
    delete nextPayload.prompt_cache_retention;
    delete nextPayload.previous_response_id;

    normalizeReasoning(nextPayload, ctx.model?.id);

    return nextPayload;
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (
      message.role !== "assistant" ||
      message.stopReason !== "error" ||
      !isCompatibleResponsesModel(ctx.model)
    ) {
      return;
    }

    const errorMessage = message.errorMessage ?? "";
    if (
      EXPLICIT_ERROR_STATUS.test(errorMessage) ||
      !TRANSIENT_UPSTREAM_ERROR.test(errorMessage)
    ) {
      return;
    }

    return {
      message: {
        ...message,
        errorMessage: `503 ${errorMessage}`,
      },
    };
  });
}
