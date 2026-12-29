import { useState } from "react";
import { keysFor, type AppCommands } from "../actions/registry";
import { t } from "../i18n";
import { recentHosts, useHosts } from "../state/hosts";
import { useSessions } from "../state/sessions";
import { Button } from "../ui/Button";
import { Input } from "../ui/Field";
import {
  AddIcon,
  ArchiveIcon,
  AwsIcon,
  CollapsedIcon,
  DockerIcon,
  ImportIcon,
  SearchIcon,
  SerialIcon,
  TerminalIcon,
} from "../ui/icons";
import { Kbd } from "../ui/Kbd";
import { StatusDot } from "../ui/StatusDot";
import { fuzzyRank } from "./fuzzy";
import { hostIcon, hostKindLabel, hostSubtitle, sessionIcon } from "./kindIcon";

/** What shows when no session is open: quick connect, open sessions,
 *  quick launch tiles, Recent, imports, and first steps for a new user. */
export function StartPage({ app }: { app: AppCommands }) {
  const { hosts, workspaces } = useHosts();
  const { connect, sessions, activate, statusByHost, openContainers, openAws } = useSessions();
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const matches = query.trim() ? fuzzyRank(hosts, query, (h) => `${h.alias} ${h.hostname} ${h.user ?? ""}`).slice(0, 6) : [];
  const recent = recentHosts(hosts, 8);
  const firstRun = hosts.length === 0;

  const hostButton = (h: (typeof hosts)[number], selected = false) => {
    const Kind = hostIcon(h);
    const sub = hostSubtitle(h);
    return (
      <li key={h.id}>
        <button
          type="button"
          onClick={() => connect(h)}
          className={
            "group w-full text-left px-3 py-2.5 rounded-control flex items-center gap-3 text-sm transition-colors " +
            (selected ? "bg-active text-fg" : "hover:bg-hover")
          }
        >
          <span className="size-7 rounded-control bg-ground border border-line/70 inline-flex items-center justify-center shrink-0">
            <Kind className="size-3.5 text-muted group-hover:text-accent transition-colors" aria-hidden />
          </span>
          <span className="min-w-0 flex-1 flex flex-col sm:flex-row sm:items-center sm:gap-2.5">
            <span className="font-medium truncate">{h.alias}</span>
            {sub && <span className="text-xs text-muted font-mono truncate">{sub}</span>}
          </span>
          <span className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded-control bg-surface border border-line/70 text-[10px] font-medium text-muted uppercase tracking-wide shrink-0">
            {hostKindLabel(h)}
          </span>
          {statusByHost[h.id] && <StatusDot status={statusByHost[h.id]} />}
          <CollapsedIcon className="size-3.5 text-muted opacity-0 group-hover:opacity-100 transition-opacity shrink-0" aria-hidden />
        </button>
      </li>
    );
  };

  return (
    <div className="flex-1 min-h-0 overflow-auto">
      <div className="max-w-3xl mx-auto px-6 py-9 flex flex-col gap-6">
        <header className="flex flex-wrap items-start justify-between gap-4 pb-5 border-b border-line/70">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{t("app.name")}</h1>
            <p className="text-sm text-muted mt-1">
              {firstRun ? t("start.welcome") : t("start.tagline")}{" "}
              <Kbd>{keysFor("palette.open")}</Kbd> {t("start.paletteHint")}
            </p>
            {!firstRun && (
              <div className="flex flex-wrap items-center gap-3 mt-2 text-xs text-muted">
                <span>{hosts.length} {t("nav.hosts").toLowerCase()}</span>
                {workspaces.length > 0 && (
                  <span>· {workspaces.length} {t("workspace.title").toLowerCase()}</span>
                )}
                {sessions.length > 0 && (
                  <span className="text-accent font-medium">· {sessions.length} open</span>
                )}
              </div>
            )}
          </div>
          {!firstRun && (
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" icon={ImportIcon} onClick={app.importSshConfig}>
                {t("action.importSshConfig")}
              </Button>
              <Button variant="primary" size="sm" icon={AddIcon} onClick={app.newHost}>
                {t("action.newHost")}
              </Button>
            </div>
          )}
        </header>

        {firstRun ? (
          <section className="bg-surface border border-line rounded-card p-6 flex flex-col gap-4">
            <h2 className="font-semibold">{t("start.firstRun.title")}</h2>
            <ol className="text-sm text-muted list-decimal pl-5 flex flex-col gap-2">
              <li>{t("start.firstRun.add")}</li>
              <li>{t("start.firstRun.connect")}</li>
              <li>{t("start.firstRun.organize")}</li>
            </ol>
            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="primary" icon={AddIcon} onClick={app.newHost}>
                {t("action.newHost")}
              </Button>
              <Button variant="ghost" icon={ImportIcon} onClick={app.importSshConfig}>
                {t("action.importSshConfig")}
              </Button>
              <Button variant="ghost" icon={ArchiveIcon} onClick={app.restore}>
                {t("action.restore")}
              </Button>
            </div>
          </section>
        ) : (
          <section className="flex flex-col gap-2">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">{t("start.quickConnect")}</h2>
            <div className="relative">
              <SearchIcon className="size-4 text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden />
              <Input
                autoFocus
                type="search"
                aria-label={t("start.quickConnect")}
                placeholder={t("start.quickConnectHint")}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setAt(0);
                }}
                onKeyDown={(e) => {
                  if (!matches.length) return;
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setAt((i) => (i + 1) % matches.length);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setAt((i) => (i - 1 + matches.length) % matches.length);
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    connect(matches[at] ?? matches[0]);
                  }
                }}
                className="w-full pl-9 h-10 bg-surface"
              />
            </div>
            {query.trim() &&
              (matches.length ? (
                <ul className="bg-surface rounded-card border border-line p-1 flex flex-col divide-y divide-line/60">
                  {matches.map((h, i) => hostButton(h, i === at))}
                </ul>
              ) : (
                <p className="text-sm text-muted px-3 py-2">{t("hosts.noMatch")}</p>
              ))}
          </section>
        )}

        {sessions.length > 0 && !query.trim() && (
          <section className="flex flex-col gap-2">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">{t("start.openSessions")}</h2>
            <div className="flex flex-wrap gap-2">
              {sessions.map((c) => {
                const Icon = sessionIcon(c);
                return (
                  <button
                    key={c.sessionId}
                    type="button"
                    onClick={() => activate(c.sessionId)}
                    className="inline-flex items-center gap-2 px-3 py-1.5 rounded-control bg-surface border border-line hover:bg-hover hover:border-accent/40 text-sm transition-colors"
                  >
                    <StatusDot status={c.status} />
                    <Icon className="size-3.5 text-muted" aria-hidden />
                    <span className="truncate max-w-44">{c.host.alias}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        <section className="flex flex-col gap-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">{t("start.more")}</h2>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {[
              { label: t("action.localShell"), icon: TerminalIcon, onClick: app.openLocalShell },
              { label: t("aws.title"), icon: AwsIcon, onClick: openAws },
              { label: t("containers.open"), icon: DockerIcon, onClick: openContainers },
              { label: t("action.serialPort"), icon: SerialIcon, onClick: app.openSerial },
            ].map((tile) => (
              <button
                key={tile.label}
                type="button"
                onClick={tile.onClick}
                className="group bg-surface border border-line rounded-card p-3.5 text-left flex flex-col gap-2.5 hover:bg-hover hover:border-accent/40 transition-colors cursor-pointer"
              >
                <span className="size-8 rounded-control bg-active text-accent inline-flex items-center justify-center">
                  <tile.icon className="size-4" aria-hidden />
                </span>
                <span className="text-sm font-medium">{tile.label}</span>
              </button>
            ))}
          </div>
        </section>

        {recent.length > 0 && !query.trim() && (
          <section className="flex flex-col gap-2">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted">{t("sidebar.recent")}</h2>
            <ul className="bg-surface border border-line rounded-card p-1 divide-y divide-line/60 flex flex-col">
              {recent.map((h) => hostButton(h, false))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
