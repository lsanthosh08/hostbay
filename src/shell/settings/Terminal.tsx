import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { loadSettings, setAppearance, settings } from "../../state/settings";
import { Checkbox } from "../../ui/Checkbox";
import { Input } from "../../ui/Field";
import { Select } from "../../ui/Select";
import { Group } from "./Group";

const SIZES = [11, 12, 13, 14, 15, 16, 18, 20];
const CURSOR_STYLES = ["block", "underline", "bar"] as const;
const SCROLLBACKS = [1000, 5000, 10000, 25000, 50000];
const LINE_HEIGHTS = [1.0, 1.15, 1.25, 1.35, 1.5];

export type TermPrefs = {
  fontFamily: string;
  lineHeight: number;
  cursorStyle: (typeof CURSOR_STYLES)[number];
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
};

const TERM_PREFS_KEY = "hostbay.termPrefs";
const DEFAULT_PREFS: TermPrefs = {
  fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  lineHeight: 1.15,
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 5000,
  copyOnSelect: false,
};

const listeners = new Set<() => void>();
export function onTermPrefsChange(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function termPrefs(): TermPrefs {
  try {
    const raw = localStorage.getItem(TERM_PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<TermPrefs>;
    return {
      fontFamily: typeof parsed.fontFamily === "string" && parsed.fontFamily.trim() ? parsed.fontFamily : DEFAULT_PREFS.fontFamily,
      lineHeight: typeof parsed.lineHeight === "number" && parsed.lineHeight >= 1 && parsed.lineHeight <= 2 ? parsed.lineHeight : DEFAULT_PREFS.lineHeight,
      cursorStyle: CURSOR_STYLES.includes(parsed.cursorStyle as TermPrefs["cursorStyle"]) ? (parsed.cursorStyle as TermPrefs["cursorStyle"]) : DEFAULT_PREFS.cursorStyle,
      cursorBlink: typeof parsed.cursorBlink === "boolean" ? parsed.cursorBlink : DEFAULT_PREFS.cursorBlink,
      scrollback: typeof parsed.scrollback === "number" && parsed.scrollback >= 100 ? parsed.scrollback : DEFAULT_PREFS.scrollback,
      copyOnSelect: typeof parsed.copyOnSelect === "boolean" ? parsed.copyOnSelect : DEFAULT_PREFS.copyOnSelect,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function saveTermPrefs(next: TermPrefs) {
  try {
    localStorage.setItem(TERM_PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  listeners.forEach((fn) => fn());
}

/** The terminal font size, a synced setting; new terminals use it
 *  (src/tabs/TerminalTab.tsx). */
export const termFontSize = () => settings().fontSize || Number(localStorage.getItem("termFontSize")) || 13;

/** Terminal typography, cursor, scrollback, and selection behavior. Colors live under Appearance. */
export function Terminal() {
  const [size, setSize] = useState(termFontSize);
  const [prefs, setPrefs] = useState<TermPrefs>(termPrefs);

  useEffect(() => {
    loadSettings().then(() => setSize(termFontSize()), () => {});
  }, []);

  const update = <K extends keyof TermPrefs>(key: K, value: TermPrefs[K]) => {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    saveTermPrefs(next);
  };

  return (
    <div className="space-y-5">
      <Group title={t("settings.termFont")} description={t("settings.termFontHint")}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="flex flex-col gap-1.5 text-xs text-muted">
            Font size
            <Select
              className="w-36"
              aria-label={t("settings.termFont")}
              value={size}
              onChange={(e) => {
                const n = Number(e.target.value);
                setSize(n);
                setAppearance({ fontSize: n }).catch(() => {});
              }}
            >
              {SIZES.map((n) => (
                <option key={n} value={n}>
                  {n} px
                </option>
              ))}
            </Select>
          </label>
          <label className="flex flex-col gap-1.5 text-xs text-muted">
            Line height
            <Select
              className="w-36"
              aria-label="Line height"
              value={prefs.lineHeight}
              onChange={(e) => update("lineHeight", Number(e.target.value))}
            >
              {LINE_HEIGHTS.map((n) => (
                <option key={n} value={n}>
                  {n.toFixed(2)}×
                </option>
              ))}
            </Select>
          </label>
          <label className="flex flex-col gap-1.5 text-xs text-muted sm:col-span-2">
            Font family
            <Input
              aria-label="Font family"
              value={prefs.fontFamily}
              onChange={(e) => update("fontFamily", e.target.value)}
              placeholder={DEFAULT_PREFS.fontFamily}
              className="font-mono text-xs"
            />
          </label>
        </div>
      </Group>

      <Group title="Cursor &amp; Buffer" description="Applies live to open terminals (scrollback applies to new sessions).">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="flex flex-col gap-1.5 text-xs text-muted">
            Cursor style
            <Select
              className="w-36"
              aria-label="Cursor style"
              value={prefs.cursorStyle}
              onChange={(e) => update("cursorStyle", e.target.value as TermPrefs["cursorStyle"])}
            >
              {CURSOR_STYLES.map((st) => (
                <option key={st} value={st}>
                  {st[0].toUpperCase() + st.slice(1)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex flex-col gap-1.5 text-xs text-muted">
            Scrollback lines
            <Select
              className="w-36"
              aria-label="Scrollback lines"
              value={prefs.scrollback}
              onChange={(e) => update("scrollback", Number(e.target.value))}
            >
              {SCROLLBACKS.map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <Checkbox checked={prefs.cursorBlink} onChange={(e) => update("cursorBlink", e.target.checked)} />
            Blink cursor
          </label>
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <Checkbox checked={prefs.copyOnSelect} onChange={(e) => update("copyOnSelect", e.target.checked)} />
            Copy text on selection
          </label>
        </div>
      </Group>
    </div>
  );
}
