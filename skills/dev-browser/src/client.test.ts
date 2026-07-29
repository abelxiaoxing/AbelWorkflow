import { afterEach, describe, expect, it, vi } from "vitest";

import { connect, findPageByTargetId, waitForPageLoad } from "./client.js";

const { connectOverCDP } = vi.hoisted(() => ({ connectOverCDP: vi.fn() }));

vi.mock("playwright", () => ({ chromium: { connectOverCDP } }));

afterEach(() => {
  vi.unstubAllGlobals();
  connectOverCDP.mockReset();
});

describe("findPageByTargetId", () => {
  it("selects the exact target when two pages have the same URL", async () => {
    const first = { id: "target-1", url: () => "https://example.test/same" };
    const second = { id: "target-2", url: () => "https://example.test/same" };
    const context = {
      pages: () => [first, second],
      async newCDPSession(page: typeof first) {
        return {
          send: vi.fn().mockResolvedValue({ targetInfo: { targetId: page.id } }),
          detach: vi.fn().mockResolvedValue(undefined),
        };
      },
    };
    const browser = { contexts: () => [context] };

    await expect(findPageByTargetId(browser, "target-2")).resolves.toBe(second);
  });

  it("returns null instead of falling back to a URL or the first page", async () => {
    const first = { id: "target-1", url: () => "https://example.test/same" };
    const context = {
      pages: () => [first],
      async newCDPSession(page: typeof first) {
        return {
          send: vi.fn().mockResolvedValue({ targetInfo: { targetId: page.id } }),
          detach: vi.fn().mockResolvedValue(undefined),
        };
      },
    };

    await expect(
      findPageByTargetId({ contexts: () => [context] }, "target-missing")
    ).resolves.toBeNull();
  });
});

describe("server mode validation", () => {
  it("rejects a server response without an explicit mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL | Request) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              String(input).endsWith("/pages")
                ? { targetId: "target-1" }
                : { wsEndpoint: "ws://browser.test/cdp" }
            ),
            { status: 200 }
          )
        )
      )
    );
    const client = await connect("http://browser.test");
    const expected =
      'Invalid dev-browser server mode: expected "standalone" or "extension", received undefined';

    await expect(client.getServerInfo()).rejects.toThrow(expected);
    await expect(client.page("work")).rejects.toThrow(expected);
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it.each([
    ["unsupported", "legacy", '"legacy"'],
    ["null", null, "null"],
  ])("rejects an explicit %s server mode", async (_label, mode, received) => {
    const body = { wsEndpoint: "ws://browser.test/cdp", mode };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL | Request) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              String(input).endsWith("/pages")
                ? { targetId: "target-1" }
                : body
            ),
            { status: 200 }
          )
        )
      )
    );
    const client = await connect("http://browser.test");
    const expected =
      `Invalid dev-browser server mode: expected "standalone" or "extension", received ${received}`;

    await expect(client.getServerInfo()).rejects.toThrow(expected);
    await expect(client.page("work")).rejects.toThrow(expected);
    expect(connectOverCDP).not.toHaveBeenCalled();
  });

  it("rejects an empty websocket endpoint from info and page connection paths", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL | Request) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              String(input).endsWith("/pages")
                ? { targetId: "target-1" }
                : { wsEndpoint: "", mode: "standalone" }
            ),
            { status: 200 }
          )
        )
      )
    );
    const client = await connect("http://browser.test");
    const expected =
      "Invalid dev-browser wsEndpoint: expected a non-empty string, received \"\"";

    await expect(client.getServerInfo()).rejects.toThrow(expected);
    await expect(client.page("work")).rejects.toThrow(expected);
    expect(connectOverCDP).not.toHaveBeenCalled();
  });
});

describe("server URL normalization", () => {
  it("removes trailing slashes before building API URLs", async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL | Request) => {
        const url = String(input);
        requested.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify(
              url.endsWith("/pages")
                ? { pages: [] }
                : { wsEndpoint: "ws://browser.test/cdp", mode: "extension" }
            ),
            { status: 200 }
          )
        );
      })
    );
    const client = await connect("http://browser.test///");

    await expect(client.getServerInfo()).resolves.toMatchObject({ mode: "extension" });
    await expect(client.list()).resolves.toEqual([]);
    expect(requested).toEqual(["http://browser.test", "http://browser.test/pages"]);
  });
});

describe("waitForPageLoad", () => {
  function pageHarness(initialRequests: unknown[] = []) {
    vi.stubGlobal("document", { readyState: "complete" });
    const listeners = new Map<string, Set<(request: unknown) => void>>();
    const page = {
      on(event: string, listener: (request: unknown) => void) {
        const eventListeners = listeners.get(event) ?? new Set();
        eventListeners.add(listener);
        listeners.set(event, eventListeners);
        return page;
      },
      off(event: string, listener: (request: unknown) => void) {
        listeners.get(event)?.delete(listener);
        return page;
      },
      requests: async () => initialRequests,
      evaluate: async (callback: () => unknown) => callback(),
    };
    return {
      page,
      emit(event: string, request: unknown) {
        for (const listener of listeners.get(event) ?? []) listener(request);
      },
      listenerCount: () => [...listeners.values()].reduce((sum, entries) => sum + entries.size, 0),
    };
  }

  function request(url: string) {
    return {
      url: () => url,
      resourceType: () => "fetch",
      failure: () => null,
      timing: () => ({ startTime: Date.now(), responseEnd: -1 }),
    };
  }

  it("keeps an actual hanging fetch in the pending request count", async () => {
    const harness = pageHarness([request("https://app.example/uploads/status")]);
    const result = await waitForPageLoad(
      harness.page as never,
      { timeout: 10, pollInterval: 1, minimumWait: 0 }
    );

    expect(result).toMatchObject({ success: false, pendingRequests: 1, timedOut: true });
    expect(harness.listenerCount()).toBe(0);
  });

  it("still ignores a request on an explicit ads path", async () => {
    const harness = pageHarness();
    const waiting = waitForPageLoad(
      harness.page as never,
      { timeout: 10, pollInterval: 1, minimumWait: 0 }
    );
    harness.emit("request", request("https://app.example/ads/banner"));
    const result = await waiting;

    expect(result).toMatchObject({ success: true, pendingRequests: 0, timedOut: false });
    expect(harness.listenerCount()).toBe(0);
  });
});
