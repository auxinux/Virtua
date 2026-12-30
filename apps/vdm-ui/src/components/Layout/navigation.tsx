import type { ComponentType, ReactNode } from "react";
import {
  Archive, Box, ClipboardList, Database, Disc3, FileCode2, HardDrive, Layers, LayoutDashboard, Monitor, ScrollText, Server, Settings,
} from "lucide-react";
import { tr } from "@/lib/i18n";
import type { GuestKind } from "@/lib/guestActions";
import { KindIcon } from "@/components/ui/guest";

export interface NavEntry {
  to: string;
  label: string;
  icon: ReactNode;
  /** Active on this exact path only (its children have their own entry). */
  end?: boolean;
}
export interface NavGroup { id: "overview" | "nodes" | "machines" | "storage" | "admin"; label: string; entries: NavEntry[] }

const icon = (Icon: ComponentType<{ className?: string }>) => <Icon className="h-4 w-4" />;

/** The whole navigation, by task: the sidebar, its collapsed rail and the search all read this list. */
export const NAVIGATION: NavGroup[] = [
  {
    id: "overview", label: tr("Overview"), entries: [
      { to: "/dashboard", label: tr("Dashboard"), icon: icon(LayoutDashboard) },
      { to: "/tasks", label: tr("Tasks"), icon: icon(ClipboardList) },
    ],
  },
  {
    id: "nodes", label: tr("Nodes"), entries: [
      { to: "/nodes", label: tr("All nodes"), icon: icon(Server), end: true },
    ],
  },
  {
    id: "machines", label: tr("Machines"), entries: [
      { to: "/inventory", label: tr("All machines"), icon: icon(Monitor), end: true },
      { to: "/docker/compose", label: tr("Compose projects"), icon: icon(FileCode2) },
      { to: "/docker/volumes", label: tr("Docker volumes"), icon: icon(Box) },
    ],
  },
  {
    id: "storage", label: tr("Storage"), entries: [
      { to: "/storage", label: tr("Shared storage"), icon: icon(Database), end: true },
      { to: "/local-storage", label: tr("Node disks"), icon: icon(HardDrive), end: true },
      { to: "/isos", label: tr("ISO and templates"), icon: icon(Disc3) },
      { to: "/backups", label: tr("Backups"), icon: icon(Archive) },
    ],
  },
  {
    id: "admin", label: tr("Administration"), entries: [
      { to: "/logs", label: tr("Logs"), icon: icon(ScrollText) },
      { to: "/settings", label: tr("Settings"), icon: icon(Settings) },
    ],
  },
];

export const CREATIONS: Array<{ kind: GuestKind; label: string; icon: ReactNode }> = [
  { kind: "vm", label: tr("Virtual machine"), icon: <KindIcon kind="vm" /> },
  { kind: "lxc", label: tr("LXC container"), icon: <KindIcon kind="lxc" /> },
  { kind: "docker", label: tr("Docker container"), icon: <KindIcon kind="docker" /> },
];

export const VOLUME_ICON = <Layers className="h-3.5 w-3.5 shrink-0 opacity-60" />;
