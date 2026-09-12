import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type JsonRecord = Record<string, any>;

const DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
const RESPONSES_API = "openai-responses";
const RESPONSES_PROVIDERS = new Set(["abelworkflow", "gpt"]);
const UNSUPPORTED_SPARK_REASONING_EFFORTS = new Set(["none", "minimal"]);
const TRANSIENT_UPSTREAM_ERROR = /\bupstream(?:[_ -]error|\s+request\s+failed)\b/i;
const EXPLICIT_ERROR_STATUS = /(?:^\s*|\b(?:upstream(?:[_ -]error|\s+request\s+failed)|code|error(?:[_ -]?code)?|http(?:\/\d+(?:\.\d+)*)?(?:[_ -]?status(?:[_ -]?code)?)?|status(?:[_ -]?code)?)\b\s*["']?\s*[:=(]?\s*)["']?([45]\d{2})["']?(?!\d)/i;
const SUMMARIZATION_SYSTEM_PROMPT = "You summarize coding conversations into concise continuation checkpoints. Output only the requested structured summary.";
const SUMMARIZATION_PROMPT = `Create a structured checkpoint using exactly these sections:

## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context

Preserve exact file paths, function names, decisions, errors, and unfinished work. Be concise but include everything needed to continue.`;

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
    const role = item.role === "user" ? "user" : item.role === "assistant" ? "assistant" : undefined;
    if (!role) return undefined;
    const content = role === "user"
      ? normalizeUserContent(item.content)
      : normalizeAssistantContent(item.content);
    if (Array.isArray(content) && content.length === 0) return undefined;
    return { role, content };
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

function serializeConversation(messages: unknown[]): string {
  return messages.map((message) => {
    if (!isRecord(message)) return "";
    const content = textFromContent(message.content) ?? "";
    if (message.role === "user") return content ? `[User]: ${content}` : "";
    if (message.role === "toolResult") {
      const text = content.length > 2000 ? `${content.slice(0, 2000)}\n[truncated]` : content;
      return text ? `[Tool result]: ${text}` : "";
    }
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const parts: string[] = [];
      const thinking = message.content
        .filter((part) => isRecord(part) && part.type === "thinking" && typeof part.thinking === "string")
        .map((part) => part.thinking)
        .join("\n");
      if (thinking) parts.push(`[Assistant thinking]: ${thinking}`);
      if (content) parts.push(`[Assistant]: ${content}`);
      const calls = message.content
        .filter((part) => isRecord(part) && part.type === "toolCall")
        .map((part) => `${part.name}(${JSON.stringify(part.arguments ?? {})})`)
        .join("; ");
      if (calls) parts.push(`[Assistant tool calls]: ${calls}`);
      return parts.join("\n");
    }
    if (message.role === "bashExecution") {
      return `[Bash]: ${String(message.command ?? "")}\n${String(message.output ?? "")}`;
    }
    if (typeof message.summary === "string") return `[Previous checkpoint]: ${message.summary}`;
    return content;
  }).filter(Boolean).join("\n\n");
}

function fileDetails(fileOps: unknown): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  if (!isRecord(fileOps)) return { readFiles: [], modifiedFiles: [] };
  const modified = new Set<string>([
    ...(fileOps.edited instanceof Set ? fileOps.edited : []),
    ...(fileOps.written instanceof Set ? fileOps.written : []),
  ]);
  return {
    readFiles: [...(fileOps.read instanceof Set ? fileOps.read : [])]
      .filter((path): path is string => typeof path === "string" && !modified.has(path))
      .sort(),
    modifiedFiles: [...modified].sort(),
  };
}

function formatFileDetails(details: { readFiles: string[]; modifiedFiles: string[] }): string {
  const sections: string[] = [];
  if (details.readFiles.length > 0) {
    sections.push(`<read-files>\n${details.readFiles.join("\n")}\n</read-files>`);
  }
  if (details.modifiedFiles.length > 0) {
    sections.push(`<modified-files>\n${details.modifiedFiles.join("\n")}\n</modified-files>`);
  }
  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

function normalizeResponsesPayload(
  payload: unknown,
  model: unknown,
  systemPrompt: string,
): JsonRecord | undefined {
  if (!isRecord(payload) || !isCompatibleResponsesModel(model)) return undefined;

  const input = normalizeInput(payload.input);
  const first = Array.isArray(payload.input) ? payload.input.find(isRecord) : undefined;
  const firstIsPrompt = first?.role === "system" || first?.role === "developer";
  const instructions =
    textFromContent(payload.instructions) ||
    (firstIsPrompt ? textFromContent(first.content) : undefined) ||
    systemPrompt.trim() ||
    DEFAULT_INSTRUCTIONS;
  const nextPayload: JsonRecord = { ...payload, instructions, input, store: false };

  delete nextPayload.max_output_tokens;
  delete nextPayload.prompt_cache_key;
  delete nextPayload.prompt_cache_retention;
  delete nextPayload.previous_response_id;

  normalizeReasoning(nextPayload, isRecord(model) && typeof model.id === "string" ? model.id : undefined);
  return nextPayload;
}

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_request", (event, ctx) =>
    normalizeResponsesPayload(event.payload, ctx.model, ctx.getSystemPrompt()));

  pi.on("session_before_compact", async (event, ctx) => {
    const model = ctx.model;
    if (!model || !isCompatibleResponsesModel(model)) return;

    const { preparation } = event;
    const conversation = serializeConversation([
      ...preparation.messagesToSummarize,
      ...preparation.turnPrefixMessages,
    ]);
    const prompt = [
      `<conversation>\n${conversation}\n</conversation>`,
      preparation.previousSummary
        ? `<previous-summary>\n${preparation.previousSummary}\n</previous-summary>\nPreserve and update this previous checkpoint.`
        : "",
      preparation.isSplitTurn
        ? "The conversation ends with the prefix of a split turn; its recent suffix remains in context."
        : "",
      SUMMARIZATION_PROMPT,
      event.customInstructions ? `Additional focus: ${event.customInstructions}` : "",
    ].filter(Boolean).join("\n\n");
    const response = await ctx.modelRegistry.complete(
      model,
      {
        systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
        messages: [{
          role: "user",
          content: [{ type: "text", text: prompt }],
          timestamp: Date.now(),
        }],
      },
      {
        signal: event.signal,
        cacheRetention: "none",
        ...(ctx.thinkingLevel && ctx.thinkingLevel !== "off"
          ? { reasoningEffort: ctx.thinkingLevel }
          : {}),
        onPayload: (payload: unknown, payloadModel: unknown) =>
          normalizeResponsesPayload(payload, payloadModel, SUMMARIZATION_SYSTEM_PROMPT),
      },
    );
    if (response.stopReason === "error") {
      throw new Error(`Summarization failed: ${response.errorMessage ?? "Unknown error"}`);
    }
    if (response.stopReason === "aborted") throw new Error("Compaction cancelled");

    const summaryText = textFromContent(response.content);
    if (!summaryText) throw new Error("Summarization failed: Empty response");
    const details = fileDetails(preparation.fileOps);
    return {
      compaction: {
        summary: `${summaryText}${formatFileDetails(details)}`,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
        details,
      },
    };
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
