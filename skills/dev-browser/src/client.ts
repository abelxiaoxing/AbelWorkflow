import {
  chromium,
  type Browser,
  type ElementHandle,
  type Page,
  type Request,
} from "playwright";
import type {
  GetPageRequest,
  GetPageResponse,
  ListPagesResponse,
  ViewportSize,
} from "./types.js";
import { getSnapshotScript } from "./snapshot/browser-script.js";

/**
 * Options for waiting for page load
 */
export interface WaitForPageLoadOptions {
  /** Maximum time to wait in ms (default: 10000) */
  timeout?: number;
  /** How often to check page state in ms (default: 50) */
  pollInterval?: number;
  /** Minimum time to wait even if page appears ready in ms (default: 100) */
  minimumWait?: number;
  /** Wait for network to be idle (no pending requests) (default: true) */
  waitForNetworkIdle?: boolean;
}

/**
 * Result of waiting for page load
 */
export interface WaitForPageLoadResult {
  /** Whether the page is considered loaded */
  success: boolean;
  /** Document ready state when finished */
  readyState: string;
  /** Number of pending network requests when finished */
  pendingRequests: number;
  /** Time spent waiting in ms */
  waitTimeMs: number;
  /** Whether timeout was reached */
  timedOut: boolean;
}

interface PageLoadState {
  documentReadyState: string;
  pendingRequests: PendingRequest[];
}

interface PendingRequest {
  url: string;
  loadingDurationMs: number;
  resourceType: string;
}

interface TrackedRequest {
  url: string;
  resourceType: string;
  startedAt: number;
}

const IGNORED_REQUEST_PATTERNS = [
  "doubleclick.net",
  "googlesyndication.com",
  "googletagmanager.com",
  "google-analytics.com",
  "facebook.net",
  "connect.facebook.net",
  "analytics",
  "/ads/",
  "tracking",
  "pixel",
  "hotjar.com",
  "clarity.ms",
  "mixpanel.com",
  "segment.com",
  "newrelic.com",
  "nr-data.net",
  "/tracker/",
  "/collector/",
  "/beacon/",
  "/telemetry/",
  "/log/",
  "/events/",
  "/track.",
  "/metrics/",
];
const NON_CRITICAL_RESOURCE_TYPES = ["img", "image", "icon", "font"];

/**
 * Wait for a page to finish loading using document.readyState and Playwright request events.
 *
 * Uses browser-use's approach of:
 * - Checking document.readyState for 'complete'
 * - Monitoring pending network requests via Playwright
 * - Filtering out ads, tracking, and non-critical resources
 * - Graceful timeout handling (continues even if timeout reached)
 */
