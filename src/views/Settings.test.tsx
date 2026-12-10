// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  ControlResult,
  DashboardSnapshot,
  DeckSettings,
  DisplayDevice,
  UpdateInfo,
  UpdateProgress
} from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { deck } from "../lib/deckClient";
import { Settings, type SettingsGuard } from "./Settings";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const noop = () => undefined;

const snapshotWith = (overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot => ({
  ...structuredClone(demoSnapshot),
  ...overrides
});

interface RenderOptions {
  onRefresh?: () => Promise<void>;
  onSave?: (settings: DeckSettings) => Promise<void>;
  onGuardChange?: (guard: SettingsGuard | null) => void;
}

const renderSettings = (overrides: Partial<DashboardSnapshot> = {}, options: RenderOptions = {}) => {
  const onSave = vi.fn<(settings: DeckSettings) => Promise<void>>(options.onSave);
  const onRefresh = vi.fn<() => Promise<void>>(options.onRefresh ?? (async () => undefined));
  render(
    <Settings
      snapshot={snapshotWith(overrides)}
      onSave={onSave}
      onOpenPath={noop}
      onClearEvents={noop}
      onToast={noop}
      onRefresh={onRefresh}
      onGuardChange={options.onGuardChange}
    />
  );
  return { onSave, onRefresh };
};

const displayCard = () => document.getElementById("settings-display") as HTMLElement;

const openDisplayDialog = () => {
  fireEvent.click(screen.getByRole("button", { name: "配置监视屏" }));
  return screen.getByRole("dialog", { name: "外接监视屏" });
};

// A page row starts with its own label; matching by substring would also hit
// the descriptions of other rows.
const pageRow = (dialog: HTMLElement, label: string) =>
  within(dialog).getByRole("listitem", {
    name: (_name, element) => (element.textContent ?? "").startsWith(label)
  });
const portInput = () => screen.queryByRole("spinbutton", { name: "监视屏端口" });

/** A paired screen plus the feed state that has seen it poll. */
const connectedDisplay = () => {
  const now = new Date().toISOString();
  const device: DisplayDevice = {
    id: "dev-1",
    name: "AgentDeck-1A2B",
    ip: "192.168.1.42",
    pairedAt: now,
    lastPollAt: now
  };
  return {
    settings: {
      ...demoSnapshot.settings,
      display: {
        ...demoSnapshot.settings.display!,
        enabled: true,
        devices: [device]
      }
    },
    displayStatus: {
      enabled: true,
      running: true,
      port: 47824,
      lanIp: "192.168.1.20",
      error: null,
      lastPollAt: now,
      devices: [device],
      pairingOpensInSecs: null
    }
  };
};

describe("Settings hardware display section", () => {
  it("summarizes the display on a compact card without opening the dialog", () => {
    renderSettings();
    const card = displayCard();

    expect(card).toBeTruthy();
    expect(within(card).getByRole("heading", { name: "外接监视屏" })).toBeTruthy();
    expect(within(card).getByText("状态推送未启用")).toBeTruthy();
    expect(within(card).getByText("已配对 0 块屏幕 · 6 个页面 · 每 5 秒翻一屏")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "配置监视屏" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not treat a screen polling as an unsaved change", () => {
    const connected = connectedDisplay();
    const first = snapshotWith(connected);
    const onSave = vi.fn();
    const view = render(
      <Settings
        snapshot={first}
        onSave={onSave}
        onOpenPath={noop}
        onClearEvents={noop}
        onToast={noop}
        onRefresh={async () => undefined}
      />
    );
    expect(screen.queryByText(/项未保存/)).toBeNull();

    const display = first.settings.display!;
    const device = display.devices[0];
    const next = snapshotWith({
      settings: {
        ...first.settings,
        display: {
          ...display,
          devices: [{ ...device, lastPollAt: new Date(Date.now() + 5_000).toISOString() }]
        }
      },
      displayStatus: first.displayStatus
    });
    view.rerender(
      <Settings
        snapshot={next}
        onSave={onSave}
        onOpenPath={noop}
        onClearEvents={noop}
        onToast={noop}
        onRefresh={async () => undefined}
      />
    );
    expect(screen.queryByText(/项未保存/)).toBeNull();
  });

  it("opens a dialog inside the focus trap and returns focus to the opener", async () => {
    renderSettings();
    const opener = screen.getByRole("button", { name: "配置监视屏" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog", { name: "外接监视屏" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it("shows the setup path up front, with the success condition once enabled", () => {
    renderSettings();
    const dialog = openDisplayDialog();

    expect(within(dialog).getByText("状态推送未启用")).toBeTruthy();
    expect(
      within(dialog).getByText(/先打开上面的开关并保存，再按下面三步连接屏幕/)
    ).toBeTruthy();
    // The three steps are readable before enabling, so the flow is clear up front.
    expect(within(dialog).getByText("AgentDeck-XXXX")).toBeTruthy();
    expect(within(dialog).getByText("192.168.4.1")).toBeTruthy();
    expect(within(dialog).queryByText(/就配置完成了/)).toBeNull();

    fireEvent.click(within(dialog).getByRole("switch", { name: "启用状态推送" }));

    expect(within(dialog).getByRole("status").textContent).toContain("保存设置后生效");
    expect(within(dialog).getByText(/就配置完成了/)).toBeTruthy();
    expect(within(dialog).getByText(/UDP 47824/)).toBeTruthy();
  });

  it("reveals the port once enabled and saves display.enabled", async () => {
    const { onSave } = renderSettings();
    const dialog = openDisplayDialog();
    expect(portInput()).toBeNull();

    fireEvent.click(within(dialog).getByRole("switch", { name: "启用状态推送" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "展开" }));
    expect(portInput()).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].display?.enabled).toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("saves a changed monitor port", async () => {
    const { onSave } = renderSettings({
      settings: {
        ...demoSnapshot.settings,
        display: { ...demoSnapshot.settings.display!, enabled: true }
      }
    });
    const dialog = openDisplayDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "展开" }));

    fireEvent.change(portInput()!, { target: { value: "47830" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].display?.port).toBe(47830);
  });

  it("saves the weather city from the advanced section, trimmed on blur", async () => {
    const { onSave } = renderSettings({
      settings: {
        ...demoSnapshot.settings,
        display: { ...demoSnapshot.settings.display!, enabled: true }
      }
    });
    const dialog = openDisplayDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "展开" }));

    // The field lives in the 高级 section and starts empty in the demo settings.
    const advanced = within(dialog).getByRole("region", { name: "高级" });
    const cityInput = within(advanced).getByRole("textbox", {
      name: "天气城市"
    }) as HTMLInputElement;
    expect(cityInput.value).toBe("");
    expect(cityInput.placeholder).toBe("例如：上海，留空不显示");

    fireEvent.change(cityInput, { target: { value: "  上海 " } });
    // Spaces are only trimmed when the field loses focus, never while typing.
    fireEvent.focusOut(cityInput);
    expect(cityInput.value).toBe("上海");

    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].display?.weatherCity).toBe("上海");
  });

  it("disables the weather city field in read-only mode", () => {
    renderSettings({
      settings: {
        ...demoSnapshot.settings,
        readOnly: true,
        display: { ...demoSnapshot.settings.display!, enabled: true }
      }
    });
    const dialog = openDisplayDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "展开" }));

    const cityInput = within(dialog).getByRole("textbox", {
      name: "天气城市"
    }) as HTMLInputElement;
    expect(cityInput.disabled).toBe(true);
    expect(cityInput.getAttribute("title")).toBe("只读模式下不能修改监视屏设置");
  });

  it("reorders the rotation and saves the new page order", async () => {
    const { onSave } = renderSettings();
    const dialog = openDisplayDialog();
    expect(within(pageRow(dialog, "总览")).getByText("1")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "上移进度页面" }));

    expect(within(pageRow(dialog, "进度")).getByText("1")).toBeTruthy();
    expect(within(pageRow(dialog, "总览")).getByText("2")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0][0].display;
    expect(saved?.pages.slice(0, 3)).toEqual(["progress", "overview", "balance"]);
  });

  it("discards draft edits when cancelled", async () => {
    const { onSave } = renderSettings();
    let dialog = openDisplayDialog();

    fireEvent.click(within(dialog).getByRole("button", { name: "上移进度页面" }));
    fireEvent.click(within(dialog).getByRole("switch", { name: "启用状态推送" }));
    expect(within(dialog).getByText("状态推送已启用")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onSave).not.toHaveBeenCalled();

    dialog = openDisplayDialog();
    expect(within(pageRow(dialog, "总览")).getByText("1")).toBeTruthy();
    expect(within(dialog).getByText("状态推送未启用")).toBeTruthy();
  });

  it("shows the local address and the last poll of a connected screen", () => {
    const connected = connectedDisplay();
    renderSettings(connected);
    const dialog = openDisplayDialog();

    expect(within(dialog).getByText("http://192.168.1.20:47824")).toBeTruthy();
    expect(within(dialog).getByRole("status").textContent).toContain("刚刚");
  });

  it("revokes a paired screen through the gateway", async () => {
    const connected = connectedDisplay();
    const forget = vi
      .spyOn(deck, "forgetDisplayDevice")
      .mockResolvedValue({ ok: true, message: "已解除配对" });
    const { onRefresh } = renderSettings(connected);
    const dialog = openDisplayDialog();

    expect(within(dialog).getByText("AgentDeck-1A2B")).toBeTruthy();
    expect(within(dialog).getByText(/192\.168\.1\.42/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /解除配对/ }));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "解除配对" }));

    await waitFor(() => expect(forget).toHaveBeenCalledWith("dev-1"));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it("saves the empty-page filter", async () => {
    const { onSave } = renderSettings();
    const dialog = openDisplayDialog();
    const filter = within(dialog).getByRole("switch", { name: "隐藏空数据页面" });
    expect(filter.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(filter);
    expect(filter.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].display?.skipEmptyPages).toBe(true);
  });

  it("does not offer a disabled page as a fixed choice", () => {
    renderSettings();
    const dialog = openDisplayDialog();
    fireEvent.click(within(dialog).getByRole("switch", { name: "显示余额页面" }));

    expect(within(dialog).queryByRole("option", { name: "固定显示：余额" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("switch", { name: "显示余额页面" }));
    expect(within(dialog).getByRole("option", { name: "固定显示：余额" })).toBeTruthy();
  });

  it("returns to rotation when the pinned page is disabled", () => {
    renderSettings();
    const dialog = openDisplayDialog();

    fireEvent.click(within(dialog).getByRole("switch", { name: "显示时钟页面" }));
    fireEvent.change(within(dialog).getByLabelText("显示方式"), { target: { value: "balance" } });
    expect(within(dialog).queryByLabelText("每屏停留时间")).toBeNull();

    fireEvent.click(within(dialog).getByRole("switch", { name: "显示余额页面" }));
    expect((within(dialog).getByLabelText("显示方式") as HTMLSelectElement).value).toBe("");
    expect(within(dialog).getByLabelText("每屏停留时间")).toBeTruthy();
  });

  it("keeps the card and dialog usable when the gateway sends no display settings", async () => {
    const settings = { ...demoSnapshot.settings };
    delete settings.display;
    const { onSave } = renderSettings({ settings });

    expect(within(displayCard()).getByText(/已配对 0 块屏幕 · 6 个页面/)).toBeTruthy();
    const dialog = openDisplayDialog();
    fireEvent.click(within(dialog).getByRole("switch", { name: "启用状态推送" }));
    fireEvent.click(screen.getByRole("button", { name: "保存并关闭" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0][0].display;
    expect(saved).toMatchObject({ enabled: true, port: 47824 });
    expect(saved?.pages).toHaveLength(6);
  });

  it("disables every mutating control in read-only mode", () => {
    renderSettings({ settings: { ...demoSnapshot.settings, readOnly: true } });
    const dialog = openDisplayDialog();

    const enable = within(dialog).getByRole("switch", { name: "启用状态推送" }) as HTMLButtonElement;
    expect(enable.disabled).toBe(true);
    expect(enable.getAttribute("title")).toBe("只读模式下不能修改监视屏设置");
    const clock = within(dialog).getByRole("switch", { name: "显示时钟页面" }) as HTMLButtonElement;
    expect(clock.disabled).toBe(true);
    const save = screen.getByRole("button", { name: "保存并关闭" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(within(dialog).getByText(/只读模式下不能修改监视屏设置/)).toBeTruthy();
  });

  it("locks the footer while a save is in flight", async () => {
    let finish!: () => void;
    renderSettings(
      {},
      {
        onSave: () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      }
    );
    const dialog = openDisplayDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存并关闭" }));

    expect((within(dialog).getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    const saving = within(dialog).getByRole("button", { name: "保存中…" }) as HTMLButtonElement;
    expect(saving.disabled).toBe(true);

    finish();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the draft and the page form untouched when a save is rejected", async () => {
    const { onSave } = renderSettings(
      {},
      { onSave: () => Promise.reject(new Error("保存失败")) }
    );
    const dialog = openDisplayDialog();
    fireEvent.click(within(dialog).getByRole("switch", { name: "启用状态推送" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存并关闭" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    // The dialog stays open with the draft, and the page form behind still
    // reports the saved (disabled) state.
    expect(within(dialog).getByText("状态推送已启用")).toBeTruthy();
    expect(within(displayCard()).getByText("状态推送未启用")).toBeTruthy();
    await waitFor(() =>
      expect((within(dialog).getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(
        false
      )
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(displayCard()).getByText("状态推送未启用")).toBeTruthy();
  });
});

const availableUpdate: UpdateInfo = {
  currentVersion: "1.0.0",
  latestVersion: "0.12.0",
  updateAvailable: true,
  releaseName: "AgentDeck 0.12.0",
  releaseUrl: "https://github.com/xumengoliver/AgentDeck/releases/tag/v0.12.0",
  downloadUrl:
    "https://github.com/xumengoliver/AgentDeck/releases/download/v0.12.0/AgentDeck-0.12.0-windows-x64-setup.exe",
  notes: ""
};

describe("Settings update download", () => {
  it("shows streaming progress while the installer downloads, then clears it", async () => {
    vi.spyOn(deck, "checkUpdate").mockResolvedValue(availableUpdate);

    // The listener reports progress through the captured handler.
    let pushProgress: (progress: UpdateProgress) => void = () => undefined;
    const unsubscribe = vi.fn();
    const subscribe = vi.spyOn(deck, "onUpdateProgress").mockImplementation(async (handler) => {
      pushProgress = handler;
      return unsubscribe;
    });

    // Keep the command in flight until the test resolves it.
    let finishDownload!: (result: ControlResult) => void;
    const download = vi.spyOn(deck, "downloadUpdate").mockImplementation(
      () =>
        new Promise<ControlResult>((resolve) => {
          finishDownload = resolve;
        })
    );

    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    fireEvent.click(await screen.findByRole("button", { name: "下载并打开安装包" }));

    await waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
    expect(download).toHaveBeenCalledWith(availableUpdate.downloadUrl, "0.12.0");

    // Before the first sample the length is unknown: an indeterminate bar.
    const started = screen.getByRole("progressbar");
    expect(started.getAttribute("aria-valuenow")).toBeNull();
    expect(started.className).toContain("is-indeterminate");

    await act(async () => {
      pushProgress({ downloaded: 12.3 * 1024 * 1024, total: null });
    });
    expect(screen.getByText("已下载 12.3 MB")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();

    await act(async () => {
      pushProgress({ downloaded: 50, total: 100 });
    });
    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(screen.getByText("下载中 50%")).toBeTruthy();

    await act(async () => {
      finishDownload({
        ok: true,
        message: "更新包已下载并通过安装器打开：/tmp/AgentDeck-0.12.0-setup.exe"
      });
    });
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "下载并打开安装包" })).toBeTruthy();
  });
});

const readOnlySnapshot = () => ({
  settings: { ...demoSnapshot.settings, readOnly: true }
});

describe("Settings read-only closure", () => {
  it("shows the persistent scope banner and locks every write control", () => {
    renderSettings(readOnlySnapshot());

    const banner = document.getElementById("settings-readonly-banner");
    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain("已禁用：停止/恢复、审批、账号池、GitHub 同步、接入安装、设置保存");
    expect(banner!.textContent).toContain("仍可改：悬浮组件显示、演示模式（即时生效）");

    // Saving is disabled and points at the banner, not only at a hover title.
    const save = screen.getByRole("button", { name: "保存设置" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(save.getAttribute("aria-describedby")).toBe("settings-readonly-banner");

    // Read-only is a matrix: every form write control is locked.
    const port = screen.getByRole("spinbutton", { name: "本地网关端口" }) as HTMLInputElement;
    expect(port.disabled).toBe(true);
    expect(port.getAttribute("aria-describedby")).toBe("settings-readonly-banner");
    expect((screen.getByRole("switch", { name: "开机自启" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("switch", { name: "系统通知" }) as HTMLButtonElement).disabled).toBe(true);
    for (const name of [/自动放行/, /关闭审批拦截/]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    expect((screen.getByRole("button", { name: /清空活动记录/ }) as HTMLButtonElement).disabled).toBe(true);
    // The account pools and sync sit in disabled fieldsets.
    expect(document.getElementById("settings-sync")!.hasAttribute("disabled")).toBe(true);
    expect(document.getElementById("settings-provider-pools")!.hasAttribute("disabled")).toBe(true);
  });

  it("keeps the interface-preference switches usable and labeled as immediate", () => {
    renderSettings(readOnlySnapshot());
    // The widget toggle is an instant interface preference; the demo switch is
    // only available in the desktop app, so a browser preview disables it.
    expect((screen.getByRole("switch", { name: "显示悬浮小组件" }) as HTMLButtonElement).disabled).toBe(
      false
    );
    expect(screen.getAllByText("即时生效").length).toBeGreaterThanOrEqual(6);
  });

  it("only saves the switch that turns read-only off", async () => {
    const onSave = vi.fn<(settings: DeckSettings) => Promise<void>>(async () => undefined);
    renderSettings(readOnlySnapshot(), { onSave });

    // The read-only switch itself stays interactive: it is the way out.
    fireEvent.click(screen.getByRole("switch", { name: "只读模式" }));
    const save = screen.getByRole("button", { name: "关闭只读并保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    expect(screen.getByText("有 1 项未保存")).toBeTruthy();

    fireEvent.click(save);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].readOnly).toBe(false);
  });
});

describe("Settings dirty guard", () => {
  it("reports the dirty state and exposes a save the shell can await", async () => {
    const guards: (SettingsGuard | null)[] = [];
    const onSave = vi.fn(async () => undefined);
    renderSettings({}, { onSave, onGuardChange: (guard) => guards.push(guard) });
    const latest = () => guards[guards.length - 1];

    expect(latest()?.dirty).toBe(false);
    fireEvent.click(screen.getByRole("switch", { name: "开机自启" }));
    await waitFor(() => expect(latest()?.dirty).toBe(true));
    expect(screen.getByText("有 1 项未保存")).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "系统通知" }));
    await waitFor(() => expect(screen.getByText("有 2 项未保存")).toBeTruthy());

    let saved = false;
    await act(async () => {
      saved = await latest()!.save();
    });
    expect(saved).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(latest()?.dirty).toBe(false));
    expect(screen.queryByText(/项未保存/)).toBeNull();
  });

  it("keeps the guard dirty when the save is rejected", async () => {
    const guards: (SettingsGuard | null)[] = [];
    renderSettings(
      {},
      { onSave: () => Promise.reject(new Error("保存失败")), onGuardChange: (guard) => guards.push(guard) }
    );

    fireEvent.click(screen.getByRole("switch", { name: "开机自启" }));
    await waitFor(() => expect(guards[guards.length - 1]?.dirty).toBe(true));

    let saved = true;
    await act(async () => {
      saved = await guards[guards.length - 1]!.save();
    });
    expect(saved).toBe(false);
    expect(guards[guards.length - 1]!.dirty).toBe(true);
    expect(screen.getByText("有 1 项未保存")).toBeTruthy();
  });
});

describe("Settings update card", () => {
  it("shows the release name and opens the release page", async () => {
    vi.spyOn(deck, "checkUpdate").mockResolvedValue(availableUpdate);
    const openExternal = vi.spyOn(deck, "openExternal").mockResolvedValue(undefined);
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    expect(await screen.findByText("AgentDeck 0.12.0")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看发布说明" }));
    await waitFor(() =>
      expect(openExternal).toHaveBeenCalledWith(availableUpdate.releaseUrl)
    );
  });

  it("falls back to the release page while the download assets are still building", async () => {
    vi.spyOn(deck, "checkUpdate").mockResolvedValue({ ...availableUpdate, downloadUrl: null });
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    expect(
      await screen.findByText("发布资产仍在构建，请前往发布页下载。")
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "前往发布页" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "下载并打开安装包" })).toBeNull();
  });

  it("folds the release notes behind a summary", async () => {
    vi.spyOn(deck, "checkUpdate").mockResolvedValue({
      ...availableUpdate,
      notes: "1.0.0：更稳的更新链路与只读闭环"
    });
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    const summary = await screen.findByText("更新说明");
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("1.0.0：更稳的更新链路与只读闭环");
  });
});

describe("Settings copy and accessibility", () => {
  it("uses the reviewed copy for the page and the approval modes", () => {
    renderSettings();
    expect(
      screen.getByText("只读、审批、账号池、通知与显示；设置只保存在本机。")
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /自动放行（只记录）/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /关闭审批拦截/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "其他 API 账号池" })).toBeTruthy();
    expect(screen.getByText("仅本次运行")).toBeTruthy();
    expect(screen.getByText(/悬浮组件为鼠标优先/)).toBeTruthy();
  });

  it("marks the active index entry with aria-current and focuses the jumped-to heading", () => {
    renderSettings();
    // happy-dom has no IntersectionObserver, so the first section stays current.
    let nav = screen.getByRole("navigation", { name: "设置分区" });
    expect(
      within(nav).getByRole("button", { name: "通用" }).getAttribute("aria-current")
    ).toBe("true");

    fireEvent.click(within(nav).getByRole("button", { name: "通知" }));
    const heading = screen.getByRole("heading", { name: "通知" });
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute("tabindex")).toBe("-1");

    nav = screen.getByRole("navigation", { name: "设置分区" });
    expect(within(nav).getByRole("button", { name: "通知" }).getAttribute("aria-current")).toBe(
      "true"
    );
  });

  it("localizes reasoning depth and locks model parameters in read-only mode", () => {
    renderSettings({ settings: { ...demoSnapshot.settings, readOnly: true } });
    fireEvent.click(screen.getByRole("button", { name: /检查 \/ 配置/ }));
    const dialog = screen.getByRole("dialog", { name: "模型参数" });

    // Raw English effort values never reach the table.
    expect(within(dialog).queryByText("low")).toBeNull();
    expect(within(dialog).queryByText("medium")).toBeNull();
    expect(within(dialog).getAllByText(/^(低|中|高|最高)$/).length).toBeGreaterThan(0);

    expect(
      (within(dialog).getByRole("button", { name: /自定义模型/ }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (within(dialog).getByRole("button", { name: /恢复内置/ }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(within(dialog).getByText(/只读模式下模型参数只能查看/)).toBeTruthy();
  });

  it("explains the reasoning labels in the custom model editor", () => {
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: /检查 \/ 配置/ }));
    const dialog = screen.getByRole("dialog", { name: "模型参数" });
    fireEvent.click(within(dialog).getByRole("button", { name: /自定义模型/ }));

    const selects = within(dialog).getAllByRole("combobox");
    const reasoning = selects.find((select) =>
      (select as HTMLSelectElement).querySelector('option[value="max"]')
    ) as HTMLSelectElement;
    expect(reasoning).toBeTruthy();
    expect(reasoning.value).toBe("medium");
    expect(within(reasoning).getByRole("option", { name: "最高" })).toBeTruthy();
    expect(within(reasoning).queryByRole("option", { name: "max" })).toBeNull();
  });
});

