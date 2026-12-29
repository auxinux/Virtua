import React from "react";
import { NavLink } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useAuth } from "../../utils/useAuth";
import { useInventory } from "../../utils/useInventory";

/** Switches between the three machine lists. */
export function MachineTabs() {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const inventory = useInventory();
  const sections = capabilities?.sections;
  const tabs = [
    sections?.vms && { to: "/vms", label: t("nav.vmsShort"), count: inventory.vms.length },
    sections?.lxc && { to: "/lxc", label: "LXC", count: inventory.lxc.length },
    sections?.docker && { to: "/docker", label: "Docker", count: inventory.docker.length },
  ].filter((tab): tab is { to: string; label: string; count: number } => !!tab);
  if (tabs.length < 2) return null;
  return (
    <div className="segmented w-full sm:w-fit">
      {tabs.map((tab) => (
        <NavLink key={tab.to} to={tab.to} end className={({ isActive }) => `!px-4 ${isActive ? "segmented-on" : ""}`}>
          {tab.label}<span className="tabular-nums opacity-60">{tab.count}</span>
        </NavLink>
      ))}
    </div>
  );
}
