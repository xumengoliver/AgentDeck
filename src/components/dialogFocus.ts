import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])'
].join(",");

function focusables(node: HTMLElement): HTMLElement[] {
  return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (item) => item.getClientRects().length > 0
  );
}

/**
 * Focus management for a modal surface: focuses it when it opens, keeps Tab
 * inside, closes on Escape and returns focus to the element that opened it.
 * `open` matters for surfaces that stay mounted while closed (command palette).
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
    (initialFocus?.current ?? (focusContainer ? node : null) ?? focusables(node)[0] ?? node).focus();

    const onKey = (event: KeyboardEvent) => {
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
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !node.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !node.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    node.addEventListener("keydown", onKey);
    return () => {
      node.removeEventListener("keydown", onKey);
      if (opener?.isConnected) opener.focus();
    };
  }, [initialFocus, focusContainer, open]);

  return ref;
}
