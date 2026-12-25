import { useEffect, useRef, useState } from "react";
import * as api from "../../api";
import type { DbNode } from "../../api";
import { t } from "../../i18n";
import { focusRing } from "../../ui/Button";
import { useContextMenu } from "../../ui/contextmenu";
import { Input } from "../../ui/Field";
import { IconButton } from "../../ui/IconButton";
import { CollapsedIcon, ExpandedIcon, FolderIcon, RefreshIcon, TableIcon } from "../../ui/icons";
import { Spinner } from "../../ui/kit";
import { useToast } from "../../ui/toast";

// The node kinds that open their rows: SQL tables and views, Redis keys,
// MongoDB collections and Elasticsearch indices.
const OPENS = ["table", "view", "key", "collection", "index"];

/** One level of the tree, loaded in pages of 200 when first shown. */
type Level = { nodes: DbNode[]; more: boolean; loading: boolean; error?: string };

/** Whether expanding a node loads its level: the first time, and again
 *  after a load failed, so a timeout is not shown for the tab's life. */
export const shouldLoad = (l: Level | undefined) => !l || (!!l.error && !l.loading);

const treeKey = (path: string[] | null) => JSON.stringify(path ?? []);

/** Whether a node shows under a name filter: its own name holds the text,
 *  or a loaded node below it does. Levels never loaded are not searched. */
export function matches(levels: Record<string, Level>, n: DbNode, q: string): boolean {
  if (!q || n.name.toLowerCase().includes(q)) return true;
  return !!levels[treeKey(n.path)]?.nodes.some((c) => matches(levels, c, q));
}

/**
 * The database's objects: schemas, tables and views, and their columns,
 * each level loaded on demand from Go's catalog queries (KTD23). A table or
 * view opens its rows. The filter searches the levels loaded so far;
 * refresh drops them all and reads the top level again.
 */
export function ObjectTree({ databaseId, onOpen }: { databaseId: string; onOpen: (path: string[]) => void }) {
  const [levels, setLevels] = useState<Record<string, Level>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const { menu, node: menuNode } = useContextMenu();
  const { push } = useToast();
  const q = filter.trim().toLowerCase();
  const id = treeKey;

  const copyText = (text: string) =>
    navigator.clipboard?.writeText(text).then(() => push("success", `Copied ${text}`), () => {});

  // Bumped by refresh: a load started before it drops its late result,
  // which would otherwise stand in the fresh tree and never be read again.
  const gen = useRef(0);
  const load = async (path: string[] | null, offset: number) => {
    const k = id(path);
    const mine = gen.current;
    setLevels((l) => ({ ...l, [k]: { ...(l[k] ?? { nodes: [], more: false }), loading: true, error: undefined } }));
    try {
      const r = await api.databaseTree(databaseId, path, offset);
      if (mine !== gen.current) return;
      setLevels((l) => ({ ...l, [k]: { nodes: (offset ? l[k]?.nodes ?? [] : []).concat(r.nodes), more: r.more, loading: false } }));
    } catch (e) {
      if (mine !== gen.current) return;
      setLevels((l) => ({ ...l, [k]: { ...(l[k] ?? { nodes: [], more: false }), loading: false, error: api.errorInfo(e).message } }));
    }
  };

  const refresh = () => {
    gen.current++;
    setLevels({});
    setOpen(new Set());
    load(null, 0);
  };
  useEffect(() => {
    load(null, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [databaseId]);

  const toggle = (n: DbNode) => {
    const k = id(n.path);
    const next = new Set(open);
    if (next.has(k)) next.delete(k);
    else {
      next.add(k);
      if (shouldLoad(levels[k])) load(n.path, 0);
    }
    setOpen(next);
  };

  const level = (path: string[] | null, depth: number) => {
    const l = levels[id(path)];
    if (!l) return null;
    return (
      <ul role="group" className="flex flex-col">
        {l.nodes.map((n) => {
          if (!matches(levels, n, q)) return null;
          const k = id(n.path);
          // While filtering, a node whose loaded children match opens to show them.
          const expanded = open.has(k) || (!!q && !n.name.toLowerCase().includes(q) && matches(levels, n, q));
          const table = OPENS.includes(n.kind);
          const Icon = table ? TableIcon : n.kind === "column" ? null : FolderIcon;
          const qualified = n.path.join(".");
          return (
            <li key={k} role="treeitem" aria-expanded={n.hasChildren ? expanded : undefined}>
              <div
                className="flex items-center gap-1 text-sm min-w-0 hover:bg-hover/60 rounded-chip"
                style={{ paddingLeft: depth * 12 }}
                onContextMenu={menu([
                  ...(table ? [{ label: "Open", onClick: () => onOpen(n.path) }] : []),
                  { label: "Copy name", onClick: () => copyText(n.name) },
                  ...(n.path.length > 1 ? [{ label: "Copy qualified path", onClick: () => copyText(qualified) }] : []),
                ])}
              >
                {n.hasChildren ? (
                  <button
                    type="button"
                    className={`shrink-0 rounded text-muted hover:text-fg ${focusRing}`}
                    aria-label={expanded ? t("database.collapse", { name: n.name }) : t("database.expand", { name: n.name })}
                    onClick={() => toggle(n)}
                  >
                    {expanded ? <ExpandedIcon className="size-3.5" aria-hidden /> : <CollapsedIcon className="size-3.5" aria-hidden />}
                  </button>
                ) : (
                  <span className="w-3.5 shrink-0" />
                )}
                {Icon && <Icon className="size-3.5 shrink-0 text-muted" aria-hidden />}
                {table ? (
                  <button
                    type="button"
                    className={`truncate text-left rounded px-0.5 hover:bg-hover ${focusRing}`}
                    title={t("database.openTable", { name: n.name })}
                    onClick={() => onOpen(n.path)}
                  >
                    {n.name}
                  </button>
                ) : (
                  <span className="truncate px-0.5" title={n.name}>
                    {n.name}
                  </span>
                )}
                {n.detail && <span className="text-xs text-muted truncate">{n.detail}</span>}
              </div>
              {expanded && level(n.path, depth + 1)}
            </li>
          );
        })}
        {l.loading && (
          <li className="py-1" style={{ paddingLeft: depth * 12 + 16 }}>
            <Spinner />
          </li>
        )}
        {l.error && (
          <li className="text-xs text-danger allow-select break-words py-1" style={{ paddingLeft: depth * 12 + 16 }}>
            {l.error}
          </li>
        )}
        {l.more && !l.loading && (
          <li style={{ paddingLeft: depth * 12 + 16 }}>
            <button type="button" className={`text-xs text-accent hover:underline rounded ${focusRing}`} onClick={() => load(path, l.nodes.length)}>
              {t("database.treeMore")}
            </button>
          </li>
        )}
        {!l.loading && !l.error && !l.nodes.length && depth === 0 && <li className="text-xs text-muted py-1">{t("database.treeEmpty")}</li>}
      </ul>
    );
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {menuNode}
      <div className="flex items-center gap-1 p-2 pb-1">
        <Input
          className="h-7 flex-1 min-w-0 text-xs"
          aria-label={t("database.treeFilter")}
          placeholder={t("database.treeFilter")}
          title={t("database.treeFilterHint")}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <IconButton size="sm" icon={RefreshIcon} label={t("database.treeRefresh")} onClick={refresh} />
      </div>
      {q && <p className="px-2 text-xs text-muted">{t("database.treeFilterHint")}</p>}
      <div aria-label={t("database.tree")} role="tree" className="p-2 pt-1 overflow-auto flex-1 min-h-0">
        {level(null, 0)}
      </div>
    </div>
  );
}
