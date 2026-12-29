import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Boxes, Container, CornerDownLeft, Monitor, Search, User, Info } from "lucide-react";
import { useAuth } from "../../utils/useAuth";
import { useInventory } from "../../utils/useInventory";
import { useSimpleMode } from "../../utils/useSimpleMode";
import { resourceLabel } from "../../utils/resourceLabel";
import { stateDotClass, stateLabelKey } from "../../utils/machineState";
import { buildNavigation, createEntries, dockerEntries } from "./navigation";

interface Hit { key: string; to: string; label: string; detail: string; icon: React.ReactNode; dot?: string; haystack: string }

const MAX_HITS = 40;
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Jump anywhere: machines (by name, label, IP), pages and creation forms. */
function PaletteDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { capabilities, isAdmin } = useAuth();
  const { isSimpleMode } = useSimpleMode();
  const inventory = useInventory();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const all = useMemo<Hit[]>(() => {
    const sections = capabilities?.sections;
    const machine = (key: string, to: string, label: string, name: string, state: string, kind: string, icon: React.ReactNode, ip?: string): Hit => ({
      key, to, label, icon, dot: stateDotClass(state),
      detail: [kind, t(stateLabelKey(state)), ip].filter(Boolean).join(" · "),
      haystack: fold([label, name, kind, ip].filter(Boolean).join(" ")),
    });
    const page = (entry: { to: string; label: string; icon: React.ReactNode }, detail: string): Hit => ({ key: `${detail}:${entry.to}`, ...entry, detail, haystack: fold(`${entry.label} ${detail}`) });
    return [
      ...inventory.vms.map((vm) => machine(`vm:${vm.name}`, `/vms/${encodeURIComponent(vm.name)}`, resourceLabel(vm), vm.name, vm.state, "VM", <Monitor className="h-4 w-4" />, (vm as { ipAddress?: string }).ipAddress)),
      ...inventory.lxc.map((ct) => machine(`lxc:${ct.name}`, `/lxc/${encodeURIComponent(ct.name)}`, resourceLabel(ct), ct.name, ct.state, "LXC", <Container className="h-4 w-4" />, ct.ipAddress)),
      ...inventory.docker.map((ct) => machine(`docker:${ct.id}`, `/docker/${ct.id}`, resourceLabel(ct, ct.id.slice(0, 12)), `${ct.name} ${ct.image}`, ct.state, "Docker", <Boxes className="h-4 w-4" />)),
      ...buildNavigation(t, sections, { isAdmin, isSimpleMode }).flatMap((group) => group.entries.map((entry) => page(entry, group.label))),
      ...(sections?.docker && !isSimpleMode ? dockerEntries(t).map((entry) => page(entry, t("nav.docker"))) : []),
      ...createEntries(t, sections).map((entry) => page(entry, t("action.create"))),
      page({ to: "/account", label: t("nav.account"), icon: <User className="h-4 w-4" /> }, t("topbar.userMenu")),
      page({ to: "/about", label: t("nav.about"), icon: <Info className="h-4 w-4" /> }, "Virtua"),
    ];
  }, [capabilities, inventory, isAdmin, isSimpleMode, t]);

  const hits = useMemo(() => {
    const words = fold(query).split(/\s+/).filter(Boolean);
    const found = words.length ? all.filter((hit) => words.every((word) => hit.haystack.includes(word))) : all;
    // Names starting with what was typed come first.
    if (words.length) found.sort((a, b) => Number(b.haystack.startsWith(words[0])) - Number(a.haystack.startsWith(words[0])));
    return found.slice(0, MAX_HITS);
  }, [all, query]);

  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => { listRef.current?.children[active]?.scrollIntoView({ block: "nearest" }); }, [active]);

  const go = (hit: Hit | undefined) => {
    if (!hit) return;
    onClose();
    navigate(hit.to);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") onClose();
    else if (event.key === "ArrowDown") setActive((i) => Math.min(hits.length - 1, i + 1));
    else if (event.key === "ArrowUp") setActive((i) => Math.max(0, i - 1));
    else if (event.key === "Enter") go(hits[active]);
    else return;
    event.preventDefault();
    event.stopPropagation(); // Escape is not for the dialog underneath
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-center bg-black/60 sm:p-4 sm:pt-[12vh]" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div data-modal role="dialog" aria-modal="true" aria-label={t("search.placeholder")} onKeyDown={onKeyDown} className="floating-panel flex h-full w-full flex-col max-sm:!rounded-none max-sm:!border-0 sm:h-fit sm:max-h-[70vh] sm:max-w-xl">
        <div className="flex items-center gap-2 border-b border-surface-500 px-3">
          <Search className="h-4 w-4 shrink-0 text-text-500" />
          <input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("search.placeholder")} aria-label={t("search.placeholder")} aria-controls="palette-hits" aria-activedescendant={hits[active] ? `palette-${active}` : undefined} autoComplete="off" className="h-12 min-w-0 flex-1 bg-transparent text-base text-text-100 outline-none placeholder:text-text-500 sm:text-sm" />
          <button type="button" onClick={onClose} className="rounded border border-surface-500 px-1.5 py-0.5 text-2xs text-text-400 hover:text-text-100">Esc</button>
        </div>
        <div ref={listRef} id="palette-hits" role="listbox" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {hits.map((hit, index) => (
            <div key={hit.key} id={`palette-${index}`} role="option" aria-selected={index === active} onPointerMove={() => setActive(index)} onClick={() => go(hit)} className={`flex min-h-[2.75rem] cursor-pointer items-center gap-3 rounded px-2.5 ${index === active ? "bg-surface-600" : ""}`}>
              <span className="relative shrink-0 text-text-400">{hit.icon}{hit.dot && <span className={`absolute -bottom-0.5 -right-1 h-2 w-2 rounded-full ${hit.dot}`} />}</span>
              <span className="min-w-0 flex-1 truncate text-sm text-text-100">{hit.label}</span>
              <span className="max-w-[45%] truncate text-xs text-text-500">{hit.detail}</span>
              {index === active && <CornerDownLeft className="hidden h-3.5 w-3.5 shrink-0 text-text-500 sm:block" />}
            </div>
          ))}
          {hits.length === 0 && <div className="px-3 py-8 text-center text-sm text-text-500">{t("select.none")}</div>}
        </div>
      </div>
    </div>
  );
}

export function CommandPalette({ open, onOpen, onClose }: { open: boolean; onOpen: () => void; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      // Ctrl+K belongs to the shell or the guest inside a console.
      if (event.target instanceof Element && event.target.closest(".xterm, canvas, [data-native-contextmenu]")) return;
      event.preventDefault();
      onOpen();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onOpen]);
  return open ? createPortal(<PaletteDialog onClose={onClose} />, document.body) : null;
}
