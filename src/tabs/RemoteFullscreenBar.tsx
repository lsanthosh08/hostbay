import { useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../i18n";
import { Button } from "../ui/Button";
import { ExpandedIcon, RestoreSizeIcon, UnplugIcon } from "../ui/icons";
import { StatusDot } from "../ui/StatusDot";

/**
 * Floating auto-hiding control strip for fullscreen remote desktop sessions
 * (RDP, VNC, SPICE). Appears briefly on entering fullscreen, collapses to a
 * minimal top-center handle so nearly 100% of the remote desktop stays clear,
 * and re-opens when hovering near the top edge or clicking the handle.
 */
export function RemoteFullscreenBar({
  label,
  tools,
  onExit,
  onDisconnect,
}: {
  label: string;
  tools: ReactNode;
  onExit: () => void;
  onDisconnect?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverRef = useRef(false);

  const scheduleHide = (ms = 2600) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      if (!hoverRef.current) setOpen(false);
    }, ms);
  };

  useEffect(() => {
    scheduleHide(2800);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div
      className="fixed top-0 inset-x-0 z-[60] flex flex-col items-center pointer-events-none"
      onPointerEnter={() => {
        hoverRef.current = true;
        if (timerRef.current) clearTimeout(timerRef.current);
        setOpen(true);
      }}
      onPointerLeave={() => {
        hoverRef.current = false;
        scheduleHide(900);
      }}
    >
      {/* Invisible edge trigger strip so moving to the top edge always reveals the bar. */}
      <div className="w-full h-2 pointer-events-auto" aria-hidden />
      {open ? (
        <div
          role="toolbar"
          aria-label={t("vnc.controls")}
          className="pointer-events-auto -mt-1 flex flex-wrap items-center gap-1.5 px-3 py-1.5 rounded-b-card bg-surface/92 backdrop-blur border border-t-0 border-line shadow-lg text-fg text-xs"
        >
          <span className="flex items-center gap-1.5 pr-1.5 mr-0.5 border-r border-line font-medium max-w-52">
            <StatusDot status="live" />
            <span className="truncate">{label}</span>
          </span>
          {tools}
          <Button size="sm" variant="primary" icon={RestoreSizeIcon} onClick={onExit} title={t("rdp.fullscreenHint")}>
            {t("rdp.exitFullscreen")}
          </Button>
          {onDisconnect && (
            <Button size="sm" variant="ghost" icon={UnplugIcon} onClick={onDisconnect} title={t("action.disconnect")}>
              {t("action.disconnect")}
            </Button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={t("rdp.exitFullscreen")}
          title={`${label} — ${t("rdp.fullscreenHint")}`}
          className="pointer-events-auto -mt-1.5 inline-flex items-center gap-1 px-2.5 h-4 rounded-b-full bg-surface/75 backdrop-blur border border-t-0 border-line/80 text-muted hover:text-fg hover:bg-surface transition-opacity opacity-70 hover:opacity-100"
        >
          <ExpandedIcon className="size-3" aria-hidden />
        </button>
      )}
    </div>
  );
}
