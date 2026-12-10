// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DashboardSnapshot, DeckEvent } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { Activity } from "./Activity";
import { ActivityFeed } from "../components/ActivityFeed";

afterEach(cleanup);

const snapshotWith = (overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot => ({
  ...structuredClone(demoSnapshot),
  ...overrides
});

const localAt = (daysAgo: number, hour: number, minute = 0) => {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
};

const makeEvent = (overrides: Partial<DeckEvent> = {}): DeckEvent => {
  const agent = demoSnapshot.agents[0];
  return {
    id: "ev_test",
    agentId: agent.id,
    provider: agent.provider,
    kind: "tool",
    title: "运行测试套件",
    detail: "26 个契约测试",
    at: localAt(0, 12),
    level: "info",
    ...overrides
  };
};

const chip = (label: string) =>
  screen.getByRole("button", { name: new RegExp(`^${label} \\d+$`) }) as HTMLButtonElement;

describe("Activity", () => {
  it("keeps the filter chips as the only summary and uses one event vocabulary", () => {
    render(<Activity snapshot={snapshotWith()} onOpenAgent={vi.fn()} onClear={vi.fn()} />);

    // P2-7: the five-card summary strip duplicated the chips and is gone.
    expect(document.querySelector(".activity-summary-strip")).toBeNull();
    expect(screen.queryByText("事件总数")).toBeNull();
    expect(screen.queryByText("覆盖 Agent")).toBeNull();

    // Chip labels and per-event type labels are the same words.
    expect(chip("全部事件").getAttribute("aria-pressed")).toBe("true");
    expect(chip("工具调用").getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(chip("工具调用"));
    expect(chip("工具调用").getAttribute("aria-pressed")).toBe("true");
    const kindChips = Array.from(document.querySelectorAll(".event-kind-chip")).map(
      (node) => node.textContent
    );
    expect(kindChips.length).toBeGreaterThan(0);
    expect(kindChips.every((label) => label === "工具调用")).toBe(true);
  });

  it("searches events and offers a way out of a filtered empty state", () => {
    render(<Activity snapshot={snapshotWith()} onOpenAgent={vi.fn()} onClear={vi.fn()} />);

    const search = screen.getByLabelText("搜索事件");
    fireEvent.change(search, { target: { value: "不会匹配的关键词" } });
    expect(screen.getByText("没有匹配的事件")).toBeTruthy();
    expect(screen.getByText("清空筛选后重试，或等待新的动态。")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.queryByText("没有匹配的事件")).toBeNull();
  });

  it("separates a truly empty log from a filtered empty result", () => {
    render(
      <Activity
        snapshot={snapshotWith({ events: [] })}
        onOpenAgent={vi.fn()}
        onClear={vi.fn()}
      />
    );
    expect(screen.getByText("还没有事件")).toBeTruthy();
    expect(screen.getByText("Agent 产生动态后，事件会实时出现在这里。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "清除筛选" })).toBeNull();

    cleanup();
    render(
      <Activity
        snapshot={snapshotWith({ events: [makeEvent()] })}
        onOpenAgent={vi.fn()}
        onClear={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("搜索事件"), { target: { value: "zzz" } });
    expect(screen.getByText("没有匹配的事件")).toBeTruthy();
    expect(screen.getByRole("button", { name: "清除筛选" })).toBeTruthy();
  });

  it("groups events by local day and keeps the full time out of the card", () => {
    render(
      <Activity
        snapshot={snapshotWith({
          events: [
            makeEvent({ id: "ev_today", at: localAt(0, 12), title: "今天的事件" }),
            makeEvent({ id: "ev_yesterday", at: localAt(1, 12), title: "昨天的事件" })
          ]
        })}
        onOpenAgent={vi.fn()}
        onClear={vi.fn()}
      />
    );

    expect(screen.getByRole("region", { name: "今天" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "昨天" })).toBeTruthy();
    expect(screen.getAllByText("1 条")).toHaveLength(2);
    // P2-33: the card no longer repeats the full date next to the time column.
    expect(document.querySelectorAll(".timeline-fulltime")).toHaveLength(0);
    const time = document.querySelector(".timeline-time-col") as HTMLElement;
    expect(time.title).toMatch(/月.*日/);
  });

  it("disables clearing in read-only mode", () => {
    const onClear = vi.fn();
    render(
      <Activity
        snapshot={snapshotWith({ settings: { ...demoSnapshot.settings, readOnly: true } })}
        onOpenAgent={vi.fn()}
        onClear={onClear}
      />
    );
    const clear = screen.getByRole("button", { name: /清空活动记录/ }) as HTMLButtonElement;
    expect(clear.disabled).toBe(true);
    expect(clear.title).toBe("只读模式下不能清空活动记录");
    fireEvent.click(clear);
    expect(onClear).not.toHaveBeenCalled();
  });

  it("uses h2 rail headings and explains the record cap", () => {
    render(<Activity snapshot={snapshotWith()} onOpenAgent={vi.fn()} onClear={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 2, name: "事件类型分布" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "最活跃会话" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "数据来源" })).toBeTruthy();
    expect(screen.getByText(/当前记录（最多 240 条）/)).toBeTruthy();
    expect(screen.getByText(/完整记录见各 Agent 自己的目录/)).toBeTruthy();
    expect(screen.getByText("仅本机读取")).toBeTruthy();
  });

  it("opens an agent from a timeline entry with a labelled button", () => {
    const onOpenAgent = vi.fn();
    const agent = demoSnapshot.agents[0];
    render(
      <Activity
        snapshot={snapshotWith({ events: [makeEvent({ title: "运行测试套件" })] })}
        onOpenAgent={onOpenAgent}
        onClear={vi.fn()}
      />
    );
    const card = screen.getByRole("button", { name: /运行测试套件 · 工具调用 · .* · \d{2}:\d{2}/ });
    fireEvent.click(card);
    expect(onOpenAgent).toHaveBeenCalledWith(expect.objectContaining({ id: agent.id }));
  });

  it("keeps orphan events readable but not clickable", () => {
    render(
      <Activity
        snapshot={snapshotWith({
          events: [makeEvent({ id: "ev_orphan", agentId: "missing:agent", title: "孤儿事件" })]
        })}
        onOpenAgent={vi.fn()}
        onClear={vi.fn()}
      />
    );
    expect(screen.getByText("孤儿事件")).toBeTruthy();
    expect(document.querySelector(".timeline-card.is-static")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /孤儿事件/ })).toBeNull();
  });
});

describe("ActivityFeed", () => {
  it("labels the open button by Agent instead of reading as an arrow", () => {
    const onAgent = vi.fn();
    const agent = demoSnapshot.agents[0];
    render(
      <ActivityFeed events={[makeEvent()]} agents={demoSnapshot.agents} onAgent={onAgent} />
    );
    const open = screen.getByRole("button", { name: `查看 ${agent.name} 的会话` });
    expect(open.textContent?.includes("↗")).toBe(false);
    expect(open.closest(".activity-item")).toBeTruthy();
    fireEvent.click(open);
    expect(onAgent).toHaveBeenCalledWith(expect.objectContaining({ id: agent.id }));
  });

  it("keeps the empty line for an empty feed", () => {
    render(<ActivityFeed events={[]} agents={demoSnapshot.agents} />);
    expect(screen.getByText("暂无活动记录")).toBeTruthy();
  });
});
