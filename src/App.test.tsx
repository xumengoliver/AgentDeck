// @vitest-environment happy-dom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DashboardSnapshot } from "./types";
import { demoSnapshot } from "./demo/demoSnapshot";
import { Toasts } from "./components/Toasts";

const { deckMock, copyMock, guardState } = vi.hoisted(() => ({
  deckMock: {
    getSnapshot: vi.fn(),
    subscribe: vi.fn(),
    refresh: vi.fn(),
    checkUpdate: vi.fn(),
    control: vi.fn(),
    openPath: vi.fn(),
    resolveApproval: vi.fn(),
    saveSettings: vi.fn(),
    installIntegration: vi.fn(),
    uninstallIntegration: vi.fn(),
    clearEvents: vi.fn()
  },
  copyMock: vi.fn(),
  guardState: { saveCalls: 0, saveResult: true }
}));

vi.mock("./lib/deckClient", () => ({
  deck: deckMock,
  copyToClipboard: copyMock
}));

vi.mock("./lib/modelCatalog", () => ({
  ensureModelCatalogFresh: vi.fn(async () => null)
}));

// Views are stubbed so these tests pin the shell contract (ordering, navigation,
// connection states) instead of every page's own copy, which other tracks own.
vi.mock("./views/Overview", async () => {
  const { createElement: h } = await import("react");
  interface OverviewProps {
    snapshot: DashboardSnapshot;
    onControl?: (agent: DashboardSnapshot["agents"][number], action: "stop") => Promise<void>;
  }
  return {
    Overview: ({ snapshot, onControl }: OverviewProps) =>
      h(
        "div",
        null,
        h("h1", null, "指挥中心"),
        snapshot.agents.map((agent) => h("span", { key: agent.id }, agent.name)),
        h(
          "button",
          { type: "button", onClick: () => void onControl?.(snapshot.agents[0], "stop") },
          "测试停止"
        )
      )
  };
});

vi.mock("./views/Sessions", async () => {
  const { createElement: h } = await import("react");
  return { Sessions: () => h("div", null, h("h1", null, "会话")) };
});

vi.mock("./views/Approvals", async () => {
  const { createElement: h } = await import("react");
  return { Approvals: () => h("div", null, h("h1", null, "审批")) };
});

vi.mock("./views/Activity", async () => {
  const { createElement: h } = await import("react");
  return { Activity: () => h("div", null, h("h1", null, "活动")) };
});

vi.mock("./views/Integrations", async () => {
  const { createElement: h } = await import("react");
  return { Integrations: () => h("div", null, h("h1", null, "接入")) };
});

vi.mock("./views/Settings", async () => {
  const { createElement: h } = await import("react");
  interface Guard {
    dirty: boolean;
    save: () => Promise<boolean>;
  }
  interface SettingsProps {
    onGuardChange?: (guard: Guard | null) => void;
  }
  return {
    Settings: ({ onGuardChange }: SettingsProps) =>
      h(
        "div",
        null,
        h("h1", null, "设置"),
        h(
          "button",
          {
            type: "button",
            onClick: () =>
              onGuardChange?.({
                dirty: true,
                save: async () => {
                  guardState.saveCalls += 1;
                  return guardState.saveResult;
                }
              })
          },
          "标记脏"
        )
      )
  };
});

import App from "./App";

let capturedListener: ((next: DashboardSnapshot) => void) | null = null;
let activeListeners = 0;

function workingAgent(name: string) {
  return {
    ...structuredClone(demoSnapshot.agents[0]),
    id: `a:${name}`,
    name,
    status: "working" as const,
    parentId: null,
    isSubagent: false,
    projectPath: `/Users/test/workspace/${name}`
  };
}

