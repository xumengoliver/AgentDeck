// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSnapshot } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";

function snapshotWith(updatedAt: string, agentName: string): DashboardSnapshot {
  const base = structuredClone(demoSnapshot);
  return {
    ...base,
    agents: [
      {
        ...structuredClone(demoSnapshot.agents[0]),
        id: `a:${agentName}`,
        name: agentName,
        status: "working",
        parentId: null,
        isSubagent: false
      }
    ],
    approvals: [],
    events: [],
    updatedAt
  };
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllTimers();
  vi.unstubAllGlobals();
});

describe("snapshot ordering", () => {
  it("ignores a snapshot whose updatedAt is older", async () => {
    vi.resetModules();
    const { deck } = await import("./deckClient");

    const newest = deck.acceptSnapshot(snapshotWith("2026-12-10T00:00:10.000Z", "NEWEST"));
    expect(newest.agents[0].name).toBe("NEWEST");

    const stale = deck.acceptSnapshot(snapshotWith("2026-12-10T00:00:05.000Z", "STALE"));
    expect(stale.agents[0].name).toBe("NEWEST");
    expect(stale.updatedAt).toBe("2026-12-10T00:00:10.000Z");
  });

  it("accepts snapshots that carry the same timestamp", async () => {
    vi.resetModules();
    const { deck } = await import("./deckClient");

    deck.acceptSnapshot(snapshotWith("2026-12-10T00:00:10.000Z", "FIRST"));
    const same = deck.acceptSnapshot(snapshotWith("2026-12-10T00:00:10.000Z", "SECOND"));
    expect(same.agents[0].name).toBe("SECOND");
  });
});

describe("demo transport", () => {
  it("gives concurrent refresh calls one shared request", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { deck } = await import("./deckClient");

    const first = deck.refresh();
    const second = deck.refresh();
    expect(second).toBe(first);
    await first;
    vi.clearAllTimers();
  });

  it("stops delivering to a listener after unsubscribe", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { deck } = await import("./deckClient");
    const received: string[] = [];
    const unsubscribe = await deck.subscribe((snapshot) => received.push(snapshot.updatedAt));
    unsubscribe();
    await deck.clearEvents();
    expect(received).toHaveLength(0);
    vi.clearAllTimers();
  });

  it("keeps the ?empty preview empty across demo ticks", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?empty");
    vi.resetModules();
    const { deck } = await import("./deckClient");

    const initial = await deck.getSnapshot();
    expect(initial.agents).toHaveLength(0);

    const seen: number[] = [];
    const unsubscribe = await deck.subscribe((snapshot) => seen.push(snapshot.agents.length));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((count) => count === 0)).toBe(true);
    unsubscribe();
    vi.clearAllTimers();
  });

  it("reports a degraded transport when http polling fails", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?source=live");
    vi.resetModules();
    const fetchMock = vi.fn(async () => {
      throw new Error("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { deck } = await import("./deckClient");

    const statuses: string[] = [];
    const unsubscribe = await deck.subscribe(() => undefined, {
      onStatus: (status) => statuses.push(status)
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalled();
    expect(statuses).toContain("degraded");
    unsubscribe();
    vi.clearAllTimers();
  });

  it("shares one in-flight refresh over the HTTP transport", async () => {
    window.history.replaceState({}, "", "/?source=live");
    vi.resetModules();
    let resolveFetch: ((value: Response) => void) | null = null;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { deck } = await import("./deckClient");

    const first = deck.refresh();
    const second = deck.refresh();
    expect(second).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch!({ ok: true, status: 200, json: async () => snapshotWith("2026-12-10T00:00:20.000Z", "HTTP") } as Response);
    const result = await first;
    expect(result.agents[0].name).toBe("HTTP");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
