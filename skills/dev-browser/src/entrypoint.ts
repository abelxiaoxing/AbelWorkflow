import { isIP } from "node:net";

export type EntrypointMode = "standalone" | "extension";

export interface EntrypointArgs {
  mode: EntrypointMode;
  host: string;
  port: number;
  cdpPort: number;
  headless: boolean;
}

export interface StandaloneReadinessInfo {
  mode: "standalone";
  host: string;
  port: number;
  wsEndpoint: string;
}

export interface ExtensionReadinessInfo {
  mode: "extension";
  host: string;
  port: number;
  wsEndpoint: string;
}

export type ReadinessInfo = StandaloneReadinessInfo | ExtensionReadinessInfo;

export const DEFAULT_HOST = "localhost";
const DEFAULT_PORT = 9222;
const DEFAULT_CDP_PORT = 9223;

export function formatHostForUrl(host: string): string {
  const normalizedHost =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return normalizedHost.includes(":") ? `[${normalizedHost}]` : normalizedHost;
}

export function formatHttpUrl(host: string, port: number): string {
  return `http://${formatHostForUrl(host)}:${port}`;
}

export function formatWsUrl(host: string, port: number, path = ""): string {
  return `ws://${formatHostForUrl(host)}:${port}${path}`;
}

export function resolveHostForProbe(host: string): string {
  return normalizeLoopbackHost(host);
}

export function normalizeLoopbackHost(host: string): string {
  const normalized = host === "[::1]" ? "::1" : host.toLowerCase();
  if (normalized === "localhost" || normalized === "::1") return normalized;
  if (isIP(normalized) === 4 && normalized.split(".")[0] === "127") return normalized;
  throw new Error(`Invalid host: ${host}. Only loopback hosts are allowed`);
}

export function parseEntrypointArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): EntrypointArgs {
  let index = 0;
  let mode: EntrypointMode = "standalone";
  let host = env.HOST ?? DEFAULT_HOST;
  let port = env.PORT ?? String(DEFAULT_PORT);
  let portLabel = env.PORT === undefined ? "port" : "PORT";
  let cdpPort = String(DEFAULT_CDP_PORT);
  let headless = env.HEADLESS?.trim().toLowerCase() === "true";

  const first = argv[0];
  if (first && !first.startsWith("--")) {
    if (first !== "standalone" && first !== "extension") {
      throw new Error(`Unknown mode: ${first}`);
    }
    mode = first;
    index = 1;
  }

  while (index < argv.length) {
    const token = argv[index++];
    switch (token) {
      case "--headless":
        if (mode === "extension") {
          throw new Error("--headless is only valid in standalone mode");
        }
        headless = true;
        break;
      case "--host":
        host = readValue(argv, index - 1);
        index += 1;
        break;
      case "--port":
        port = readValue(argv, index - 1);
        portLabel = "port";
        index += 1;
        break;
      case "--cdp-port":
        if (mode === "extension") {
          throw new Error("--cdp-port is only valid in standalone mode");
        }
        cdpPort = readValue(argv, index - 1);
        index += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${token}`);
    }
  }

  return {
    mode,
    host: normalizeLoopbackHost(host),
    port: parsePort(port, portLabel),
    cdpPort: parsePort(cdpPort, "cdpPort"),
    headless,
  };
}

export function formatReadinessLines(info: ReadinessInfo): string[] {
  if (info.mode === "standalone") {
    return [
      "Dev browser server started",
      `  HTTP: ${formatHttpUrl(info.host, info.port)}`,
      `  WebSocket: ${info.wsEndpoint}`,
      "",
      "Ready",
    ];
  }

  return [
    "CDP relay server started",
    `  HTTP: ${formatHttpUrl(info.host, info.port)}`,
    `  CDP endpoint: ${info.wsEndpoint}`,
    `  Extension endpoint: ${formatWsUrl(info.host, info.port, "/extension")}`,
    "",
    "Waiting for extension to connect...",
  ];
}

function readValue(argv: string[], optionIndex: number): string {
  const value = argv[optionIndex + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing value for ${argv[optionIndex]}`);
  }
  return value;
}

function parsePort(value: string, label: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`Invalid ${label}: ${value}`);
  const port = Number(value);
  if (port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return port;
}
