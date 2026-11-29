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
