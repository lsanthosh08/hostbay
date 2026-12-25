import { Browser } from "@wailsio/runtime";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import * as api from "../../api";
import type { AppError, AwsDatabase, AwsIdentity, AwsInstance, AwsInstanceAction, AwsProfile, AwsSecret, AwsTools } from "../../api";
import { t } from "../../i18n";
import { useSessions } from "../../state/sessions";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { Input } from "../../ui/Field";
import { AddIcon, AwsIcon, CloseIcon, CloneIcon, RefreshIcon, TerminalIcon } from "../../ui/icons";
import { Spinner } from "../../ui/kit";
import { usePrompt } from "../../ui/prompt";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Select } from "../../ui/Select";
import { StatusDot } from "../../ui/StatusDot";
import { useToast } from "../../ui/toast";
import { useHostManager } from "../../components/HostManager";
import { ProfilesDialog } from "./ProfilesDialog";
import { SecretsView } from "./SecretsView";
import {
  awsTabTitle,
  databaseDraft,
  instanceActions,
  instanceDraft,
  matches,
  missingClusterEndpoints,
  rescope,
  shortArnLabel,
  signInNeeded,
  stateTone,
} from "./aws";

const CLI_INSTALL = "https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html";
const PLUGIN_INSTALL = "https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html";

const ACTION_LABEL = { start: "aws.start", stop: "aws.stop", reboot: "aws.reboot" } as const;
const KIND_LABEL = { sso: "aws.kindSso", keys: "aws.kindKeys", other: "aws.kindOther" } as const;

const th = "text-left text-xs font-medium uppercase tracking-wide px-3 py-2.5 text-muted bg-raised/60 sticky top-0 z-10 border-b border-line";
const td = "px-3 py-2.5 border-b border-line/70 align-top";

