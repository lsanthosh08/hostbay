import { useEffect, useMemo, useRef, useState } from "react";
import * as api from "../../api";
import type { UnlistenFn } from "../../api";
import { t } from "../../i18n";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Input } from "../../ui/Field";
import { SearchIcon } from "../../ui/icons";
import { useToast } from "../../ui/toast";

// The view keeps the last lines only, so a chatty pod cannot grow it forever.
export const MAX_LINES = 5000;

/** Adds a chunk of log text to lines and the unfinished last line,
 *  keeping at most MAX_LINES. */
export function addLog(lines: string[], partial: string, chunk: string): { lines: string[]; partial: string } {
  const parts = (partial + chunk).split("\n");
  const rest = parts.pop()!;
  if (!parts.length) return { lines, partial: rest };
  const next = lines.concat(parts);
  return { lines: next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next, partial: rest };
}

/**
 * A pod container's followed log, as text (R57). Go streams it through the
 * terminal registry's emit loop (KTD9); closing the view ends the stream.
 */
export function LogView({
  clusterId,
  namespace,
  pod,
  container,
  onClose,
}: {
  clusterId: string;
  namespace: string;
  pod: string;
  container: string;
  onClose: () => void;
}) {
  const { push } = useToast();
  const [log, setLog] = useState<{ lines: string[]; partial: string }>({ lines: [], partial: "" });
  const [filter, setFilter] = useState("");
  const [paused, setPaused] = useState(false);
  const [ended, setEnded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pre = useRef<HTMLPreElement>(null);

  useEffect(() => {
    let disposed = false;
    let ptyId: string | null = null;
    const offs: UnlistenFn[] = [];
    (async () => {
      try {
        const id = await api.kubernetesLogs(clusterId, namespace, pod, container);
        if (disposed) return void api.ptyClose(id).catch(() => {});
        ptyId = id;
        // A listener that arrives after the view closed is removed at once:
        // the cleanup that removes the others has already run.
        const keep = (off: UnlistenFn) => (disposed ? off() : offs.push(off));
        keep(await api.onPtyData(id, (d) => setLog((l) => addLog(l.lines, l.partial, d))));
        keep(await api.onPtyClosed(id, (reason) => setEnded(reason)));
        if (disposed) return;
        await api.ptyAttach(id);
      } catch (e) {
        if (!disposed) setError(api.errorInfo(e).message);
      }
    })();
    return () => {
      disposed = true;
      offs.forEach((off) => off());
      if (ptyId) api.ptyClose(ptyId).catch(() => {});
    };
  }, [clusterId, namespace, pod, container]);

  const allLines = useMemo(
    () => (log.partial ? [...log.lines, log.partial] : log.lines),
    [log.lines, log.partial]
  );
  const q = filter.trim().toLowerCase();
  const visible = useMemo(
    () => (q ? allLines.filter((line) => line.toLowerCase().includes(q)) : allLines),
    [allLines, q]
  );
  const text = visible.join("\n");

  useEffect(() => {
    if (paused) return;
    const el = pre.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, paused]);

  const copyLogs = () => {
    navigator.clipboard.writeText(text).then(() => push("success", "Logs copied"), () => {});
  };

  const downloadLogs = () => {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${pod}-${container}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog title={t("kubernetes.logTitle", { name: `${pod}/${container}` })} onClose={onClose} size="full" bodyClassName="flex flex-col min-h-0 flex-1 p-0">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-line text-xs">
        <div className="relative flex-1 min-w-44 max-w-sm">
          <SearchIcon className="size-3.5 text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden />
          <Input
            type="search"
            aria-label="Filter logs"
            placeholder="Filter logs…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="w-full h-7 pl-8 text-xs font-mono"
          />
        </div>
        <span className="text-muted tabular-nums">
          {q ? `${visible.length} / ${allLines.length} lines` : `${allLines.length} lines`}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button size="sm" variant={paused ? "primary" : "ghost"} aria-pressed={paused} onClick={() => setPaused((p) => !p)}>
            {paused ? "Resume scroll" : "Pause scroll"}
          </Button>
          <Button size="sm" variant="ghost" disabled={!text} onClick={copyLogs}>
            Copy
          </Button>
          <Button size="sm" variant="ghost" disabled={!text} onClick={downloadLogs}>
            Download
          </Button>
        </div>
      </div>
      {error && <p className="text-sm text-danger allow-select px-4 py-2">{error}</p>}
      <pre ref={pre} className="flex-1 min-h-0 overflow-auto px-4 py-2 text-xs font-mono whitespace-pre-wrap break-all allow-select">
        {text}
      </pre>
      {ended && <p className="text-xs text-muted px-4 py-2 border-t border-line">{t("kubernetes.logEnded", { reason: ended })}</p>}
    </Dialog>
  );
}