function makeSnapshot(
  name = "INITIAL",
  updatedAt = "2026-12-10T00:00:00.000Z",
  demo = false
): DashboardSnapshot {
  return {
    ...structuredClone(demoSnapshot),
    agents: [workingAgent(name)],
    approvals: [],
    events: [],
    integrations: [],
    updatedAt,
    demo
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedListener = null;
  activeListeners = 0;
  guardState.saveCalls = 0;
  guardState.saveResult = true;
  deckMock.getSnapshot.mockResolvedValue(makeSnapshot());
  deckMock.subscribe.mockImplementation(async (listener: (next: DashboardSnapshot) => void) => {
    capturedListener = listener;
    activeListeners += 1;
    return () => {
      activeListeners -= 1;
    };
  });
  deckMock.refresh.mockResolvedValue(makeSnapshot());
  deckMock.checkUpdate.mockResolvedValue(null);
  deckMock.control.mockResolvedValue({ ok: true, message: "已请求停止：项目" });
  deckMock.openPath.mockResolvedValue({ ok: true, message: "已打开目录" });
  deckMock.resolveApproval.mockResolvedValue({ ok: true, message: "已批准，Agent 将继续执行" });
  deckMock.saveSettings.mockResolvedValue({ ok: true, message: "设置已保存" });
  deckMock.installIntegration.mockResolvedValue({ ok: true, message: "接入完成" });
  deckMock.uninstallIntegration.mockResolvedValue({ ok: true, message: "已移除接入" });
  deckMock.clearEvents.mockResolvedValue({ ok: true, message: "活动记录已清空" });
  copyMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllTimers();
});

describe("App snapshot ordering", () => {
  it("a slow older refresh must not overwrite a newer snapshot", async () => {
    const older = deferred<DashboardSnapshot>();
    const newer = deferred<DashboardSnapshot>();
    deckMock.refresh.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

    render(<App />);
    await screen.findByText("INITIAL");

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));

    await act(async () => {
      newer.resolve(makeSnapshot("NEWER", "2026-12-10T00:00:03.000Z"));
    });
    await screen.findByText("NEWER");

    await act(async () => {
      older.resolve(makeSnapshot("OLDER", "2026-12-10T00:00:01.000Z"));
    });
    await waitFor(() => expect(screen.queryByText("OLDER")).toBeNull());
    expect(screen.getByText("NEWER")).toBeTruthy();
  });

  it("keeps a push that arrives while a slower refresh is in flight", async () => {
    const pending = deferred<DashboardSnapshot>();
    deckMock.refresh.mockReturnValueOnce(pending.promise);

    render(<App />);
    await screen.findByText("INITIAL");
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));

    await act(async () => {
      capturedListener?.(makeSnapshot("PUSHED", "2026-12-10T00:00:05.000Z"));
    });
    await screen.findByText("PUSHED");

    await act(async () => {
      pending.resolve(makeSnapshot("OLDER", "2026-12-10T00:00:01.000Z"));
    });
    await waitFor(() => expect(screen.queryByText("OLDER")).toBeNull());
    expect(screen.getByText("PUSHED")).toBeTruthy();
  });

  it("StrictMode registers exactly one snapshot listener", async () => {
    render(
      <React.StrictMode>
        <App />
      </React.StrictMode>
    );
    await screen.findByText("INITIAL");
    await waitFor(() => expect(activeListeners).toBe(1));
  });
});

describe("App connection states", () => {
  it("keeps the loaded snapshot visible when subscribe fails", async () => {
    deckMock.subscribe.mockRejectedValue(new Error("Failed to fetch"));

    render(<App />);
    expect(await screen.findByText("INITIAL")).toBeTruthy();
    expect(await screen.findByText("连接中断 · 正在重连")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "无法连接本地 Agent" })).toBeNull();
  });

  it("retries initial failures with backoff and lands on a friendly error screen", async () => {
    vi.useFakeTimers();
    deckMock.getSnapshot.mockRejectedValue(new Error("Failed to fetch"));

    render(<App />);
    await flush();
    expect(screen.getByText(/正在连接本地 Agent 网关/)).toBeTruthy();

    for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
    }

    expect(screen.getByRole("heading", { name: "无法连接本地 Agent" })).toBeTruthy();
    expect(screen.getByText("本地网关没有响应")).toBeTruthy();
    const diagnostics = screen.getByText(/Failed to fetch/);
    expect(diagnostics.closest("details")).not.toBeNull();

    deckMock.getSnapshot.mockResolvedValue(makeSnapshot());
    fireEvent.click(screen.getByRole("button", { name: "重试连接" }));
    await flush();
    expect(screen.getByText("INITIAL")).toBeTruthy();
  });
});