export async function waitForPageLoad(
  page: Page,
  options: WaitForPageLoadOptions = {}
): Promise<WaitForPageLoadResult> {
  const {
    timeout = 10000,
    pollInterval = 50,
    minimumWait = 100,
    waitForNetworkIdle = true,
  } = options;

  const startTime = Date.now();
  let lastState: PageLoadState | null = null;
  const requests = new Map<Request, TrackedRequest>();
  const trackRequest = (request: Request, startedAt = Date.now()) => {
    requests.set(request, {
      url: request.url(),
      resourceType: request.resourceType(),
      startedAt,
    });
  };
  const onRequest = (request: Request) => trackRequest(request);
  const onRequestDone = (request: Request) => requests.delete(request);
  page.on("request", onRequest);
  page.on("requestfinished", onRequestDone);
  page.on("requestfailed", onRequestDone);

  try {
    for (const request of await page.requests().catch(() => [])) {
      const timing = request.timing();
      if (request.failure() === null && timing.responseEnd === -1) {
        trackRequest(request, timing.startTime);
      }
    }

    // Wait minimum time first
    if (minimumWait > 0) {
      await new Promise((resolve) => setTimeout(resolve, minimumWait));
    }

    // Poll until ready or timeout
    while (Date.now() - startTime < timeout) {
      try {
        lastState = await getPageLoadState(page, requests);

        // Check if document is complete
        const documentReady = lastState.documentReadyState === "complete";

        // Check if network is idle (no pending critical requests)
        const networkIdle = !waitForNetworkIdle || lastState.pendingRequests.length === 0;

        if (documentReady && networkIdle) {
          return {
            success: true,
            readyState: lastState.documentReadyState,
            pendingRequests: lastState.pendingRequests.length,
            waitTimeMs: Date.now() - startTime,
            timedOut: false,
          };
        }
      } catch {
        // Page may be navigating, continue polling
      }

      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    // Timeout reached - return current state
    return {
      success: false,
      readyState: lastState?.documentReadyState ?? "unknown",
      pendingRequests: getPendingRequests(requests).length,
      waitTimeMs: Date.now() - startTime,
      timedOut: true,
    };
  } finally {
    page.off("request", onRequest);
    page.off("requestfinished", onRequestDone);
    page.off("requestfailed", onRequestDone);
  }
}

async function getPageLoadState(
  page: Page,
  requests: Map<Request, TrackedRequest>
): Promise<PageLoadState> {
  const documentReadyState = await page.evaluate(() => {
    // Access browser globals via globalThis for TypeScript compatibility
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const g = globalThis as { document?: any };
    /* eslint-enable @typescript-eslint/no-explicit-any */
    return g.document!.readyState as string;
  });

  return { documentReadyState, pendingRequests: getPendingRequests(requests) };
}

function getPendingRequests(
  requests: Map<Request, TrackedRequest>
): PendingRequest[] {
  const now = Date.now();
  return [...requests.values()].flatMap(({ url, resourceType, startedAt }) => {
    const loadingDurationMs = now - startedAt;
    if (shouldIgnoreRequest(url, resourceType, loadingDurationMs)) return [];
    return [{ url, resourceType, loadingDurationMs }];
  });
}

function shouldIgnoreRequest(url: string, resourceType: string, loadingDurationMs: number) {
  if (IGNORED_REQUEST_PATTERNS.some((pattern) => url.includes(pattern))) return true;
  if (url.startsWith("data:") || url.length > 500) return true;
  if (NON_CRITICAL_RESOURCE_TYPES.includes(resourceType) && loadingDurationMs > 3000) {
    return true;
  }
  return /\.(jpg|jpeg|png|gif|webp|svg|ico)(\?|$)/i.test(url) && loadingDurationMs > 3000;
}

/** Server mode information */
export interface ServerInfo {
  wsEndpoint: string;
  mode: "standalone" | "extension";
  extensionConnected?: boolean;
}

/**
 * Options for creating or getting a page
 */
export interface PageOptions {
  /** Viewport size for new pages */
  viewport?: ViewportSize;
}

export interface DevBrowserClient {
  page: (name: string, options?: PageOptions) => Promise<Page>;
  list: () => Promise<string[]>;
  close: (name: string) => Promise<void>;
  disconnect: () => Promise<void>;
  /**
   * Get AI-friendly ARIA snapshot for a page.
   * Returns YAML format with refs like [ref=e1], [ref=e2].
   * Refs are stored on window.__devBrowserRefs for cross-connection persistence.
   */
  getAISnapshot: (name: string) => Promise<string>;
  /**
   * Get an element handle by its ref from the last getAISnapshot call.
   * Refs persist across Playwright connections.
   */
  selectSnapshotRef: (name: string, ref: string) => Promise<ElementHandle | null>;
  /**
   * Get server information including mode and extension connection status.
   */
  getServerInfo: () => Promise<ServerInfo>;
}

interface TargetLookupSession {
  send(method: "Target.getTargetInfo"): Promise<{ targetInfo: { targetId: string } }>;
  detach(): Promise<void>;
}

interface TargetLookupContext<TPage> {
  pages(): TPage[];
  newCDPSession(page: TPage): Promise<TargetLookupSession>;
}

interface TargetLookupBrowser<TPage> {
  contexts(): Array<TargetLookupContext<TPage>>;
}

export async function findPageByTargetId<TPage>(
  browser: TargetLookupBrowser<TPage>,
  targetId: string
): Promise<TPage | null> {
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      let session: TargetLookupSession | undefined;
      try {
        session = await context.newCDPSession(page);
        const { targetInfo } = await session.send("Target.getTargetInfo");
        if (targetInfo.targetId === targetId) return page;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("Target closed") && !message.includes("Session closed")) {
          console.warn(`Unexpected error checking page target: ${message}`);
        }
      } finally {
        await session?.detach().catch(() => undefined);
      }
    }
  }
  return null;
}

