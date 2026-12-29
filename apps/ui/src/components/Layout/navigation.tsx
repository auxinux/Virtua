import React from "react";
import type { TFunction } from "i18next";
import {
  Activity, AlertTriangle, Archive, Box, Boxes, Container, Copy, Database, Disc3, FileCode2, HardDrive, HeartPulse,
  LayoutDashboard, Monitor, Network, ScrollText, Settings, Shield, Terminal, Users, Zap,
} from "lucide-react";
import type { AuthCapabilities } from "../../utils/useAuth";

export interface NavEntry {
  to: string;
  label: string;
  icon: React.ReactNode;
  /** Active on this exact path only (its children have their own entry). */
  end?: boolean;
}

export type NavGroupId = "overview" | "machines" | "storage" | "network" | "admin";

export interface NavGroup {
  id: NavGroupId;
  label: string;
  icon: React.ReactNode;
  entries: NavEntry[];
}

const icon = (Icon: React.ComponentType<{ className?: string }>) => <Icon className="h-4 w-4" />;

/**
 * The whole navigation, by task: what the account can reach, once. The
 * sidebar, its collapsed rail and the search palette all read this list.
 */
export function buildNavigation(
  t: TFunction,
  sections: AuthCapabilities["sections"] | undefined,
  { isAdmin, isSimpleMode }: { isAdmin: boolean; isSimpleMode: boolean },
): NavGroup[] {
  if (!sections) return [];
  const pick = (...entries: Array<NavEntry | false>) => entries.filter((entry): entry is NavEntry => !!entry);
  const expert = !isSimpleMode;

  const groups: NavGroup[] = [
    {
      id: "overview",
      label: t("nav.overview"),
      icon: icon(LayoutDashboard),
      entries: pick(
        sections.dashboard && { to: "/dashboard", label: t("nav.dashboard"), icon: icon(LayoutDashboard) },
        expert && sections.health && { to: "/health", label: t("nav.health"), icon: icon(HeartPulse) },
        expert && sections.hostShell && { to: "/host/shell", label: t("nav.hostShell"), icon: icon(Terminal) },
      ),
    },
    {
      id: "machines",
      label: t("nav.machines"),
      icon: icon(Monitor),
      entries: pick(
        sections.vms && { to: "/vms", label: t("nav.vms"), icon: icon(Monitor), end: true },
        sections.lxc && { to: "/lxc", label: t("nav.lxc"), icon: icon(Container), end: true },
        sections.docker && { to: "/docker", label: t("nav.docker"), icon: icon(Boxes), end: true },
      ),
    },
    {
      id: "storage",
      label: t("nav.storage"),
      icon: icon(Database),
      entries: expert ? pick(
        sections.storageOverview && { to: "/storage", label: t("nav.storageOverview"), icon: icon(HardDrive), end: true },
        sections.isoLibrary && { to: "/storage/isos", label: t("nav.isos"), icon: icon(Disc3) },
        isAdmin && { to: "/templates", label: t("nav.templates", "Templates"), icon: icon(Copy) },
        sections.backups && { to: "/storage/backups", label: t("nav.backups"), icon: icon(Archive) },
      ) : [],
    },
    {
      id: "network",
      label: t("nav.network"),
      icon: icon(Network),
      entries: expert ? pick(
        sections.network && { to: "/network", label: t("nav.networkOverview"), icon: icon(Network), end: true },
        sections.firewall && { to: "/network/firewall", label: t("nav.firewall"), icon: icon(Shield) },
      ) : [],
    },
    {
      id: "admin",
      label: t("nav.administration"),
      icon: icon(Settings),
      entries: pick(
        expert && sections.users && { to: "/users", label: t("nav.users"), icon: icon(Users) },
        expert && sections.audit && { to: "/audit", label: t("nav.audit"), icon: icon(ScrollText) },
        sections.crashes && { to: "/crashes", label: t("nav.crashes"), icon: icon(AlertTriangle) },
        expert && sections.settings && { to: "/settings", label: t("nav.settings"), icon: icon(Settings) },
      ),
    },
  ];
  return groups.filter((group) => group.entries.length > 0);
}

/** Docker sub-pages, listed under the containers. */
export function dockerEntries(t: TFunction): NavEntry[] {
  return [
    { to: "/docker/compose", label: t("nav.dockerCompose", "Docker Compose"), icon: icon(FileCode2) },
    { to: "/docker/volumes", label: t("nav.dockerVolumes", "Docker Volumes"), icon: icon(Database) },
  ];
}

export function createEntries(t: TFunction, sections: AuthCapabilities["sections"] | undefined): NavEntry[] {
  if (!sections) return [];
  const entries: Array<NavEntry | false> = [
    sections.vmCreate && { to: "/vms/quick-create", label: t("quickCreate.title"), icon: icon(Zap) },
    sections.vmCreate && { to: "/vms/create", label: t("create.vm"), icon: icon(Monitor) },
    sections.lxcCreate && { to: "/lxc/create", label: t("create.lxc"), icon: icon(Container) },
    sections.dockerCreate && { to: "/docker/create", label: t("create.docker"), icon: icon(Box) },
    sections.createWizard && { to: "/create", label: t("create.wizard"), icon: icon(Activity) },
  ];
  return entries.filter((entry): entry is NavEntry => !!entry);
}
