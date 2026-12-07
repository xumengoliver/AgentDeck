export type DockSide = "left" | "right" | "top";

export interface DockBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Decide which edge a dragged floating widget should dock to. */
export function dockSideForBounds(
  monitor: DockBounds,
  position: { x: number; y: number },
  size: { width: number; height: number }
): DockSide {
  const centerX = position.x + size.width / 2;
  // Use the window's top edge: a 430px-tall popup dragged to the menu bar can
  // have a center far below the edge and would otherwise never dock on top.
  if (position.y < monitor.y + monitor.height * 0.16) return "top";
  return centerX < monitor.x + monitor.width / 2 ? "left" : "right";
}

/**
 * Position a docked widget inside a monitor's work area (physical pixels).
 * A collapsed rail sits flush on the edge; `inset` leaves room for the
 * expanded panel's rounded corners.
 */
export function dockWindowPosition(
  area: DockBounds,
  size: { width: number; height: number },
  side: DockSide,
  inset = 0
): { x: number; y: number } {
  const centeredY = area.y + Math.round((area.height - size.height) / 2);
  if (side === "left") {
    return { x: area.x + inset, y: centeredY };
  }
  if (side === "top") {
    return { x: area.x + Math.round((area.width - size.width) / 2), y: area.y + inset };
  }
  return { x: area.x + area.width - size.width - inset, y: centeredY };
}
