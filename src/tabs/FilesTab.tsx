import { useCallback, useEffect, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import { applyEditorTheme } from "../monaco";
import { open, openFolder, save } from "../dialogs";
import * as api from "../api";
import type { DirEntry } from "../api";
import type { Connection } from "../state/sessions";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Dialog } from "../ui/Dialog";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Field";
import { IconButton } from "../ui/IconButton";
import { AddIcon, CloseIcon, FileIcon, FolderIcon, SearchIcon, SplitIcon } from "../ui/icons";
import { Panel, Spinner, Badge } from "../ui/kit";
import { useToast, useAsyncToast } from "../ui/toast";
import { usePrompt } from "../ui/prompt";
import { useContextMenu } from "../ui/contextmenu";
import { basename, humanSize, joinPath, parentPath } from "./files/paths";
import { FilesView } from "./files/FilesView";
import { t } from "../i18n";
import { useTransferActions } from "../state/transfers";

const octalPerms = (mode: number): string =>
  (mode & 0o777).toString(8).padStart(3, "0");

type SortKey = "name" | "size" | "mtime";

export function FilesTab({ conn, windows }: { conn: Connection; windows?: boolean }) {
  const { push } = useToast();
  const run = useAsyncToast();
  const { prompt, confirm } = usePrompt();
  const { menu, node: menuNode } = useContextMenu();
  const transfers = useTransferActions();
  // Two panes: this session beside another source, for transfers. The
  // single-pane listing and editor stay mounted underneath.
  const [split, setSplit] = useState(false);

  // Windows OpenSSH SFTP uses forward slashes with a drive root (/C:/...).
  const home = windows
    ? conn.host.user
      ? `/C:/Users/${conn.host.user}`
      : "/C:/"
    : conn.host.user
    ? `/home/${conn.host.user}`
    : "/";
  const [cwd, setCwd] = useState<string>(home);
  // The folder shown now: an action refreshes this one when it ends, not
  // the one it started in, so navigating away meanwhile is not undone.
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const [pathInput, setPathInput] = useState<string>(home);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [sudo, setSudo] = useState(false);
  const [clipboard, setClipboard] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [showHidden, setShowHidden] = useState(true);
  const [sortBy, setSortBy] = useState<SortKey>("name");
  const [sortAsc, setSortAsc] = useState(true);
  const [chmodTarget, setChmodTarget] = useState<DirEntry | null>(null);

  // editor
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [content, setContent] = useState<string>("");
  const [savedContent, setSavedContent] = useState<string>("");
  const [binaryFile, setBinaryFile] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const isDirty = openFile !== null && content !== savedContent;
  const saveRef = useRef<() => void>(() => {});

  // Draggable split: left (file list) width as a % of the row. Drag the
  // divider left to grow the editor.
  const [leftPct, setLeftPct] = useState(50);
  const splitRef = useRef<HTMLDivElement>(null);
  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const row = splitRef.current;
    if (!row) return;
    const onMove = (ev: MouseEvent) => {
      const r = row.getBoundingClientRect();
      const pct = ((ev.clientX - r.left) / r.width) * 100;
      setLeftPct(Math.max(20, Math.min(80, pct))); // clamp 20–80%
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // inline "new name" prompt: kind tells us what to create
  const [creating, setCreating] = useState<null | "file" | "folder">(null);
  const [newName, setNewName] = useState("");

  // Bumped per request; a response that is no longer the latest is dropped
  // so a slow earlier listing or read cannot replace a newer one.
  const listSeq = useRef(0);
  const fileSeq = useRef(0);

  const list = useCallback(
    async (path: string) => {
      const my = ++listSeq.current;
      setLoading(true);
      try {
        const res = await api.sftpList(conn.sessionId, path);
        if (my !== listSeq.current) return;
        setEntries(res);
        setCwd(path);
        setPathInput(path);
        setSelected(null);
      } catch (e) {
        push("error", e instanceof Error ? e.message : String(e));
      } finally {
        if (my === listSeq.current) setLoading(false);
      }
    },
    [conn.sessionId, push]
  );

  useEffect(() => {
    list(home).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.sessionId]);

  const navigate = (path: string) => list(path);

  const toggleSort = (key: SortKey) => {
    if (sortBy === key) setSortAsc((a) => !a);
    else {
      setSortBy(key);
      setSortAsc(true);
    }
  };

  const visibleEntries = entries
    .filter((e) => (showHidden || !e.name.startsWith(".")) && (!filter.trim() || e.name.toLowerCase().includes(filter.trim().toLowerCase())))
    .sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      const dir = sortAsc ? 1 : -1;
      if (sortBy === "size") return (a.size - b.size) * dir;
      if (sortBy === "mtime") return (a.mtime - b.mtime) * dir;
      return a.name.localeCompare(b.name) * dir;
    });

  const openTextFile = async (path: string) => {
    if (isDirty && path !== openFile && !(await confirm(`Discard unsaved changes to ${basename(openFile)}?`, { confirmLabel: "Discard" }))) {
      return;
    }
    const my = ++fileSeq.current;
    setFileLoading(true);
    setBinaryFile(null);
    try {
      const text = await api.sftpRead(conn.sessionId, path);
      if (my !== fileSeq.current) return;
      if (text.includes("\0")) {
        setOpenFile(null);
        setContent("");
        setSavedContent("");
        setBinaryFile(path);
        return;
      }
      setOpenFile(path);
      setContent(text);
      setSavedContent(text);
    } catch (e) {
      push("error", e instanceof Error ? e.message : String(e));
    } finally {
      if (my === fileSeq.current) setFileLoading(false);
    }
  };

  const onRowClick = (e: DirEntry) => {
    setSelected(e.path);
    if (e.isDir) navigate(e.path);
    else openTextFile(e.path);
  };

  // Write with sudo, reusing the stored login password first (backend does
  // that automatically). Only if that's rejected do we prompt for a sudo
  // password and retry once. Non-sudo writes go straight through.
  const withSudo = async (call: (sudo: boolean, pw?: string) => Promise<unknown>, okMsg: string): Promise<boolean> => {
    if (!sudo) {
      const r = await run(() => call(false), okMsg);
      return r !== undefined;
    }
    try {
      await call(true); // uses stored pw
      push("success", okMsg);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/password/i.test(msg)) {
        push("error", msg);
        return false;
      }
      // Stored password missing/wrong -> ask and retry once.
      const pw = await prompt(`sudo password for ${conn.host.user}`, "", true);
      if (!pw) return false;
      const r = await run(() => call(true, pw), okMsg);
      return r !== undefined;
    }
  };
  const writeWithSudo = (path: string, body: string, okMsg: string) =>
    withSudo((s, pw) => api.sftpWrite(conn.sessionId, path, body, s, pw), okMsg);

  const saveFile = async () => {
    if (!openFile) return;
    const ok = await writeWithSudo(openFile, content, "Saved");
    if (ok) setSavedContent(content);
  };
  saveRef.current = saveFile;

  const applyChmod = async (entry: DirEntry, mode: number) => {
    const ok = await run(() => api.sftpChmod(conn.sessionId, entry.path, mode, sudo), `Permissions set to ${octalPerms(mode)}`);
    if (ok !== undefined) {
      setChmodTarget(null);
      list(cwdRef.current);
    }
  };

  // Whether the folder shown holds this name; Windows file names ignore case.
  const taken = (name: string) =>
    entries.some((e) => (windows ? e.name.toLowerCase() === name.toLowerCase() : e.name === name));

  const doCreate = async () => {
    const name = newName.trim();
    if (!name || !creating) {
      setCreating(null);
      setNewName("");
      return;
    }
    const target = joinPath(cwd, name);
    // The listing can be out of date; for a file, sftpCreateFile refuses a
    // taken name itself, so a new file never empties an old one.
    if (taken(name)) {
      push("error", t("files.exists", { name }));
      return;
    }
    if (creating === "folder") {
      await run(() => api.sftpMkdir(conn.sessionId, target), "Folder created");
    } else {
      await withSudo((s, pw) => api.sftpCreateFile(conn.sessionId, target, s, pw), "File created");
    }
    setCreating(null);
    setNewName("");
    list(cwdRef.current);
  };

  const renamePath = async (path: string) => {
    const cur = basename(path);
    const name = await prompt("Rename to:", cur);
    if (!name || name === cur) return;
    const to = joinPath(parentPath(path), name);
    await run(() => api.sftpRename(conn.sessionId, path, to), "Renamed");
    list(cwdRef.current);
  };

  const removePath = async (path: string, isDir: boolean) => {
    if (!(await confirm(`Delete ${basename(path)}?`))) return;
    await run(() => api.sftpRemove(conn.sessionId, path, isDir, sudo), "Deleted");
    if (openFile === path) {
      setOpenFile(null);
      setContent("");
    }
    list(cwdRef.current);
  };

  // A single-file upload or paste writes over a file of the same name.
  const mayReplace = async (name: string) =>
    !taken(name) || (await confirm(t("files.replaceConfirm", { name }), { confirmLabel: t("files.replace") }));

  const paste = async () => {
    if (!clipboard) return;
    const to = joinPath(cwd, basename(clipboard));
    if (!(await mayReplace(basename(clipboard)))) return;
    await run(() => api.sftpCopy(conn.sessionId, clipboard, to, sudo), "Pasted");
    list(cwdRef.current);
  };

  const upload = async () => {
    const local = await open();
    if (typeof local !== "string") return;
    const remote = joinPath(cwd, basename(local));
    if (!(await mayReplace(basename(local)))) return;
    await run(() => api.sftpUpload(conn.sessionId, local, remote), "Uploaded");
    list(cwdRef.current);
  };

  // Whole folders go through the transfer engine, which asks about each
  // name conflict and shows progress in the transfers panel.
  const uploadFolder = async () => {
    const dir = await openFolder();
    if (dir) transfers.start(api.transferLocal, [dir], conn.sessionId, cwd, t("files.copyLabel", { what: basename(dir), to: conn.host.alias, dir: cwd }));
  };
  const downloadFolder = async (path: string) => {
    const dir = await openFolder();
    if (dir) transfers.start(conn.sessionId, [path], api.transferLocal, dir, t("files.copyLabel", { what: basename(path), to: t("files.local"), dir }));
  };

  const downloadPath = async (path: string) => {
    const local = await save({ defaultPath: basename(path) });
    if (typeof local !== "string") return;
    await run(() => api.sftpDownload(conn.sessionId, path, local), "Downloaded");
  };
  // Editable, persisted bookmarks (home is always shown as ~).
  const [bookmarks, setBookmarks] = useState<string[]>([]);
  useEffect(() => {
    api.listBookmarks().then(setBookmarks).catch(() => {});
  }, []);
  const persistBookmarks = (list: string[]) => {
    setBookmarks(list);
    api.saveBookmarks(list).catch(() => {});
  };
  const addBookmark = () => {
    if (bookmarks.includes(cwd)) return;
    persistBookmarks([...bookmarks, cwd]);
  };
  const removeBookmark = (p: string) => persistBookmarks(bookmarks.filter((b) => b !== p));

  return (
    <div className="flex flex-col h-full p-4 gap-3">
      {menuNode}
      {/* top bar */}
      <div className="flex items-center gap-2 flex-wrap">
        <Badge tone="ok">{conn.host.alias}</Badge>
        <form
          className="flex items-center gap-2 flex-1 min-w-[16rem]"
          onSubmit={(e) => {
            e.preventDefault();
            navigate(pathInput.trim() || "/");
          }}
        >
          <Input
            className="flex-1"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="/path/to/dir"
          />
          <Button variant="default" type="submit">
            Go
          </Button>
        </form>
        <Button variant="ghost" onClick={() => list(cwd)}>
          Refresh
        </Button>
        <Button variant="ghost" icon={SplitIcon} aria-pressed={split} onClick={() => setSplit(!split)}>
          {t("files.twoPanes")}
        </Button>
      </div>
      {split && (
        <FilesView
          left={{ source: conn.sessionId, name: conn.host.alias }}
          leftDir={cwd}
          fixedLeft
          className=""
          onOpenFile={(path) => {
            setSplit(false);
            openTextFile(path);
          }}
        />
      )}
      <div className={split ? "hidden" : "contents"}>

      {/* bookmarks — editable */}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs opacity-60">Bookmarks:</span>
        <Button variant="ghost" onClick={() => navigate(home)}>
          ~
        </Button>
        {bookmarks.map((p) => (
          <span
            key={p}
            className="group inline-flex items-center rounded-control bg-control-bg text-sm"
          >
            <button
              onClick={() => navigate(p)}
              className="px-2 py-1 hover:text-accent"
              title={p}
            >
              {p}
            </button>
            <IconButton
              size="sm"
              label="Remove bookmark"
              icon={CloseIcon}
              className="opacity-40 group-hover:opacity-100"
              onClick={() => removeBookmark(p)}
            />
          </span>
        ))}
        <Button variant="ghost" icon={AddIcon} onClick={addBookmark} title={`Bookmark ${cwd}`}>
          Bookmark this
        </Button>
      </div>

      {/* toolbar — file actions live in the right-click menus (on rows and
          in empty space). Filter, hidden toggle, and sudo sit here. */}
      <div className="flex items-center gap-3 flex-wrap text-sm">
        <div className="relative w-52">
          <SearchIcon className="size-3.5 text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden />
          <Input
            type="search"
            aria-label="Filter files"
            placeholder="Filter files…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="w-full h-8 pl-8 text-xs"
          />
        </div>
        <label className="flex items-center gap-1.5 text-xs text-muted cursor-pointer">
          <Checkbox checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
          Hidden files
        </label>
        <span className="text-xs opacity-50 hidden lg:inline">Right-click a row for actions, or click perms to chmod.</span>
        <label className="flex items-center gap-1.5 ml-auto cursor-pointer text-xs">
          <Checkbox checked={sudo} onChange={(e) => setSudo(e.target.checked)} />
          sudo
        </label>
      </div>

      {creating && (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            doCreate();
          }}
        >
          <span className="text-xs opacity-60">
            New {creating} in {cwd}:
          </span>
          <Input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="name"
          />
          <Button variant="primary" type="submit">
            Create
          </Button>
          <Button
            variant="ghost"
            type="button"
            onClick={() => {
              setCreating(null);
              setNewName("");
            }}
          >
            Cancel
          </Button>
        </form>
      )}

      {/* split: listing | editor — divider is draggable to resize */}
      <div ref={splitRef} className="flex-1 min-h-0 flex">
        {/* listing */}
        <div className="min-w-0 h-full flex" style={{ width: `${leftPct}%` }}>
        <Panel
          className="flex-1"
          title={<span className="font-mono text-xs truncate">{cwd}</span>}
          bodyClassName="flex-1 min-h-0 overflow-auto"
        >
          <div
            className="min-h-full"
            onContextMenu={(ev) => {
              // Empty-space menu: only if the click wasn't on a row (rows
              // stopPropagation via their own handler firing first).
              menu([
                { label: "New folder", onClick: () => setCreating("folder") },
                { label: "New file", onClick: () => setCreating("file") },
                {
                  label: clipboard ? `Paste (${basename(clipboard)})` : "Paste",
                  disabled: !clipboard,
                  onClick: paste,
                },
                { label: "Upload file…", onClick: upload },
                { label: t("files.uploadFolder"), onClick: uploadFolder },
                { label: "Refresh", onClick: () => list(cwd) },
              ])(ev);
            }}
          >
            {loading ? (
              <div className="flex items-center justify-center h-40">
                <Spinner />
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-surface text-left text-xs text-muted">
                  <tr>
                    <th className="px-3 py-2">
                      <button type="button" className="hover:text-fg" onClick={() => toggleSort("name")}>
                        Name {sortBy === "name" ? (sortAsc ? "↑" : "↓") : ""}
                      </button>
                    </th>
                    <th className="px-3 py-2">
                      <button type="button" className="hover:text-fg" onClick={() => toggleSort("size")}>
                        Size {sortBy === "size" ? (sortAsc ? "↑" : "↓") : ""}
                      </button>
                    </th>
                    <th className="px-3 py-2">Perms</th>
                    <th className="px-3 py-2">
                      <button type="button" className="hover:text-fg" onClick={() => toggleSort("mtime")}>
                        Modified {sortBy === "mtime" ? (sortAsc ? "↑" : "↓") : ""}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {cwd !== "/" && (
                    <tr
                      className="cursor-pointer hover:bg-hover"
                      onClick={() => navigate(parentPath(cwd))}
                    >
                      <td className="px-3 py-1.5" colSpan={4}>
                        <span className="inline-flex items-center gap-1.5">
                          <FolderIcon className="size-4 text-muted" aria-hidden /> ..
                        </span>
                      </td>
                    </tr>
                  )}
                  {visibleEntries.map((e) => (
                    <tr
                      key={e.path}
                      onClick={() => onRowClick(e)}
                      onContextMenu={(ev) => {
                        setSelected(e.path);
                        menu([
                          e.isDir
                            ? { label: "Open", onClick: () => navigate(e.path) }
                            : { label: "Edit", onClick: () => openTextFile(e.path) },
                          { label: "Rename", onClick: () => renamePath(e.path) },
                          { label: "Permissions (chmod)…", onClick: () => setChmodTarget(e) },
                          {
                            label: "Copy",
                            onClick: () => {
                              setClipboard(e.path);
                              push("info", `Copied ${basename(e.path)}`);
                            },
                          },
                          {
                            label: e.isDir ? t("files.downloadFolder") : "Download",
                            onClick: () => (e.isDir ? downloadFolder(e.path) : downloadPath(e.path)),
                          },
                          { label: "Delete", danger: true, onClick: () => removePath(e.path, e.isDir) },
                        ])(ev);
                      }}
                      className={
                        "cursor-pointer " +
                        (selected === e.path
                          ? "bg-active"
                          : "hover:bg-hover")
                      }
                    >
                      <td className="px-3 py-1.5 truncate max-w-[14rem]">
                        {e.isDir ? (
                          <FolderIcon className="inline size-4 mr-1.5 -mt-0.5 text-muted" aria-hidden />
                        ) : (
                          <FileIcon className="inline size-4 mr-1.5 -mt-0.5 text-muted" aria-hidden />
                        )}
                        {e.name}
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap opacity-80">
                        {e.isDir ? "—" : humanSize(e.size)}
                      </td>
                      <td className="px-3 py-1.5 font-mono">
                        <button
                          type="button"
                          title="Change permissions (chmod)"
                          className="text-xs px-1.5 py-0.5 rounded-chip bg-control-bg hover:bg-control-hover text-muted hover:text-fg"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            setChmodTarget(e);
                          }}
                        >
                          {octalPerms(e.mode)}
                        </button>
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap opacity-70">
                        {new Date(e.mtime * 1000).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!loading && visibleEntries.length === 0 && (
              <EmptyState>{entries.length === 0 ? "Empty directory" : "No files match filter"}</EmptyState>
            )}
          </div>
        </Panel>
        </div>

        {/* drag handle */}
        <div
          onMouseDown={startDrag}
          className="w-1.5 mx-1 shrink-0 rounded cursor-col-resize bg-transparent hover:bg-accent/40 active:bg-accent/60 transition-colors"
          title="Drag to resize"
        />

        {/* editor */}
        <div
          className="min-w-0 h-full flex flex-1"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              saveRef.current();
            }
          }}
        >
        <Panel
          className="flex-1"
          title={
            <span className="inline-flex items-center gap-2 min-w-0">
              <span className="font-mono text-xs truncate">{openFile ?? binaryFile ?? "No file open"}</span>
              {isDirty && <Badge tone="warn">unsaved</Badge>}
            </span>
          }
          actions={
            <Button variant="primary" onClick={saveFile} disabled={!openFile || fileLoading}>
              Save
            </Button>
          }
          bodyClassName="flex-1 min-h-0"
        >
          <div className="h-full min-h-0">
            {fileLoading ? (
              <div className="flex items-center justify-center h-full">
                <Spinner />
              </div>
            ) : binaryFile ? (
              <EmptyState
                actions={
                  <Button variant="primary" size="sm" onClick={() => downloadPath(binaryFile)}>
                    Download file
                  </Button>
                }
              >
                {basename(binaryFile)} looks like a binary file and cannot be edited as text.
              </EmptyState>
            ) : openFile ? (
              <Editor
                height="100%"
                theme="hostbay"
                beforeMount={applyEditorTheme}
                onMount={(editor, monaco) => {
                  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current());
                }}
                path={openFile}
                value={content}
                onChange={(v) => setContent(v ?? "")}
                options={{
                  fontSize: 13,
                  minimap: { enabled: false },
                  wordWrap: "on",
                  // Reflow to the container when the split divider resizes it —
                  // without this the editor keeps its old width and shifts off
                  // to the side after shrinking.
                  automaticLayout: true,
                }}
              />
            ) : (
              <EmptyState>Click a file to edit it</EmptyState>
            )}
          </div>
        </Panel>
        </div>
      </div>
      </div>
      {chmodTarget && (
        <ChmodDialog
          entry={chmodTarget}
          sudo={sudo}
          onClose={() => setChmodTarget(null)}
          onApply={(mode) => applyChmod(chmodTarget, mode)}
        />
      )}
    </div>
  );
}

