import { useEffect, useRef, useState } from "react";
import * as api from "../api";
import type { Host } from "../api";
import { useConnect } from "../connect/useConnect";
import { t } from "../i18n";
import { useToolbarSlot } from "../shell/toolbarSlot";
import { rdpAddress, useSessions } from "../state/sessions";
import { Button } from "../ui/Button";
import {
  KeyboardIcon,
  MaximizeIcon,
  RestoreSizeIcon,
  ScaleIcon,
  ViewOnlyIcon,
} from "../ui/icons";
import { Spinner } from "../ui/kit";
import { Select } from "../ui/Select";
import { useToast } from "../ui/toast";
import { isFullscreenShortcut, useFullscreen } from "../ui/useFullscreen";
import { RemoteFullscreenBar } from "./RemoteFullscreenBar";

// Map a browser KeyboardEvent.code to a PC set-1 scancode. Covers the common
// keys; extend as needed. ponytail: partial table — add rows when a key is
// missing rather than pulling a full keymap dependency.
const SCAN: Record<string, number> = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05,
  Digit5: 0x06, Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a,
  Digit0: 0x0b, Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
  KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15,
  KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1a,
  BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d, KeyA: 0x1e, KeyS: 0x1f,
  KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25,
  KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2a,
  Backslash: 0x2b, KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30,
  KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35,
  ShiftRight: 0x36, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a,
  F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41,
  F8: 0x42, F9: 0x43, F10: 0x44, F11: 0x57, F12: 0x58,
  // Extended keys: IronRDP's Scancode::from_u16 treats a scancode as extended
  // only when (code & 0xE000) == 0xE000, so these MUST carry the 0xE000 prefix
  // — not 0x100. With 0x1xx the high bits were dropped and e.g. ArrowRight
  // (0x14d -> 0x4d) landed as numpad-6, inserting "6".
  ArrowUp: 0xe048, ArrowLeft: 0xe04b, ArrowRight: 0xe04d, ArrowDown: 0xe050,
  Delete: 0xe053, Home: 0xe047, End: 0xe04f, PageUp: 0xe049, PageDown: 0xe051,
  Insert: 0xe052,
  // Extended control/nav keys.
  ControlRight: 0xe01d, AltRight: 0xe038,
  MetaLeft: 0xe05b, MetaRight: 0xe05c,
  NumpadEnter: 0xe01c, NumpadDivide: 0xe035,
  // Numpad, lock, system, and international keys.
  NumLock: 0x45, ScrollLock: 0x46,
  Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a,
  Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e,
  Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad0: 0x52,
  NumpadDecimal: 0x53, NumpadMultiply: 0x37,
  IntlBackslash: 0x56, ContextMenu: 0xe05d, PrintScreen: 0xe037,
};

