import { hostKind, type Host } from "../api";
import type { Connection } from "../state/sessions";
import {
  BucketIcon,
  DatabaseFileIcon,
  DatabaseIcon,
  DockerIcon,
  DocumentStoreIcon,
  FilesIcon,
  FtpIcon,
  KeyValueIcon,
  KubernetesIcon,
  AwsIcon,
  MoshIcon,
  RemoteDesktopIcon,
  SearchIndexIcon,
  SerialIcon,
  SmbIcon,
  SpiceIcon,
  SshIcon,
  TcpIcon,
  TelnetIcon,
  TerminalIcon,
  VncIcon,
  WebDavIcon,
  type Icon,
} from "../ui/icons";

const BY_KIND = {
  ssh: SshIcon,
  rdp: RemoteDesktopIcon,
  vnc: VncIcon,
  spice: SpiceIcon,
  telnet: TelnetIcon,
  mosh: MoshIcon,
  tcp: TcpIcon,
  ftp: FtpIcon,
  smb: SmbIcon,
  webdav: WebDavIcon,
  s3: BucketIcon,
  postgres: DatabaseIcon,
  sqlite: DatabaseFileIcon,
  kubernetes: KubernetesIcon,
  redis: KeyValueIcon,
  mongodb: DocumentStoreIcon,
  elasticsearch: SearchIndexIcon,
  mysql: DatabaseIcon,
  mssql: DatabaseIcon,
  oracle: DatabaseIcon,
  rqlite: DatabaseIcon,
} as const;

/** The icon for a host's connection kind. */
export const hostIcon = (h: Host): Icon => BY_KIND[hostKind(h)];

/** The icon for a session: its host's kind, or a local shell or serial port. */
export const sessionIcon = (c: Connection): Icon =>
  c.term?.kind === "local" || c.term?.kind === "container" || c.term?.kind === "pod" || c.term?.kind === "aws"
    ? TerminalIcon
    : c.engine
      ? DockerIcon
      : c.aws
        ? AwsIcon
        : c.term?.kind === "serial"
          ? SerialIcon
          : c.files
            ? FilesIcon
            : c.x11
              ? VncIcon
              : hostIcon(c.host);

const KIND_LABELS: Record<keyof typeof BY_KIND, string> = {
  ssh: "SSH",
  rdp: "RDP",
  vnc: "VNC",
  spice: "SPICE",
  telnet: "Telnet",
  mosh: "Mosh",
  tcp: "TCP",
  ftp: "FTP",
  smb: "SMB",
  webdav: "WebDAV",
  s3: "S3",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
  kubernetes: "K8s",
  redis: "Redis",
  mongodb: "MongoDB",
  elasticsearch: "Elastic",
  mysql: "MySQL",
  mssql: "MSSQL",
  oracle: "Oracle",
  rqlite: "rqlite",
};

/** Short human-readable protocol badge label for a host. */
export const hostKindLabel = (h: Host): string => KIND_LABELS[hostKind(h)];

/** Clean, kind-aware address line for lists and tooltips (avoids empty user@ or wrong port). */
export function hostSubtitle(h: Host): string {
  const kind = hostKind(h);
  if (kind === "sqlite") return h.file ?? "";
  if (kind === "webdav" || kind === "kubernetes" || kind === "elasticsearch" || kind === "rqlite") return h.url ?? "";
  if (kind === "s3") return h.bucket ? `${h.bucket} @ ${h.url ?? ""}` : (h.url ?? "");
  const port = kind === "rdp" ? (h.rdpPort || 3389) : h.port;
  const hostPart = port ? `${h.hostname}:${port}` : h.hostname;
  return h.user ? `${h.user}@${hostPart}` : hostPart;
}
