import { useState, type ReactNode } from "react";
import { RoutingView } from "../components/RoutingView";
import { SyncSettings } from "../components/SyncSettings";
import { t, type MessageKey } from "../i18n";
import { SECTION_LABEL, type SettingsSection } from "../state/sessions";
import { focusRing } from "../ui/Button";
import { Input } from "../ui/Field";
import {
  AIIcon,
  ApprovalIcon,
  ArchiveIcon,
  CommandIcon,
  InfoIcon,
  KeyboardIcon,
  KeyIcon,
  LogsIcon,
  QuickCommandsIcon,
  SearchIcon,
  SettingsIcon,
  SyncIcon,
  TerminalIcon,
  ThemeIcon,
  TunnelIcon,
  VpnIcon,
  type Icon,
} from "../ui/icons";
import { About } from "./settings/About";
import { AI } from "./settings/AI";
import { Appearance } from "./settings/Appearance";
import { Backup } from "./settings/Backup";
import { General } from "./settings/General";
import { Keyboard } from "./settings/Keyboard";
import { Keys } from "./settings/Keys";
import { Logging } from "./settings/Logging";
import { MCP } from "./settings/MCP";
import { Proxies } from "./settings/Proxies";
import { Vpns } from "./settings/Vpns";
import { Security } from "./settings/Security";
import { Skills } from "./settings/Skills";
import { Terminal } from "./settings/Terminal";

/** Each category's body. */
const BODY: Record<SettingsSection, () => ReactNode> = {
  general: () => <General />,
  appearance: () => <Appearance />,
  terminal: () => <Terminal />,
  keyboard: () => <Keyboard />,
  security: () => <Security />,
  keys: () => <Keys />,
  proxies: () => <Proxies />,
  vpns: () => (
    <>
      <Vpns />
      <RoutingView />
    </>
  ),
  ai: () => <AI />,
  sync: () => <SyncSettings />,
  backup: () => <Backup />,
  about: () => <About />,
  logging: () => <Logging />,
  skills: () => <Skills />,
  mcp: () => <MCP />,
};

const SECTION_ICON: Record<SettingsSection, Icon> = {
  general: SettingsIcon,
  appearance: ThemeIcon,
  terminal: TerminalIcon,
  keyboard: KeyboardIcon,
  security: ApprovalIcon,
  keys: KeyIcon,
  proxies: TunnelIcon,
  vpns: VpnIcon,
  ai: AIIcon,
  skills: QuickCommandsIcon,
  mcp: CommandIcon,
  sync: SyncIcon,
  backup: ArchiveIcon,
  logging: LogsIcon,
  about: InfoIcon,
};

const GROUPS: { label: MessageKey; sections: SettingsSection[] }[] = [
  { label: "settings.group.workspace", sections: ["general", "appearance", "terminal", "keyboard"] },
  { label: "settings.group.connections", sections: ["security", "keys", "proxies", "vpns"] },
  { label: "settings.group.ai", sections: ["ai", "skills", "mcp"] },
  { label: "settings.group.system", sections: ["sync", "backup", "logging", "about"] },
];

/** The Settings tab: every setting, grouped by purpose with quick filtering (R74). */
export function SettingsView({ section, onSection }: { section: SettingsSection; onSection: (s: SettingsSection) => void }) {
  const [filter, setFilter] = useState("");
  const q = filter.trim().toLowerCase();

  return (
    <div className="flex-1 min-h-0 flex">
      <nav aria-label={t("settings.title")} className="w-60 shrink-0 bg-surface border-r border-line p-3 flex flex-col gap-3 overflow-auto">
        <div className="px-1 flex flex-col gap-2">
          <h1 className="text-base font-semibold">{t("settings.title")}</h1>
          <div className="relative">
            <SearchIcon className="size-3.5 text-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden />
            <Input
              type="search"
              aria-label={t("settings.search")}
              placeholder={t("settings.search")}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="w-full !h-8 pl-8 text-xs"
            />
          </div>
        </div>
        {GROUPS.map((g) => {
          const items = g.sections.filter((s) => !q || t(SECTION_LABEL[s]).toLowerCase().includes(q));
          if (items.length === 0) return null;
          return (
            <div key={g.label} className="flex flex-col gap-0.5">
              <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted">{t(g.label)}</div>
              {items.map((s) => {
                const Icon = SECTION_ICON[s];
                const active = s === section;
                return (
                  <button
                    key={s}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => onSection(s)}
                    className={
                      `flex items-center gap-2.5 text-left px-2.5 py-1.5 rounded-control text-sm transition-colors ${focusRing} ` +
                      (active ? "bg-active text-fg font-medium" : "text-muted hover:text-fg hover:bg-hover")
                    }
                  >
                    <Icon className={`size-4 shrink-0 ${active ? "text-accent" : "text-muted"}`} aria-hidden />
                    <span className="truncate">{t(SECTION_LABEL[s])}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>
      <div className="flex-1 min-w-0 overflow-auto bg-ground">
        <div className="max-w-3xl px-8 py-6 flex flex-col gap-6">
          <div className="flex items-center gap-2.5 pb-3 border-b border-line">
            {(() => {
              const Icon = SECTION_ICON[section];
              return <Icon className="size-5 text-accent shrink-0" aria-hidden />;
            })()}
            <h2 className="text-lg font-semibold">{t(SECTION_LABEL[section])}</h2>
          </div>
          {/* Keyed, so a category's unsaved fields do not leak into the next. */}
          <div key={section} className="flex flex-col gap-8">
            {BODY[section]()}
          </div>
        </div>
      </div>
    </div>
  );
}
