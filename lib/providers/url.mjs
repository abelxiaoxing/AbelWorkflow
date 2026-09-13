const invalidBaseUrlMessage = "Base URL 必须是无凭据的有效绝对 HTTP(S) URL";

function parseHttpBaseUrl(value) {
  const input = String(value || "").trim();
  if (!/^https?:\/\/\S+$/iu.test(input)) throw new TypeError(invalidBaseUrlMessage);

  let url;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError(invalidBaseUrlMessage);
  }
  if (!url.hostname
    || (url.protocol !== "http:" && url.protocol !== "https:")
    || url.username
    || url.password) {
    throw new TypeError(invalidBaseUrlMessage);
  }
  return { input, url };
}

function normalizeHttpBaseUrl(value) {
  return parseHttpBaseUrl(value).input;
}

function normalizeOpenAiBaseUrl(value) {
  const { url } = parseHttpBaseUrl(value);
  let pathname = url.pathname.replace(/\/+$/u, "")
    .replace(/\/v1\/(?:chat\/completions|responses)$/u, "/v1");
  if (!pathname.endsWith("/v1")) pathname = `${pathname}/v1`;
  url.pathname = pathname;
  return url.toString();
}

function resolvePromptedBaseUrl(value, { existingValue = "", placeholder, normalize }) {
  const existing = typeof existingValue === "string" ? existingValue.trim() : "";
  return normalize(String(value || "").trim() || existing || placeholder);
}

function promptBaseUrlOptions({
  message,
  existingValue,
  placeholder,
  normalize
}) {
  const existing = typeof existingValue === "string" ? existingValue.trim() : "";
  return {
    message,
    placeholder,
    ...(existing ? { initialValue: existing } : { defaultValue: placeholder }),
    validate(value) {
      try {
        resolvePromptedBaseUrl(value, { existingValue: existing, placeholder, normalize });
      } catch (error) {
        return error.message;
      }
    }
  };
}

export {
  normalizeHttpBaseUrl,
  normalizeOpenAiBaseUrl,
  promptBaseUrlOptions,
  resolvePromptedBaseUrl
};
