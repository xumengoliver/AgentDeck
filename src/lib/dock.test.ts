import { describe, expect, it } from "vitest";
import { dockSideForBounds, dockWindowPosition } from "./dock";

const monitor = { x: 0, y: 0, width: 1440, height: 900 };
const size = { width: 320, height: 430 };

describe("widget docking", () => {
  it("docks to the top when dropped near the menu bar", () => {
    expect(dockSideForBounds(monitor, { x: 500, y: 20 }, size)).toBe("top");
  });

  it("docks to the left or right by horizontal midpoint", () => {
    expect(dockSideForBounds(monitor, { x: 40, y: 300 }, size)).toBe("left");
    expect(dockSideForBounds(monitor, { x: 1100, y: 300 }, size)).toBe("right");
  });

  it("handles monitors with negative origins", () => {
    const leftMonitor = { x: -1512, y: 0, width: 1512, height: 982 };
    expect(dockSideForBounds(leftMonitor, { x: -1470, y: 300 }, size)).toBe("left");
    expect(dockSideForBounds(leftMonitor, { x: -900, y: 20 }, size)).toBe("top");
  });
});

describe("the docked widget's position", () => {
  // 2560x1440 at 125% with a 48px taskbar: work area is 2560x1380.
  const workArea = { x: 0, y: 0, width: 2560, height: 1380 };
  const rail = { width: 23, height: 188 };

  it("sits flush against the right edge when collapsed", () => {
    const { x, y } = dockWindowPosition(workArea, rail, "right");
    expect(x + rail.width).toBe(workArea.width);
    expect(y).toBe(Math.round((workArea.height - rail.height) / 2));
  });

  it("sits flush against the left edge when collapsed", () => {
    expect(dockWindowPosition(workArea, rail, "left").x).toBe(0);
  });

  it("sits flush against the top of the work area", () => {
    const topBar = { width: 300, height: 30 };
    const { x, y } = dockWindowPosition(workArea, topBar, "top");
    expect(y).toBe(0);
    expect(x).toBe(Math.round((workArea.width - topBar.width) / 2));
  });

  it("keeps the expanded panel flush too, so hovering adds no gap", () => {
    const panel = { width: 260, height: 360 };
    const right = dockWindowPosition(workArea, panel, "right");
    expect(right.x + panel.width).toBe(workArea.width);
    const left = dockWindowPosition(workArea, panel, "left");
    expect(left.x).toBe(0);
    const top = dockWindowPosition(workArea, { width: 240, height: 24 }, "top");
    expect(top.y).toBe(0);
  });

  it("centers against the work area, not the taskbar", () => {
    const withTopTaskbar = { x: 0, y: 48, width: 2560, height: 1332 };
    const top = dockWindowPosition(withTopTaskbar, { width: 300, height: 30 }, "top");
    expect(top.y).toBe(48);
    const right = dockWindowPosition(withTopTaskbar, rail, "right");
    expect(right.y).toBe(48 + Math.round((withTopTaskbar.height - rail.height) / 2));
  });
});