const PERM_GROUPS = [
  { label: "Owner", shift: 6 },
  { label: "Group", shift: 3 },
  { label: "Other", shift: 0 },
] as const;

const PERM_BITS = [
  { label: "Read", bit: 4 },
  { label: "Write", bit: 2 },
  { label: "Execute", bit: 1 },
] as const;

function ChmodDialog({
  entry,
  sudo,
  onClose,
  onApply,
}: {
  entry: DirEntry;
  sudo: boolean;
  onClose: () => void;
  onApply: (mode: number) => void;
}) {
  const [mode, setMode] = useState(() => entry.mode & 0o777);
  const [octal, setOctal] = useState(() => octalPerms(entry.mode));

  const setFromMode = (next: number) => {
    const masked = next & 0o777;
    setMode(masked);
    setOctal(octalPerms(masked));
  };

  return (
    <Dialog title="Permissions (chmod)" onClose={onClose} size="sm">
      <form
        className="p-5 space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onApply(mode);
        }}
      >
        <p className="text-xs text-muted font-mono truncate">{entry.path}</p>
        <div className="space-y-2">
          {PERM_GROUPS.map((g) => (
            <div key={g.label} className="flex items-center justify-between gap-3 text-sm">
              <span className="w-16 text-muted">{g.label}</span>
              <div className="flex items-center gap-3">
                {PERM_BITS.map((b) => {
                  const flag = b.bit << g.shift;
                  return (
                    <label key={b.label} className="flex items-center gap-1.5 cursor-pointer text-xs">
                      <Checkbox
                        checked={(mode & flag) !== 0}
                        onChange={() => setFromMode(mode ^ flag)}
                      />
                      {b.label}
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between gap-3 pt-2 border-t border-line">
          <label className="text-xs text-muted flex items-center gap-2">
            Octal
            <Input
              className="w-20 font-mono text-xs h-8"
              value={octal}
              maxLength={4}
              onChange={(e) => {
                const raw = e.target.value.replace(/[^0-7]/g, "").slice(0, 4);
                setOctal(raw);
                if (raw.length >= 3) setMode(parseInt(raw, 8) & 0o777);
              }}
            />
          </label>
          <span className="text-xs text-muted">{sudo ? "Using sudo" : "Standard SFTP"}</span>
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={octal.length < 3}>
            Apply
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
