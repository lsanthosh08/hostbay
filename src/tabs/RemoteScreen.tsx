import { useEffect, useRef, type ReactNode, type Ref } from "react";
import { t } from "../i18n";
import { useToolbarSlot } from "../shell/toolbarSlot";
import { useSessions } from "../state/sessions";
import { Button } from "../ui/Button";
import { MaximizeIcon, RefreshIcon, RestoreSizeIcon } from "../ui/icons";
import { Spinner } from "../ui/kit";
import { StatusDot } from "../ui/StatusDot";
import { isFullscreenShortcut, useFullscreen } from "../ui/useFullscreen";
import { RemoteFullscreenBar } from "./RemoteFullscreenBar";

export type ScreenPhase = "opening" | "live" | "closed";

/** The frame VncTab and SpiceTab share: toolbar controls docked into the
 *  single SessionToolbar (with inline fallback for unfocused split panes),
 *  working cross-platform fullscreen, the screen area, and opening/closed
 *  overlays. Each tab wires its own protocol to the screen. */
export function RemoteScreen({
  sessionId,
  visible = true,
  label,
  phase,
  problem,
  onReconnect,
  tools,
  showKeys,
  focused,
  screen,
  areaRef,
  areaClassName = "flex-1 min-h-0 relative bg-ground",
  children,
}: {
  sessionId?: string;
  visible?: boolean;
  label?: string;
  phase: ScreenPhase;
  problem: string;
  onReconnect: () => void;
  tools: ReactNode;
  showKeys: boolean;
  focused: boolean;
  screen: ReactNode;
  areaRef?: Ref<HTMLDivElement>;
  areaClassName?: string;
  children?: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { disconnect } = useSessions();
  const { isFullscreen, exit, toggle } = useFullscreen(rootRef);
  const { docked, renderInToolbar } = useToolbarSlot(visible && !isFullscreen ? sessionId : undefined);

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (isFullscreenShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, toggle]);

  const fullscreenBtn = (
    <Button
      size="sm"
      variant="ghost"
      icon={isFullscreen ? RestoreSizeIcon : MaximizeIcon}
      aria-pressed={isFullscreen}
      title={t("rdp.fullscreenHint")}
      onClick={toggle}
    >
      <span className="sr-only @min-[64rem]:not-sr-only">{isFullscreen ? t("vnc.exitFullscreen") : t("vnc.fullscreen")}</span>
    </Button>
  );

  const controls = (
    <>
      {tools}
      {phase === "live" && fullscreenBtn}
      {showKeys && (
        <span
          aria-live="polite"
          className="hidden @min-[76rem]:inline text-xs text-muted px-1 whitespace-nowrap"
          title={focused ? t("vnc.keyboardOn") : t("vnc.keyboardOff")}
        >
          {focused ? t("vnc.keyboardOn") : t("vnc.keyboardOff")}
        </span>
      )}
    </>
  );

  return (
    <div
      ref={rootRef}
      className={isFullscreen ? "fixed inset-0 z-50 flex flex-col bg-black" : "flex-1 min-h-0 flex flex-col"}
    >
      {isFullscreen && (
        <RemoteFullscreenBar
          label={label || t("vnc.controls")}
          tools={tools}
          onExit={() => void exit()}
          onDisconnect={
            sessionId
              ? () => {
                  void exit();
                  disconnect(sessionId);
                }
              : undefined
          }
        />
      )}
      {!isFullscreen && docked && renderInToolbar(controls)}
      {!isFullscreen && !docked && phase === "live" && (
        <div role="toolbar" aria-label={t("vnc.controls")} className="@container px-3 py-1 flex flex-wrap items-center gap-1.5 bg-surface border-b border-line">
          {controls}
        </div>
      )}

      <div ref={areaRef} className={areaClassName}>
        {screen}
        {phase === "opening" && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm">
            <Spinner /> {t("vnc.opening")}
          </div>
        )}
        {phase === "closed" && (
          <div className="absolute inset-0 flex items-center justify-center p-6 bg-ground">
            <section aria-live="polite" aria-label={t("vnc.closed")} className="w-full max-w-lg flex flex-col gap-4">
              <div className="flex items-center gap-2.5">
                <StatusDot status="error" />
                <h2 className="text-base font-semibold">{t("vnc.closed")}</h2>
              </div>
              {problem && <p className="text-sm allow-select break-words">{problem}</p>}
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" icon={RefreshIcon} onClick={onReconnect}>
                  {t("vnc.reconnect")}
                </Button>
              </div>
            </section>
          </div>
        )}
      </div>

      {children}
    </div>
  );
}