export function RdpTab({
  host,
  sessionId,
  visible = true,
  onStatus,
}: {
  host: Host;
  sessionId?: string;
  visible?: boolean;
  onStatus?: (s: "connecting" | "live" | "error") => void;
}) {
  const { push } = useToast();
  const { disconnect: closeSession } = useSessions();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // idle = show the pre-connect screen; user picks resolution + clicks Connect.
  const [status, setStatus] = useState<"idle" | "connecting" | "live" | "closed" | "error">("idle");
  const [errMsg, setErrMsg] = useState("");
  const [viewOnly, setViewOnly] = useState(false);
  const [scaleFit, setScaleFit] = useState(true);
  const [remoteSize, setRemoteSize] = useState({ w: 1280, h: 1024 });
  const size = useRef({ w: 1280, h: 1024 });
  const pressedKeysRef = useRef<Set<number>>(new Set());
  // The server opened this session without NLA: it did not check the
  // account first. Shown as a warning pill for as long as it lasts.
  const [noNla, setNoNla] = useState(false);
  const unlistenersRef = useRef<(() => void)[]>([]);
  // Backend-made id of the live session; every RDP call and event uses it.
  const rdpIdRef = useRef<string | null>(null);
  // False once the tab unmounts, so a connect still in flight closes its own session.
  const mountedRef = useRef(true);
  // Resolution: common sizes + aspect ratios. "auto" = fit the window box.
  const [resolution, setResolution] = useState<string>("auto");
  // A certificate or jump-host key the user must accept before connecting
  // shows as a dialog; trusting it runs connect again.
  const { fail, dialog } = useConnect();
  const { isFullscreen, exit: exitFullscreen, toggle: toggleFullscreen } = useFullscreen(rootRef);
  const live = status === "live";
  const { docked, renderInToolbar } = useToolbarSlot(visible && live && !isFullscreen ? sessionId : undefined);

  const RES: { label: string; value: string }[] = [
    { label: t("rdp.fitWindow"), value: "auto" },
    { label: "1280 × 720  (16:9)", value: "1280x720" },
    { label: "1366 × 768  (16:9)", value: "1366x768" },
    { label: "1600 × 900  (16:9)", value: "1600x900" },
    { label: "1920 × 1080 (16:9)", value: "1920x1080" },
    { label: "2560 × 1440 (16:9)", value: "2560x1440" },
    { label: "1280 × 800  (16:10)", value: "1280x800" },
    { label: "1440 × 900  (16:10)", value: "1440x900" },
    { label: "1280 × 1024 (5:4)", value: "1280x1024" },
    { label: "1024 × 768  (4:3)", value: "1024x768" },
  ];

  const cleanup = () => {
    unlistenersRef.current.forEach((u) => u());
    unlistenersRef.current = [];
    pressedKeysRef.current.clear();
    if (rdpIdRef.current) api.rdpClose(rdpIdRef.current).catch(() => {});
    rdpIdRef.current = null;
  };

  const input = (
    kind: Parameters<typeof api.rdpInput>[1],
    opts: Parameters<typeof api.rdpInput>[2]
  ) => {
    // Go refuses input once the session has ended, before onClosed arrives.
    if (rdpIdRef.current) api.rdpInput(rdpIdRef.current, kind, opts).catch(() => {});
  };

  const releaseAllKeys = () => {
    if (!rdpIdRef.current || pressedKeysRef.current.size === 0) return;
    for (const scancode of pressedKeysRef.current) {
      input("key", { scancode, down: false });
    }
    pressedKeysRef.current.clear();
  };

  const connect = async () => {
    // A session that closed on its own left its view and clipboard listeners.
    cleanup();
    setStatus("connecting");
    onStatus?.("connecting");
    setErrMsg("");
    setNoNla(false);
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;

    // Resolution: fixed choice, or "auto" = the window box in logical px.
    // Round down to even dimensions for maximum compatibility with RDP encoders.
    let w: number, h: number;
    const fixed = resolution.match(/^(\d+)x(\d+)$/);
    if (fixed) {
      w = Number(fixed[1]);
      h = Number(fixed[2]);
    } else {
      const rect = (canvas.parentElement ?? canvas).getBoundingClientRect();
      w = Math.max(800, Math.min(2560, Math.round(rect.width) || 1280)) & ~1;
      h = Math.max(600, Math.min(1600, Math.round(rect.height) || 800)) & ~1;
    }
    size.current = { w, h };
    setRemoteSize({ w, h });

    try {
      const id = await api.rdpConnect(host.id, w, h);
      if (!mountedRef.current) {
        api.rdpClose(id).catch(() => {});
        return;
      }
      rdpIdRef.current = id;
      canvas.width = w;
      canvas.height = h;
      // Frames sent since connect were held for us; they arrive in order.
      unlistenersRef.current.push(
        api.rdpView(id, {
          onSize: ({ width, height, noNla }) => {
            size.current = { w: width, h: height };
            setRemoteSize({ w: width, h: height });
            setNoNla(noNla);
            canvas.width = width;
            canvas.height = height;
          },
          onFrame: (f) => ctx.putImageData(new ImageData(f.rgba, f.width, f.height), f.x, f.y),
          // The helper exited: the user closed it (empty reason), the server
          // ended it, or the helper crashed. SSH tabs are unaffected.
          onClosed: (reason) => {
            // The stream can drop while the helper lives on; closing an ended session is a no-op.
            api.rdpClose(id).catch(() => {});
            rdpIdRef.current = null;
            pressedKeysRef.current.clear();
            void exitFullscreen();
            setStatus("closed");
            setErrMsg(reason);
            onStatus?.("error");
            if (reason) push("error", `RDP: ${reason}`);
          },
        })
      );

      // Clipboard text/files are synced natively by the RDP helper (and by
      // the backend on Linux). We only listen for remote-copied files to
      // tell the user where they went.
      const unClip = await api.onRdpClipFiles(id, (paths) => {
        const n = paths.length;
        push("success", `${n} item${n === 1 ? "" : "s"} copied from remote — paste in your file manager`);
      });
      // Unmounted, disconnected or closed while we waited: drop the listener
      // and keep the status cleanup or onClosed already set.
      if (rdpIdRef.current !== id) {
        unClip();
        return;
      }
      unlistenersRef.current.push(unClip);
      setStatus("live");
      onStatus?.("live");
      requestAnimationFrame(() => canvasRef.current?.focus());
    } catch (e) {
      cleanup();
      setStatus("idle");
      fail(e, connect, {
        host,
        onStep: (step) => {
          setStatus("error");
          onStatus?.("error");
          setErrMsg(step.message);
          push("error", `RDP: ${step.message}`);
        },
      });
    }
  };

  // Close the session if the tab unmounts.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanup();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Release held keys when the window loses focus so Alt/Ctrl/Meta never stick.
  useEffect(() => {
    const onBlur = () => releaseAllKeys();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Toggle fullscreen via Ctrl+Alt+Shift+F or Cmd+Ctrl+F without stealing Escape.
  useEffect(() => {
    if (!visible || !live) return;
    const onKey = (e: KeyboardEvent) => {
      if (isFullscreenShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, live, toggleFullscreen]);

  // Coalesce pointer moves to one send per animation frame — a raw mousemove
  // stream fires dozens of events/sec, and one IPC each makes the session feel
  // laggy. We keep only the latest position.
  const pendingMove = useRef<{ x: number; y: number } | null>(null);
  const moveRaf = useRef<number | null>(null);
  const sendMove = (x: number, y: number) => {
    pendingMove.current = { x, y };
    if (moveRaf.current != null) return;
    moveRaf.current = requestAnimationFrame(() => {
      moveRaf.current = null;
      const p = pendingMove.current;
      if (p) input("move", p);
    });
  };

  // Map a pointer event to remote coordinates. When scaling to fit, the canvas
  // uses object-contain so the painted image may be letterboxed; map against
  // the inner painted image rect so the cursor never drifts.
  const toRemote = (e: React.PointerEvent | React.MouseEvent | React.WheelEvent) => {
    const c = canvasRef.current!;
    const r = c.getBoundingClientRect();
    const rw = size.current.w;
    const rh = size.current.h;
    if (!scaleFit) {
      const x = Math.round(((e.clientX - r.left) / (r.width || 1)) * rw);
      const y = Math.round(((e.clientY - r.top) / (r.height || 1)) * rh);
      return {
        x: Math.max(0, Math.min(rw - 1, x)),
        y: Math.max(0, Math.min(rh - 1, y)),
      };
    }
    const scale = Math.min(r.width / rw, r.height / rh);
    const dispW = rw * scale;
    const dispH = rh * scale;
    const offX = (r.width - dispW) / 2;
    const offY = (r.height - dispH) / 2;
    const x = Math.round(((e.clientX - r.left - offX) / dispW) * rw);
    const y = Math.round(((e.clientY - r.top - offY) / dispH) * rh);
    return {
      x: Math.max(0, Math.min(rw - 1, x)),
      y: Math.max(0, Math.min(rh - 1, y)),
    };
  };

  const sendCtrlAltDel = () => {
    if (!live || viewOnly) return;
    const codes = [SCAN.ControlLeft, SCAN.AltLeft, SCAN.Delete];
    codes.forEach((scancode) => input("key", { scancode, down: true }));
    [...codes].reverse().forEach((scancode) => input("key", { scancode, down: false }));
    canvasRef.current?.focus();
  };

  const resBadge = (
    <span
      className="hidden @min-[48rem]:inline-flex items-center px-1.5 py-0.5 rounded-control bg-raised border border-line font-mono text-[11px] text-muted tabular-nums whitespace-nowrap"
      title={`${remoteSize.w}×${remoteSize.h}`}
    >
      {remoteSize.w}×{remoteSize.h}
    </span>
  );

  const noNlaBadge = noNla ? (
    <span
      className="inline-flex items-center px-1.5 py-0.5 rounded-control bg-warning-soft text-warning border border-warning/30 text-[11px] font-medium whitespace-nowrap"
      title={t("rdp.noNlaHint")}
    >
      {t("rdp.noNlaBadge")}
    </span>
  ) : null;

  const toolButtons = (
    <>
      {noNlaBadge}
      {resBadge}
      <Button
        size="sm"
        variant={scaleFit ? "default" : "ghost"}
        icon={ScaleIcon}
        aria-pressed={scaleFit}
        title={scaleFit ? t("rdp.scaleFit") : t("rdp.actualSize")}
        onClick={() => setScaleFit((s) => !s)}
      >
        <span className="sr-only @min-[68rem]:not-sr-only">{scaleFit ? t("rdp.scaleFit") : "1:1"}</span>
      </Button>
      <Button
        size="sm"
        variant={viewOnly ? "primary" : "ghost"}
        icon={ViewOnlyIcon}
        aria-pressed={viewOnly}
        title={t("rdp.viewOnly")}
        onClick={() => setViewOnly((v) => !v)}
      >
        <span className="sr-only @min-[62rem]:not-sr-only">{t("rdp.viewOnly")}</span>
      </Button>
      <Button
        size="sm"
        variant="ghost"
        icon={KeyboardIcon}
        disabled={viewOnly}
        title={t("rdp.ctrlAltDel")}
        onClick={sendCtrlAltDel}
      >
        <span className="sr-only @min-[62rem]:not-sr-only">{t("rdp.ctrlAltDel")}</span>
      </Button>
    </>
  );

  const fullscreenBtn = (
    <Button
      size="sm"
      variant="ghost"
      icon={isFullscreen ? RestoreSizeIcon : MaximizeIcon}
      aria-pressed={isFullscreen}
      title={t("rdp.fullscreenHint")}
      onClick={toggleFullscreen}
    >
      <span className="sr-only @min-[56rem]:not-sr-only">
        {isFullscreen ? t("rdp.exitFullscreen") : t("rdp.fullscreen")}
      </span>
    </Button>
  );

  const handleFullscreenDisconnect = () => {
    void exitFullscreen();
    if (sessionId) closeSession(sessionId);
    else {
      cleanup();
      setStatus("idle");
      onStatus?.("error");
    }
  };

  return (
    <div
      ref={rootRef}
      className={isFullscreen ? "fixed inset-0 z-50 flex flex-col bg-black" : "h-full flex flex-col bg-black"}
    >
      {dialog}
      {isFullscreen && live && (
        <RemoteFullscreenBar
          label={`${host.alias} · ${remoteSize.w}×${remoteSize.h}`}
          tools={
            <>
              {noNlaBadge}
              <Button
                size="sm"
                variant={scaleFit ? "default" : "ghost"}
                icon={ScaleIcon}
                aria-pressed={scaleFit}
                onClick={() => setScaleFit((s) => !s)}
              >
                {scaleFit ? t("rdp.scaleFit") : "1:1"}
              </Button>
              <Button
                size="sm"
                variant={viewOnly ? "primary" : "ghost"}
                icon={ViewOnlyIcon}
                aria-pressed={viewOnly}
                onClick={() => setViewOnly((v) => !v)}
              >
                {t("rdp.viewOnly")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={KeyboardIcon}
                disabled={viewOnly}
                onClick={sendCtrlAltDel}
              >
                {t("rdp.ctrlAltDel")}
              </Button>
            </>
          }
          onExit={() => void exitFullscreen()}
          onDisconnect={handleFullscreenDisconnect}
        />
      )}
      {!isFullscreen && live && docked &&
        renderInToolbar(
          <>
            {toolButtons}
            {fullscreenBtn}
          </>
        )}
      {!isFullscreen && live && !docked && (
        <div role="toolbar" aria-label={t("vnc.controls")} className="@container px-3 py-1 flex flex-wrap items-center gap-1.5 bg-surface text-fg border-b border-line">
          {toolButtons}
          <div className="ml-auto flex items-center gap-1">{fullscreenBtn}</div>
        </div>
      )}

      <div
        className={`flex-1 min-h-0 flex items-center justify-center relative ${scaleFit ? "overflow-hidden" : "overflow-auto"}`}
      >
        {/* Pre-connect / error / closed screen: resolution picker + Connect. */}
        {status !== "live" && status !== "connecting" && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-ground">
            <div className="panel rounded-card p-6 w-96 max-w-[90%] space-y-4">
              <div>
                <div className="font-semibold mb-1">{t("rdp.title")}</div>
                <div className="text-sm text-muted font-mono truncate allow-select">
                  {rdpAddress(host)}
                </div>
              </div>
              {(status === "error" || status === "closed") && errMsg && (
                <div className="text-xs text-danger bg-danger-soft border border-danger/30 rounded-control px-3 py-2 break-words allow-select">
                  {errMsg}
                </div>
              )}
              <label className="block text-sm">
                <span className="text-muted text-xs">{t("rdp.resolution")}</span>
                <Select value={resolution} onChange={(e) => setResolution(e.target.value)} className="mt-1 w-full">
                  {RES.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </Select>
                <span className="block mt-1 text-[11px] text-muted">
                  {t("rdp.resolutionHint")}
                </span>
              </label>
              <Button variant="primary" className="w-full" onClick={connect}>
                {status === "closed" || status === "error" ? t("rdp.reconnect") : t("rdp.connect")}
              </Button>
            </div>
          </div>
        )}
        {status === "connecting" && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 text-term-fg z-10">
            <Spinner /> {t("rdp.connectingScreen")}
          </div>
        )}
        <canvas
          ref={canvasRef}
          tabIndex={0}
          className={scaleFit ? "w-full h-full object-contain outline-none" : "outline-none shrink-0"}
          style={{
            imageRendering: "auto",
            cursor: "default",
            ...(scaleFit ? undefined : { width: remoteSize.w, height: remoteSize.h }),
          }}
          onPointerMove={(e) => {
            if (!live || viewOnly) return;
            const { x, y } = toRemote(e);
            sendMove(x, y);
          }}
          onPointerDown={(e) => {
            if (!live || viewOnly) return;
            canvasRef.current?.focus();
            const { x, y } = toRemote(e);
            input("button", { x, y, button: e.button, down: true });
          }}
          onPointerUp={(e) => {
            if (!live || viewOnly) return;
            const { x, y } = toRemote(e);
            input("button", { x, y, button: e.button, down: false });
          }}
          onContextMenu={(e) => e.preventDefault()}
          onWheel={(e) => {
            if (!live || viewOnly) return;
            const { x, y } = toRemote(e);
            input("wheel", { x, y, delta: e.deltaY > 0 ? -120 : 120 });
          }}
          onKeyDown={(e) => {
            if (!live || viewOnly) return;
            if (isFullscreenShortcut(e)) return;
            const sc = SCAN[e.code];
            if (sc == null) return;
            e.preventDefault();
            pressedKeysRef.current.add(sc);
            input("key", { scancode: sc, down: true });
          }}
          onKeyUp={(e) => {
            if (!live || viewOnly) return;
            if (isFullscreenShortcut(e)) return;
            const sc = SCAN[e.code];
            if (sc == null) return;
            e.preventDefault();
            pressedKeysRef.current.delete(sc);
            input("key", { scancode: sc, down: false });
          }}
        />
      </div>
    </div>
  );
}
