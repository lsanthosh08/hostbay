import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

type ToolbarSlotValue = {
  /** Portal container inside SessionToolbar for the active session's controls. */
  slotEl: HTMLDivElement | null;
  /** The session currently owning SessionToolbar (active non-split tab, or active split pane). */
  activeSessionId: string | null;
};

const ToolbarSlotContext = createContext<ToolbarSlotValue>({ slotEl: null, activeSessionId: null });

export function ToolbarSlotProvider({ value, children }: { value: ToolbarSlotValue; children: ReactNode }) {
  return <ToolbarSlotContext.Provider value={value}>{children}</ToolbarSlotContext.Provider>;
}

/**
 * Renders a session's protocol controls directly inside the single SessionToolbar
 * when that session is the active one, eliminating stacked double toolbars.
 * Falls back to `fallback` (e.g. a slim inline bar in an unfocused split pane,
 * or null when not needed) so split layouts remain usable.
 */
export function useToolbarSlot(sessionId: string | undefined) {
  const { slotEl, activeSessionId } = useContext(ToolbarSlotContext);
  const docked = !!slotEl && !!sessionId && activeSessionId === sessionId;
  const renderInToolbar = (node: ReactNode) => (docked && slotEl ? createPortal(node, slotEl) : null);
  return { docked, renderInToolbar };
}
