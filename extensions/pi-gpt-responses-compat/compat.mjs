const TRANSIENT_UPSTREAM_ERROR = /\bupstream(?:[_ -]error|\s+request\s+failed)\b/i;
const PI_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const EXPLICIT_ERROR_STATUS = /(?:^\s*|\b(?:upstream(?:[_ -]error|\s+request\s+failed)|code|error(?:[_ -]?code)?|http(?:\/\d+(?:\.\d+)*)?(?:[_ -]?status(?:[_ -]?code)?)?|status(?:[_ -]?code)?)\b\s*["']?\s*[:=(]?\s*)["']?([45]\d{2})["']?(?!\d)/gi;

function shouldKeepErrorStatus(errorMessage) {
  for (const [, value] of errorMessage.matchAll(EXPLICIT_ERROR_STATUS)) {
    const status = Number(value);
    if (status < 500 || PI_RETRYABLE_STATUSES.has(status)) return true;
  }
  return false;
}

export default function (pi) {
  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    if (ctx.model?.api !== "openai-responses") return;
    if (!("input" in payload)) return;

    const input = Array.isArray(payload.input) ? payload.input : [];
    const first = input[0];
    const isPrompt = first?.role === "system" || first?.role === "developer";
    const instructions =
      (typeof payload.instructions === "string" && payload.instructions.trim()) ||
      (isPrompt && typeof first.content === "string" && first.content.trim()) ||
      ctx.getSystemPrompt().trim();

    const nextPayload = { ...payload };
    delete nextPayload.prompt_cache_key;
    delete nextPayload.prompt_cache_retention;
    delete nextPayload.max_output_tokens;

    return { ...nextPayload, instructions, input: isPrompt ? input.slice(1) : input };
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (
      message.role !== "assistant" ||
      message.stopReason !== "error" ||
      ctx.model?.api !== "openai-responses"
    ) return;

    const errorMessage = message.errorMessage ?? "";
    if (!TRANSIENT_UPSTREAM_ERROR.test(errorMessage) || shouldKeepErrorStatus(errorMessage)) {
      return;
    }

    return {
      message: {
        ...message,
        errorMessage: `503 ${errorMessage}`
      }
    };
  });
}