export async function connect(serverUrl = "http://localhost:9222"): Promise<DevBrowserClient> {
  const normalizedServerUrl = serverUrl.replace(/\/+$/, "");
  let browser: Browser | null = null;
  let connectingPromise: Promise<Browser> | null = null;

  async function ensureConnected(): Promise<Browser> {
    // Return existing connection if still active
    if (browser && browser.isConnected()) {
      return browser;
    }

    // If already connecting, wait for that connection (prevents race condition)
    if (connectingPromise) {
      return connectingPromise;
    }

    // Start new connection with mutex
    connectingPromise = (async () => {
      try {
        const { wsEndpoint } = await fetchServerInfo(normalizedServerUrl);

        // Connect to the browser via CDP
        browser = await chromium.connectOverCDP(wsEndpoint);
        return browser;
      } finally {
        connectingPromise = null;
      }
    })();

    return connectingPromise;
  }

  // Helper to get a page by name (used by multiple methods)
  async function getPage(name: string, options?: PageOptions): Promise<Page> {
    // Request the page from server (creates if doesn't exist)
    const res = await fetch(`${normalizedServerUrl}/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, viewport: options?.viewport } satisfies GetPageRequest),
    });

    if (!res.ok) {
      throw new Error(`Failed to get page: ${await res.text()}`);
    }

    const pageInfo = (await res.json()) as GetPageResponse;
    const { targetId } = pageInfo;

    // Connect to browser
    const b = await ensureConnected();

    const page = await waitForExactPage(b, targetId);
    if (!page) {
      throw new Error(`Page "${name}" not found in browser contexts`);
    }

    return page;
  }

  return {
    page: getPage,

    async list(): Promise<string[]> {
      const res = await fetch(`${normalizedServerUrl}/pages`);
      const data = (await res.json()) as ListPagesResponse;
      return data.pages;
    },

    async close(name: string): Promise<void> {
      const res = await fetch(`${normalizedServerUrl}/pages/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });

      if (!res.ok) {
        throw new Error(`Failed to close page: ${await res.text()}`);
      }
    },

    async disconnect(): Promise<void> {
      // Just disconnect the CDP connection - pages persist on server
      if (browser) {
        await browser.close();
        browser = null;
      }
    },

    async getAISnapshot(name: string): Promise<string> {
      // Get the page
      const page = await getPage(name);

      // Inject the snapshot script and call getAISnapshot
      const snapshotScript = getSnapshotScript();
      const snapshot = await page.evaluate((script: string) => {
        // Inject script if not already present
        // Note: page.evaluate runs in browser context where window exists
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = globalThis as any;
        if (!w.__devBrowser_getAISnapshot) {
          // eslint-disable-next-line no-eval
          eval(script);
        }
        return w.__devBrowser_getAISnapshot();
      }, snapshotScript);

      return snapshot;
    },

    async selectSnapshotRef(name: string, ref: string): Promise<ElementHandle | null> {
      // Get the page
      const page = await getPage(name);

      // Find the element using the stored refs
      const elementHandle = await page.evaluateHandle((refId: string) => {
        // Note: page.evaluateHandle runs in browser context where globalThis is the window
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const w = globalThis as any;
        const refs = w.__devBrowserRefs;
        if (!refs) {
          throw new Error("No snapshot refs found. Call getAISnapshot first.");
        }
        const element = refs[refId];
        if (!element) {
          throw new Error(
            `Ref "${refId}" not found. Available refs: ${Object.keys(refs).join(", ")}`
          );
        }
        return element;
      }, ref);

      // Check if we got an element
      const element = elementHandle.asElement();
      if (!element) {
        await elementHandle.dispose();
        return null;
      }

      return element;
    },

    async getServerInfo(): Promise<ServerInfo> {
      return fetchServerInfo(normalizedServerUrl);
    },
  };
}

async function fetchServerInfo(serverUrl: string): Promise<ServerInfo> {
  const res = await fetch(serverUrl);
  if (!res.ok) {
    throw new Error(`Server returned ${res.status}: ${await res.text()}`);
  }
  return parseServerInfo(await res.json());
}

function parseServerInfo(value: unknown): ServerInfo {
  const info =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const mode = info.mode;
  if (mode !== "standalone" && mode !== "extension") {
    throw new Error(
      `Invalid dev-browser server mode: expected "standalone" or "extension", received ${JSON.stringify(mode)}`
    );
  }
  if (typeof info.wsEndpoint !== "string" || info.wsEndpoint.trim().length === 0) {
    throw new Error(
      `Invalid dev-browser wsEndpoint: expected a non-empty string, received ${JSON.stringify(info.wsEndpoint)}`
    );
  }
  return {
    wsEndpoint: info.wsEndpoint,
    mode,
    extensionConnected: info.extensionConnected as boolean | undefined,
  };
}

async function waitForExactPage(browser: Browser, targetId: string): Promise<Page | null> {
  const deadline = Date.now() + 5000;
  do {
    const page = await findPageByTargetId(
      browser as unknown as TargetLookupBrowser<Page>,
      targetId
    );
    if (page) return page;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (true);
}