function StateBadge({ state }: { state: string }) {
  const tone = stateTone(state);
  const dot = tone === "success" ? "bg-success" : tone === "warning" ? "bg-warning animate-pulse" : "bg-muted/50";
  const pill =
    tone === "success"
      ? "bg-success/10 text-success border-success/25"
      : tone === "warning"
        ? "bg-warning/10 text-warning border-warning/25"
        : "bg-raised text-muted border-line";
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium border capitalize whitespace-nowrap ${pill}`}>
      <span className={`size-1.5 rounded-full ${dot}`} aria-hidden />
      {state}
    </span>
  );
}

/**
 * An AWS tab: each open AWS tab keeps its own profile, region, and resource
 * view so multiple accounts or regions can stay open side-by-side. Credentials
 * stay in Go; nothing calls AWS until the user clicks Connect.
 */
export function AwsTab({ sessionId, visible = true }: { sessionId?: string; visible?: boolean }) {
  const { openAws, openAwsTerm, renameSession } = useSessions();
  const { newHostFrom } = useHostManager();
  const { confirm } = usePrompt();
  const { push } = useToast();
  const [profiles, setProfiles] = useState<AwsProfile[] | null>(null);
  const [tools, setTools] = useState<AwsTools>({ cli: true, plugin: true });
  const [scope, scopeTo] = useReducer(rescope, { profile: "", region: "", connected: false });
  const { profile, region, connected } = scope;
  const [regions, setRegions] = useState<api.AwsRegionList>({ regions: [], checked: true });
  const [identity, setIdentity] = useState<AwsIdentity | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [view, setView] = useState<"ec2" | "rds" | "secrets">("ec2");
  const [filter, setFilter] = useState("");
  const [ec2Sort, setEc2Sort] = useState<{ key: "name" | "state" | "type"; asc: boolean }>({ key: "name", asc: true });
  const [instances, setInstances] = useState<AwsInstance[]>([]);
  const [databases, setDatabases] = useState<AwsDatabase[]>([]);
  const [secrets, setSecrets] = useState<AwsSecret[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [managing, setManaging] = useState(false);
  const seq = useRef(0);

  // Reflect the tab's profile and region in the tab bar so multiple AWS tabs
  // are easy to tell apart.
  useEffect(() => {
    if (!sessionId) return;
    renameSession(sessionId, awsTabTitle(scope, t("aws.title")));
  }, [sessionId, scope, renameSession]);

  // Reads only the files on this computer: no AWS call until Connect.
  useEffect(() => {
    api.awsTools().then(setTools, () => {});
    api.awsKnownRegions().then((rs) => setRegions({ regions: rs, checked: true }), () => {});
    loadProfiles("");
  }, []);

  const loadProfiles = (keep: string) =>
    api.awsProfiles().then(
      (ps) => {
        setProfiles(ps);
        const p = ps.find((x) => x.name === keep) ?? ps[0];
        if (!p) scopeTo({ type: "profile", profile: "", region: "" });
        else if (p.name !== keep) pick(p);
      },
      (e) => {
        setProfiles([]);
        setError(api.errorInfo(e));
      }
    );

  // Disconnected: clear rows, account, error, and cancel any in-flight load.
  useEffect(() => {
    if (connected) return;
    seq.current++;
    setLoading(false);
    setError(null);
    setIdentity(null);
    setInstances([]);
    setDatabases([]);
    setSecrets([]);
  }, [profile, region, connected]);

  const pick = (p: AwsProfile) => scopeTo({ type: "profile", profile: p.name, region: p.region || "us-east-1" });

  const pickAndConnect = (p: AwsProfile) => {
    pick(p);
    scopeTo({ type: "connect" });
  };

  const load = useCallback(async () => {
    if (!connected || !profile || !region) return;
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const id = await api.awsAccount(profile, region);
      if (mine !== seq.current) return;
      setIdentity(id);
      const [rs, is, dbs, ss] = await Promise.all([
        api.awsRegions(profile, region),
        view === "ec2" ? api.awsInstances(profile, region) : Promise.resolve(null),
        view === "rds" ? api.awsDatabases(profile, region) : Promise.resolve(null),
        view === "secrets" ? api.awsSecrets(profile, region) : Promise.resolve(null),
      ]);
      if (mine !== seq.current) return;
      setRegions(rs);
      if (is) setInstances(is);
      if (dbs) setDatabases(dbs);
      if (ss) setSecrets(ss);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(api.errorInfo(e));
      setInstances([]);
      setDatabases([]);
      setSecrets([]);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [profile, region, view, connected]);

  useEffect(() => {
    load();
  }, [load]);

  const latestLoad = useRef(load);
  latestLoad.current = load;

  const copyValue = (label: string, value: string) => {
    navigator.clipboard.writeText(value).then(
      () => push("success", t("aws.copied", { label })),
      () => {}
    );
  };

  const signIn = error ? signInNeeded(error) : "";
  const noClusterEndpoint = view === "rds" ? missingClusterEndpoints(databases) : "";
  const regionChoices = [...new Set([region, ...regions.regions].filter(Boolean))].sort();

  const act = async (i: AwsInstance, action: AwsInstanceAction) => {
    const ok = await confirm(
      t("aws.confirmAction", {
        action: t(ACTION_LABEL[action]),
        instance: i.id,
        name: i.name || i.id,
        account: identity?.account ?? "",
        region,
      }),
      { confirmLabel: t(ACTION_LABEL[action]) }
    );
    if (!ok) return;
    setBusy(i.id);
    try {
      await api.awsInstanceAction(profile, region, i.id, action);
      push("success", t("aws.done"));
      await latestLoad.current();
    } catch (e) {
      push("error", api.errorInfo(e).message);
    } finally {
      setBusy("");
    }
  };

  const dialog = managing && (
    <ProfilesDialog
      profiles={profiles ?? []}
      onChanged={(name) => {
        if (name === profile) scopeTo({ type: "disconnect" });
        loadProfiles(profile);
      }}
      onSignedOut={() => scopeTo({ type: "disconnect" })}
      onClose={() => setManaging(false)}
    />
  );

  if (profiles && profiles.length === 0) {
    return (
      <div className="flex flex-col flex-1 h-full min-h-0 overflow-auto">
        <EmptyState
          icon={AwsIcon}
          title={t("aws.noProfiles")}
          actions={
            <Button variant="primary" onClick={() => setManaging(true)}>
              {t("aws.newProfile")}
            </Button>
          }
        >
          {error ? error.message : t("aws.noProfilesBody")}
        </EmptyState>
        {dialog}
      </div>
    );
  }

  const shownInstances = [...instances.filter((i) => matches(i, filter))].sort((a, b) => {
    const dir = ec2Sort.asc ? 1 : -1;
    const va = ec2Sort.key === "name" ? a.name || a.id : ec2Sort.key === "state" ? a.state : a.type;
    const vb = ec2Sort.key === "name" ? b.name || b.id : ec2Sort.key === "state" ? b.state : b.type;
    return va.localeCompare(vb) * dir;
  });
  const toggleEc2Sort = (key: "name" | "state" | "type") =>
    setEc2Sort((s) => (s.key === key ? { key, asc: !s.asc } : { key, asc: true }));
  const shownDatabases = databases.filter((d) => matches(d, filter));
  const shownSecrets = secrets.filter((x) => matches(x, filter));
  const all = { ec2: instances.length, rds: databases.length, secrets: secrets.length };
  const shown = { ec2: shownInstances.length, rds: shownDatabases.length, secrets: shownSecrets.length };

  const runningCount = instances.filter((i) => i.state === "running").length;
  const stoppedCount = instances.filter((i) => i.state === "stopped").length;
  const otherCount = instances.length - runningCount - stoppedCount;

  const viewLabel = (label: string, count: number) =>
    connected && count > 0 ? `${label} (${count})` : label;

  return (
    <div className="flex flex-col flex-1 h-full min-h-0">
      {/* Header bar: AWS identity, profile/region pickers, connect & new-tab */}
      <div className="flex flex-col gap-2 px-4 py-3 border-b border-line bg-raised/30">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 mr-1">
            <AwsIcon className="size-5 shrink-0" aria-hidden />
            <span className="font-semibold text-sm">{t("aws.title")}</span>
            <span className="inline-flex items-center gap-1.5 text-xs text-muted px-2 py-0.5 rounded-full border border-line bg-field/60">
              <StatusDot status={loading ? "connecting" : error ? "error" : connected ? "live" : undefined} />
              {connected ? t("aws.statusConnected") : t("aws.statusDisconnected")}
            </span>
          </div>
          {identity && (
            <button
              type="button"
              title={identity.arn}
              onClick={() => copyValue(t("aws.title"), identity.account)}
              className="text-xs font-mono text-muted hover:text-fg px-2 py-0.5 rounded-control border border-line bg-field/40 allow-select transition-colors"
            >
              {identity.account} · {shortArnLabel(identity.arn)}
            </button>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setManaging(true)}>
              {t("aws.profiles")}
            </Button>
            <Button size="sm" variant="ghost" icon={AddIcon} onClick={openAws} title={t("aws.newTab")}>
              {t("aws.newTab")}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label={t("aws.profile")}
            value={profile}
            className="min-w-40"
            onChange={(e) => {
              const p = profiles?.find((x) => x.name === e.target.value);
              if (p) pick(p);
            }}
          >
            {(profiles ?? []).map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label={t("aws.region")}
            value={region}
            className="min-w-36 font-mono text-xs"
            onChange={(e) => scopeTo({ type: "region", region: e.target.value })}
          >
            {regionChoices.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </Select>
          {connected ? (
            <>
              <Button size="sm" icon={RefreshIcon} onClick={() => load()} disabled={loading}>
                {t("aws.refresh")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => scopeTo({ type: "disconnect" })}>
                {t("aws.disconnect")}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" onClick={() => scopeTo({ type: "connect" })} disabled={!profile || !region}>
              {t("aws.connect")}
            </Button>
          )}
          {connected && (
            <>
              <div className="w-px h-5 bg-line mx-1 hidden sm:block" aria-hidden />
              <SegmentedControl
                label={t("aws.resources")}
                value={view}
                onChange={setView}
                options={[
                  { value: "ec2", label: viewLabel(t("aws.ec2"), instances.length) },
                  { value: "rds", label: viewLabel(t("aws.rds"), databases.length) },
                  { value: "secrets", label: viewLabel(t("aws.secrets"), secrets.length) },
                ]}
              />
              <div className="relative flex items-center ml-auto">
                <Input
                  placeholder={view === "secrets" ? t("aws.searchSecrets") : t("aws.filter")}
                  aria-label={t("aws.filter")}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  className="w-48 pr-7"
                />
                {filter && (
                  <button
                    type="button"
                    aria-label={t("aws.clearFilter")}
                    onClick={() => setFilter("")}
                    className="absolute right-2 text-muted hover:text-fg"
                  >
                    <CloseIcon className="size-3.5" aria-hidden />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Status & warning banners */}
      {(loading || error || signIn || !regions.checked || noClusterEndpoint || !tools.cli || (tools.cli && !tools.plugin && view === "ec2")) && (
        <div role="status" aria-live="polite" className="flex flex-col gap-1.5 px-4 py-2 border-b border-line/70 text-xs">
          {loading && (
            <div className="flex items-center gap-2 text-muted">
              <Spinner />
              <span>{t("status.connecting")}</span>
            </div>
          )}
          {error && (
            <div className="flex flex-wrap items-center gap-2 rounded-control border border-danger/30 bg-danger/10 px-3 py-2">
              <span className="text-danger allow-select break-words flex-1">{error.message}</span>
              {error.details?.expiresAt && (
                <span className="text-muted">{t("aws.expiredAt", { time: new Date(error.details.expiresAt).toLocaleString() })}</span>
              )}
              {signIn && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!tools.cli}
                  onClick={() => openAwsTerm(t("aws.signInTab", { profile: signIn }), { kind: "aws", action: "login", profile })}
                >
                  {t("aws.signIn")}
                </Button>
              )}
            </div>
          )}
          {!regions.checked && <span className="text-muted">{t("aws.regionsUnchecked")}</span>}
          {noClusterEndpoint && (
            <div className="rounded-control border border-warning/30 bg-warning/10 px-3 py-1.5 text-warning">
              {t("aws.noClusterEndpoint", { names: noClusterEndpoint })}
            </div>
          )}
          {!tools.cli && (
            <div className="rounded-control border border-warning/30 bg-warning/10 px-3 py-1.5 text-warning">
              {t("aws.cliMissing")}{" "}
              <button className="underline font-medium" onClick={() => Browser.OpenURL(CLI_INSTALL)}>
                {t("aws.install")}
              </button>
            </div>
          )}
          {tools.cli && !tools.plugin && view === "ec2" && (
            <div className="rounded-control border border-warning/30 bg-warning/10 px-3 py-1.5 text-warning">
              {t("aws.pluginMissing")}{" "}
              <button className="underline font-medium" onClick={() => Browser.OpenURL(PLUGIN_INSTALL)}>
                {t("aws.install")}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main body */}
      <div className="flex-1 min-h-0 overflow-auto">
        {/* Friendly profile picker grid before connecting */}
        {!connected && profiles && (
          <div className="max-w-4xl mx-auto px-6 py-8 flex flex-col gap-5">
            <div className="flex items-start gap-3">
              <AwsIcon className="size-9 shrink-0 mt-0.5" aria-hidden />
              <div>
                <h2 className="text-base font-semibold">{t("aws.chooseProfileTitle")}</h2>
                <p className="text-sm text-muted mt-0.5">{t("aws.notConnected")}</p>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {profiles.map((p) => {
                const selected = p.name === profile;
                return (
                  <div
                    key={p.name}
                    className={`rounded-card border p-3.5 flex flex-col gap-3 transition-colors ${
                      selected ? "border-primary bg-primary/5" : "border-line bg-field/40 hover:bg-hover/50"
                    }`}
                  >
                    <button type="button" onClick={() => pick(p)} className="text-left flex flex-col gap-1.5 min-w-0">
                      <span className="font-medium text-sm truncate allow-select">{p.name}</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border border-line bg-raised text-muted">
                          {t(KIND_LABEL[p.kind as keyof typeof KIND_LABEL] ?? "aws.kindOther")}
                        </span>
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-mono text-muted border border-line">
                          {p.region || "us-east-1"}
                        </span>
                      </div>
                    </button>
                    <Button size="sm" variant={selected ? "primary" : "default"} onClick={() => pickAndConnect(p)}>
                      {t("aws.connectProfile")}
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {connected && !error && !loading && view === "ec2" && instances.length === 0 && <EmptyState>{t("aws.noInstances", { region })}</EmptyState>}
        {connected && !error && !loading && view === "rds" && databases.length === 0 && <EmptyState>{t("aws.noDatabases", { region })}</EmptyState>}
        {connected && !error && !loading && view === "secrets" && secrets.length === 0 && <EmptyState>{t("aws.noSecrets", { region })}</EmptyState>}
        {filter.trim() && all[view] > 0 && shown[view] === 0 && (
          <p className="text-sm text-muted p-6">{t("aws.noMatch")}</p>
        )}

        {/* EC2 Summary strip + table */}
        {connected && view === "ec2" && instances.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-line/60 text-xs text-muted">
            <span className="px-2 py-0.5 rounded-full border border-line bg-field/40 font-medium text-fg">{t("aws.totalCount", { n: instances.length })}</span>
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border border-success/25 bg-success/10 text-success">
              <span className="size-1.5 rounded-full bg-success" aria-hidden />
              {t("aws.runningCount", { n: runningCount })}
            </span>
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border border-line bg-raised">
              <span className="size-1.5 rounded-full bg-muted/50" aria-hidden />
              {t("aws.stoppedCount", { n: stoppedCount })}
            </span>
            {otherCount > 0 && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border border-warning/25 bg-warning/10 text-warning">
                <span className="size-1.5 rounded-full bg-warning" aria-hidden />
                {t("aws.otherCount", { n: otherCount })}
              </span>
            )}
          </div>
        )}

        {view === "ec2" && shownInstances.length > 0 && (
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={th}>
                  <button type="button" className="uppercase hover:text-fg" onClick={() => toggleEc2Sort("name")}>
                    {t("aws.name")} {ec2Sort.key === "name" ? (ec2Sort.asc ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th className={th}>
                  <button type="button" className="uppercase hover:text-fg" onClick={() => toggleEc2Sort("state")}>
                    {t("aws.state")} {ec2Sort.key === "state" ? (ec2Sort.asc ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th className={th}>
                  <button type="button" className="uppercase hover:text-fg" onClick={() => toggleEc2Sort("type")}>
                    {t("aws.type")} {ec2Sort.key === "type" ? (ec2Sort.asc ? "↑" : "↓") : ""}
                  </button>
                </th>
                <th className={th}>{t("aws.address")}</th>
                <th className={th}>{t("aws.keyPair")}</th>
                <th className={th}>{t("aws.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {shownInstances.map((i) => (
                <tr key={i.id} className="hover:bg-hover/40 transition-colors">
                  <td className={`${td} allow-select break-all`}>
                    <div className="font-medium">{i.name || i.id}</div>
                    <div className="flex items-center gap-1 mt-0.5">
                      <span className="text-xs text-muted font-mono">{i.id}</span>
                      <button
                        type="button"
                        aria-label={t("aws.copyItem", { label: i.id })}
                        title={t("aws.copyItem", { label: i.id })}
                        onClick={() => copyValue(i.id, i.id)}
                        className="text-muted hover:text-fg p-0.5 rounded"
                      >
                        <CloneIcon className="size-3" aria-hidden />
                      </button>
                    </div>
                  </td>
                  <td className={td}>
                    <StateBadge state={i.state} />
                  </td>
                  <td className={`${td} font-mono text-xs`}>{i.type}</td>
                  <td className={`${td} font-mono text-xs allow-select`}>
                    {i.publicIp && (
                      <div className="flex items-center gap-1">
                        <span>{i.publicIp}</span>
                        <button
                          type="button"
                          aria-label={t("aws.copyItem", { label: i.publicIp })}
                          title={t("aws.copyItem", { label: i.publicIp })}
                          onClick={() => copyValue(i.publicIp, i.publicIp)}
                          className="text-muted hover:text-fg p-0.5 rounded"
                        >
                          <CloneIcon className="size-3" aria-hidden />
                        </button>
                      </div>
                    )}
                    {i.privateIp && (
                      <div className="flex items-center gap-1 text-muted mt-0.5">
                        <span>{i.privateIp}</span>
                        <button
                          type="button"
                          aria-label={t("aws.copyItem", { label: i.privateIp })}
                          title={t("aws.copyItem", { label: i.privateIp })}
                          onClick={() => copyValue(i.privateIp, i.privateIp)}
                          className="text-muted hover:text-fg p-0.5 rounded"
                        >
                          <CloneIcon className="size-3" aria-hidden />
                        </button>
                      </div>
                    )}
                  </td>
                  <td className={`${td} text-xs text-muted`}>{i.keyName || "—"}</td>
                  <td className={td}>
                    <div className="flex flex-wrap gap-1.5">
                      {busy === i.id && <Spinner />}
                      {instanceActions(i.state).map((a) =>
                        a === "shell" ? (
                          <Button
                            key={a}
                            size="sm"
                            variant="primary"
                            icon={TerminalIcon}
                            disabled={!tools.cli || !!busy}
                            onClick={() =>
                              openAwsTerm(t("aws.shellTab", { name: i.name || i.id }), { kind: "aws", action: "shell", profile, region, instanceId: i.id })
                            }
                          >
                            {t("aws.shell")}
                          </Button>
                        ) : (
                          <Button key={a} size="sm" variant={a === "start" ? "primary" : "ghost"} disabled={!!busy} onClick={() => act(i, a)}>
                            {t(ACTION_LABEL[a])}
                          </Button>
                        )
                      )}
                      <Button size="sm" variant="ghost" onClick={() => newHostFrom(instanceDraft(i))}>
                        {t(i.platform === "windows" ? "aws.saveRdp" : "aws.saveSsh")}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {view === "rds" && shownDatabases.length > 0 && (
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={th}>{t("aws.name")}</th>
                <th className={th}>{t("aws.engine")}</th>
                <th className={th}>{t("aws.state")}</th>
                <th className={th}>{t("aws.endpoint")}</th>
                <th className={th}>{t("aws.user")}</th>
                <th className={th}>{t("aws.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {shownDatabases.map((d) => {
                const draft = databaseDraft(d);
                const endpoint = d.address ? `${d.address}:${d.port}` : "";
                return (
                  <tr key={d.id} className="hover:bg-hover/40 transition-colors">
                    <td className={`${td} font-medium allow-select break-all`}>{d.id}</td>
                    <td className={td}>
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-mono border border-line bg-raised text-muted">
                        {d.engine}
                      </span>
                    </td>
                    <td className={td}>
                      <StateBadge state={d.status} />
                    </td>
                    <td className={`${td} font-mono text-xs allow-select break-all`}>
                      {endpoint ? (
                        <div className="flex items-center gap-1">
                          <span>{endpoint}</span>
                          <button
                            type="button"
                            aria-label={t("aws.copyItem", { label: endpoint })}
                            title={t("aws.copyItem", { label: endpoint })}
                            onClick={() => copyValue(endpoint, endpoint)}
                            className="text-muted hover:text-fg p-0.5 rounded shrink-0"
                          >
                            <CloneIcon className="size-3" aria-hidden />
                          </button>
                        </div>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className={`${td} text-xs text-muted`}>{d.user || "—"}</td>
                    <td className={td}>
                      {draft && (
                        <Button size="sm" variant="default" onClick={() => newHostFrom(draft)}>
                          {t("aws.saveDb")}
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {connected && view === "secrets" && identity && (
          <SecretsView
            secrets={shownSecrets}
            profile={profile}
            region={region}
            account={identity.account}
            visible={visible}
            onChanged={() => latestLoad.current()}
          />
        )}
      </div>
      {dialog}
    </div>
  );
}
