import type { AppError, AwsDatabase, AwsInstance, AwsInstanceAction, Host } from "../../api";

/** Whether a row matches the tab's filter: any of its text fields contains
 *  the filter, ignoring case. A blank filter matches every row. */
export function matches(row: object, filter: string): boolean {
  const f = filter.trim().toLowerCase();
  if (!f) return true;
  return Object.values(row).some((v) => typeof v === "string" && v.toLowerCase().includes(f));
}

/** What an instance in a state offers. Only a running instance has a shell,
 *  stop and reboot, and only a stopped one starts; an instance changing
 *  state offers nothing until the list is refreshed. */
export function instanceActions(state: string): ("shell" | AwsInstanceAction)[] {
  if (state === "running") return ["shell", "stop", "reboot"];
  if (state === "stopped") return ["start"];
  return [];
}

/** The profile to sign in when an error is an expired or missing AWS SSO
 *  sign-in, else "". */
export const signInNeeded = (e: AppError): string => (e.code === "AWSSignIn" ? e.details?.profile ?? "" : "");

/** A host to open in the host editor for an instance: SSH on its public
 *  address (else its private one), or RDP for a Windows instance. Nothing
 *  is saved until the user saves the form. */
export function instanceDraft(i: AwsInstance): Partial<Host> {
  const base = { alias: i.name || i.id, hostname: i.publicIp || i.privateIp };
  return i.platform === "windows"
    ? { kind: "rdp", ...base, rdpPort: 3389, tags: ["aws"] }
    : { kind: "ssh", ...base, port: 22, tags: ["aws"] };
}

/** The cluster members whose writer endpoint AWS did not return, by name,
 *  so the tab can say they save on their own address; "" when none. */
export const missingClusterEndpoints = (dbs: AwsDatabase[]): string =>
  dbs
    .filter((d) => d.noClusterEndpoint)
    .map((d) => d.id)
    .join(", ");

/** A database host for an RDS instance, of the kind Go chose, on the
 *  address Go chose (an Aurora member's cluster writer endpoint); null when
 *  Hostbay has no kind that opens its engine. */
export function databaseDraft(d: AwsDatabase): Partial<Host> | null {
  if (!d.kind) return null;
  return {
    kind: d.kind as Host["kind"],
    alias: d.id,
    hostname: d.saveHost,
    port: d.port,
    user: d.user,
    ...(d.dbName ? { database: d.dbName } : {}),
    tags: ["aws"],
  };
}

/** The profile and region the tab is on, and whether the user clicked
 *  Connect for them. Nothing calls AWS while connected is false. */
export type AwsScope = { profile: string; region: string; connected: boolean };

export type AwsScopeEvent =
  | { type: "profile"; profile: string; region: string }
  | { type: "region"; region: string }
  | { type: "connect" }
  | { type: "disconnect" };

/** The tab's scope after an event. Choosing a profile or a region always
 *  disconnects, so the tab never calls AWS for a choice the user has not
 *  confirmed with Connect; Connect needs both chosen. */
export function rescope(s: AwsScope, e: AwsScopeEvent): AwsScope {
  switch (e.type) {
    case "profile":
      return { profile: e.profile, region: e.region, connected: false };
    case "region":
      return { ...s, region: e.region, connected: false };
    case "connect":
      return { ...s, connected: !!s.profile && !!s.region };
    case "disconnect":
      return { ...s, connected: false };
  }
}

/** Friendly tab title for an AWS tab, so multiple open tabs stay easy to tell apart. */
export function awsTabTitle(scope: AwsScope, fallback = "AWS"): string {
  if (!scope.profile) return fallback;
  if (scope.connected && scope.region) return `${scope.profile} (${scope.region})`;
  return `${fallback} · ${scope.profile}`;
}

/** Extracts a concise principal label from an IAM/STS ARN for display. */
export function shortArnLabel(arn: string): string {
  const parts = arn.split(":");
  const resource = parts.slice(5).join(":");
  if (!resource) return arn;
  const segments = resource.split("/");
  return segments.length > 1 ? segments.slice(1).join("/") : resource;
}

/** Visual tone for an EC2 or RDS state badge. */
export function stateTone(state: string): "success" | "warning" | "muted" {
  const s = state.toLowerCase();
  if (s === "running" || s === "available") return "success";
  if (s === "pending" || s === "stopping" || s === "shutting-down" || s === "rebooting" || s === "starting" || s === "modifying" || s === "backing-up") {
    return "warning";
  }
  return "muted";
}