describe("App navigation", () => {
  it("resets the main scroll and document title on view change", async () => {
    render(<App />);
    await screen.findByText("INITIAL");
    const main = document.querySelector("main.main-scroll") as HTMLElement;
    expect(main.id).toBe("main-content");
    main.scrollTop = 480;

    fireEvent.click(screen.getByRole("button", { name: "会话" }));
    await screen.findByRole("heading", { name: "会话" });

    expect(main.scrollTop).toBe(0);
    expect(document.title).toBe("会话 / AgentDeck");
    expect(screen.getByRole("button", { name: "会话" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "指挥中心" }).getAttribute("aria-current")).toBeNull();
  });

  it("exposes skip link, connection and reminder semantics", async () => {
    render(<App />);
    await screen.findByText("INITIAL");

    expect(screen.getByRole("link", { name: "跳到主内容" }).getAttribute("href")).toBe("#main-content");
    expect(document.querySelector(".search-trigger")?.getAttribute("aria-keyshortcuts")).toBe("Control+K");
    expect(screen.getByRole("button", { name: "刷新" }).getAttribute("aria-busy")).toBe("false");
    expect(screen.getByRole("button", { name: /待处理事项/ })).toBeTruthy();
    expect(document.querySelectorAll(".provider-filter[aria-pressed]").length).toBeGreaterThan(0);
    expect(document.querySelector(".provider-filter")?.getAttribute("aria-pressed")).toBe("false");
  });

  it("does not navigate away when the platform filter is clicked on another page", async () => {
    render(<App />);
    await screen.findByText("INITIAL");
    fireEvent.click(screen.getByRole("button", { name: "活动" }));
    await screen.findByRole("heading", { name: "活动" });

    const provider = document.querySelector(".provider-filter") as HTMLElement;
    fireEvent.click(provider);

    expect(screen.getByRole("heading", { name: "活动" })).toBeTruthy();
    expect(await screen.findByText("平台筛选只作用于「指挥中心」与「会话」")).toBeTruthy();
  });

  it("blocks navigation from a dirty settings page and can discard the changes", async () => {
    render(<App />);
    await screen.findByText("INITIAL");
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await screen.findByRole("heading", { name: "设置" });
    fireEvent.click(screen.getByRole("button", { name: "标记脏" }));

    fireEvent.click(screen.getByRole("button", { name: "会话" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("有未保存的更改");
    expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "留在本页" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "会话" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "放弃更改" }));
    await screen.findByRole("heading", { name: "会话" });
    expect(guardState.saveCalls).toBe(0);
  });

  it("saves a dirty settings page before leaving it", async () => {
    render(<App />);
    await screen.findByText("INITIAL");
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await screen.findByRole("heading", { name: "设置" });
    fireEvent.click(screen.getByRole("button", { name: "标记脏" }));

    fireEvent.click(screen.getByRole("button", { name: "会话" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "保存并离开" }));

    await screen.findByRole("heading", { name: "会话" });
    expect(guardState.saveCalls).toBe(1);
  });

  it("treats Escape in the unsaved dialog as staying on the page", async () => {
    render(<App />);
    await screen.findByText("INITIAL");
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await screen.findByRole("heading", { name: "设置" });
    fireEvent.click(screen.getByRole("button", { name: "标记脏" }));

    fireEvent.click(screen.getByRole("button", { name: "会话" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
  });
});

describe("App mutation feedback", () => {
  it("marks demo actions and reports a failed refresh separately", async () => {
    deckMock.getSnapshot.mockResolvedValue(makeSnapshot("INITIAL", "2026-12-10T00:00:00.000Z", true));
    deckMock.refresh.mockRejectedValue(new Error("Failed to fetch"));

    render(<App />);
    await screen.findByText("INITIAL");
    fireEvent.click(screen.getByRole("button", { name: "测试停止" }));

    expect(await screen.findByText("已请求停止：项目（演示）")).toBeTruthy();
    expect(await screen.findByText("刷新失败：本地网关没有响应")).toBeTruthy();
    expect(screen.queryByText(/操作失败/)).toBeNull();
  });
});

describe("Toasts", () => {
  it("pauses auto-dismiss on hover and resumes after leaving", async () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<Toasts toasts={[{ id: 7, message: "操作失败", tone: "error" }]} onDismiss={onDismiss} />);

    const toast = screen.getByRole("alert");
    fireEvent.mouseEnter(toast);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.mouseLeave(toast);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(onDismiss).toHaveBeenCalledWith(7);
  });
});

describe("ErrorBoundary", () => {
  it("renders a recoverable screen instead of a blank window", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { ErrorBoundary } = await import("./components/ErrorBoundary");
    function Boom(): React.ReactElement {
      throw new Error("boom-render");
    }
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>
    );

    expect(screen.getByRole("heading", { name: "界面遇到问题" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新加载" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制错误信息" })).toBeTruthy();
    expect(screen.getByText(/boom-render/).closest("details")).not.toBeNull();
    errorSpy.mockRestore();
  });
});
