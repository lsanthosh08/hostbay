import { useCallback, useEffect, useRef, useState } from "react";
import { Window as WailsWindow } from "@wailsio/runtime";

type WailsGlobal = { _wails?: { invoke?: unknown } };

/** True when running inside the Wails desktop shell rather than a browser. */
function isWailsRuntime(): boolean {
  return typeof window !== "undefined" && typeof (window as WailsGlobal)._wails?.invoke === "function";
}

/**
 * Manages fullscreen for remote desktop sessions (RDP, VNC, SPICE).
 *
 * WKWebView inside Wails v3 on macOS does not reliably honor DOM
 * `requestFullscreen()`. Instead we combine:
 * 1. An in-app fullscreen flag so the session fills the viewport (`fixed inset-0 z-50`),
 *    immediately hiding the rail, sidebar, tab strip, toolbar, and status bar.
 * 2. Native Wails `Window.Fullscreen()` / `Window.UnFullscreen()` when running
 *    in the desktop app (falling back to the DOM Fullscreen API in browsers).
 *
 * Note: Plain Escape is intentionally NOT captured so remote desktop apps
 * keep receiving Escape. Callers bind a safe chord (e.g. Ctrl+Alt+Shift+F or
 * Cmd+Ctrl+F) and render a visible Exit Fullscreen control.
 */
export function useFullscreen(targetRef: React.RefObject<HTMLElement | null>) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const enteredNativeRef = useRef(false);
  const activeRef = useRef(false);
  activeRef.current = isFullscreen;
  const enteredAtRef = useRef(0);

  const exit = useCallback(async () => {
    setIsFullscreen(false);
    if (isWailsRuntime()) {
      if (enteredNativeRef.current) {
        enteredNativeRef.current = false;
        try {
          await WailsWindow.UnFullscreen();
        } catch (err) {
          console.warn("Wails UnFullscreen failed:", err);
        }
      }
      return;
    }
    if (typeof document !== "undefined" && document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch (err) {
        console.warn("document.exitFullscreen failed:", err);
      }
    }
  }, []);

  const enter = useCallback(async () => {
    setIsFullscreen(true);
    enteredAtRef.current = Date.now();
    if (isWailsRuntime()) {
      try {
        const already = await WailsWindow.IsFullscreen().catch(() => false);
        if (!already) {
          await WailsWindow.Fullscreen();
          enteredNativeRef.current = true;
        }
      } catch (err) {
        // In-app fullscreen stays active even if the OS declines native fullscreen.
        console.warn("Wails Fullscreen failed (using window-fill fallback):", err);
      }
      return;
    }
    const el = targetRef.current ?? document.documentElement;
    if (el?.requestFullscreen) {
      try {
        await el.requestFullscreen();
      } catch (err) {
        console.warn("requestFullscreen failed (using window-fill fallback):", err);
      }
    }
  }, [targetRef]);

  const toggle = useCallback(() => {
    if (activeRef.current) void exit();
    else void enter();
  }, [enter, exit]);

  // Keep state in sync if the user leaves fullscreen via OS chrome (e.g. macOS
  // green button / Mission Control) or the browser Escape handler.
  useEffect(() => {
    if (!isFullscreen) return;
    if (!isWailsRuntime()) {
      const onChange = () => {
        if (!document.fullscreenElement) setIsFullscreen(false);
      };
      document.addEventListener("fullscreenchange", onChange);
      return () => document.removeEventListener("fullscreenchange", onChange);
    }
    if (!enteredNativeRef.current) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      // macOS Space transition animates resize while entering fullscreen; wait
      // briefly before polling native state so we don't snap right back out.
      if (Date.now() - enteredAtRef.current < 800) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        WailsWindow.IsFullscreen()
          .then((fs) => {
            if (!fs && enteredNativeRef.current) {
              enteredNativeRef.current = false;
              setIsFullscreen(false);
            }
          })
          .catch(() => {});
      }, 250);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (timer) clearTimeout(timer);
    };
  }, [isFullscreen]);

  // Unmounting while fullscreen should always restore the native window.
  useEffect(() => {
    return () => {
      if (enteredNativeRef.current && isWailsRuntime()) {
        enteredNativeRef.current = false;
        WailsWindow.UnFullscreen().catch(() => {});
      }
    };
  }, []);

  return { isFullscreen, enter, exit, toggle };
}

/** True for Ctrl+Alt+Shift+F (all OSes) or Cmd+Ctrl+F (macOS native chord). */
export function isFullscreenShortcut(e: KeyboardEvent | React.KeyboardEvent): boolean {
  const k = e.code === "KeyF" || e.key.toLowerCase() === "f";
  if (!k) return false;
  if (e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey) return true;
  if (e.metaKey && e.ctrlKey && !e.altKey && !e.shiftKey) return true;
  return false;
}
