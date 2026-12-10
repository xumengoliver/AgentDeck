import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])'
].join(",");

/**
 * App chrome and any other modal surface that leaves the tab order while a
 * modal is open. Dialogs are rendered outside these regions (drawer/palette as
 * children of `.app-shell`, confirms/panels through a body portal), so in the
 * background only the top modal stays reachable — from Tab, from the pointer
 * and from a screen reader. Nested modals therefore inert the surface beneath
 * them without touching their own node.
 */
const BACKGROUND_SELECTOR = [
  ".topbar",
  ".app-body",
  ".drawer-layer",
  ".palette-layer",
  ".dialog-backdrop",
  ".model-config-backdrop"
].join(", ");

/** Open modals, bottom to top: only the top one handles Tab and Escape. */
const traps: Array<{ id: symbol; node: HTMLElement }> = [];

/** Reference counts so nested modals do not clear each other's locks on close. */
const backgroundLocks = new Map<HTMLElement, number>();
const scrollLocks = new Map<HTMLElement, { count: number; overflow: string }>();

function isVisible(node: HTMLElement): boolean {
  return node.getClientRects().length > 0;
}

function focusables(node: HTMLElement): HTMLElement[] {
  return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(isVisible);
}

function focusElement(element: HTMLElement | null): boolean {
  if (!element?.isConnected) return false;
  element.focus();
  return document.activeElement === element;
}

/** Keeps the app chrome out of the tab order for as long as the modal is open. */
function lockBackground(modal: HTMLElement): () => void {
  const locked: HTMLElement[] = [];
  document.querySelectorAll<HTMLElement>(BACKGROUND_SELECTOR).forEach((element) => {
    // A dialog mounted inside the region would become inert itself: never lock
    // an ancestor of the modal.
    if (element.contains(modal)) return;
    const count = backgroundLocks.get(element) ?? 0;
    if (count === 0) element.setAttribute("inert", "");
    backgroundLocks.set(element, count + 1);
    locked.push(element);
  });
  return () => {
    for (const element of locked) {
      const count = backgroundLocks.get(element) ?? 0;
      if (count <= 1) {
        backgroundLocks.delete(element);
        element.removeAttribute("inert");
      } else {
        backgroundLocks.set(element, count - 1);
      }
    }
  };
}

/** Wheel scrolling must not move the page behind a drawer or panel. */
function lockScroll(): () => void {
  const targets = new Set<HTMLElement>();
  if (document.body) targets.add(document.body);
  document.querySelectorAll<HTMLElement>(".main-scroll").forEach((element) => targets.add(element));
  const locked: HTMLElement[] = [];
  for (const element of targets) {
    const entry = scrollLocks.get(element);
    if (entry) entry.count += 1;
    else scrollLocks.set(element, { count: 1, overflow: element.style.overflow });
    element.style.overflow = "hidden";
    locked.push(element);
  }
  return () => {
    for (const element of locked) {
      const entry = scrollLocks.get(element);
      if (!entry) continue;
      if (entry.count <= 1) {
        scrollLocks.delete(element);
        element.style.overflow = entry.overflow;
      } else {
        entry.count -= 1;
      }
    }
  };
}

/**
 * Closing must never strand focus on `<body>`: when the opener unmounted (a row
 * was deleted, a list re-rendered) fall back to the modal underneath, then to
 * the page heading, which screen readers announce as the current page.
 */
function restoreFocus(opener: HTMLElement | null) {
  if (focusElement(opener)) return;
  const below = traps[traps.length - 1];
  if (below && focusElement(below.node)) return;
  const heading =
    document.querySelector<HTMLElement>("main h1, .main-scroll h1") ??
    document.querySelector<HTMLElement>("h1");
  if (!heading) return;
  if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
  heading.focus();
}

/**
 * Focus management for a modal surface: focuses it when it opens, keeps Tab
 * inside, closes on Escape, locks the background and returns focus to the
 * element that opened it. `open` matters for surfaces that stay mounted while
 * closed (command palette).
 *
 * Nested modals are supported: each open surface joins a stack, only the
 * top-most one answers Tab/Escape, and the inert/scroll locks are reference
 * counted so closing the palette does not unlock the drawer beneath it.
 */
export function useDialogFocus<T extends HTMLElement>(
  onClose: () => void,
  {
    initialFocus,
    focusContainer = false,
    open = true
  }: {
    initialFocus?: RefObject<HTMLElement | null>;
    /** Focus the surface itself (it needs tabIndex=-1) instead of its first control. */
    focusContainer?: boolean;
    open?: boolean;
  } = {}
) {
  const ref = useRef<T>(null);
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const node = ref.current;
    if (!node || !open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const id = Symbol("dialog");
    traps.push({ id, node });
    const releaseBackground = lockBackground(node);
    const releaseScroll = lockScroll();

    (initialFocus?.current ?? (focusContainer ? node : null) ?? focusables(node)[0] ?? node).focus();

    const onKey = (event: KeyboardEvent) => {
      // Only the modal on top owns the keyboard; the ones below keep their
      // content reachable through the top modal's own trap.
      if (traps[traps.length - 1]?.id !== id) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables(node);
      if (items.length === 0) {
        event.preventDefault();
        node.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!active || active === node || !node.contains(active)) {
        // Focus is on the container itself (focusContainer) or escaped the
        // modal: wrap to the matching end instead of leaving it.
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    // Listen on the document, not the surface: focus that already escaped to
    // the scrim or the background must be pulled back in on the next Tab.
    document.addEventListener("keydown", onKey, true);

    return () => {
      document.removeEventListener("keydown", onKey, true);
      const index = traps.findIndex((entry) => entry.id === id);
      if (index >= 0) traps.splice(index, 1);
      releaseBackground();
      releaseScroll();
      restoreFocus(opener);
    };
  }, [initialFocus, focusContainer, open]);

  return ref;
}
