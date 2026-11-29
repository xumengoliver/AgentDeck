import { describe, expect, it } from "vitest";
import { dockSideForBounds } from "./dock";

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
