import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { CornerDownLeft, Database, Search, Server } from "lucide-react";
import { KIND_OF, KindIcon, NodeDot, StateDot } from "@/components/ui/guest";
import { useCreate } from "@/hooks/useCreate";
import { useMachines, useNodes, useStorageOverview } from "@/hooks/useDatacenter";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { tr } from "@/lib/i18n";
import { stateLabel } from "@/lib/labels";
import { CREATIONS, NAVIGATION } from "./navigation";

interface Hit { key: string; label: string; detail: string; icon: ReactNode; dot?: ReactNode; haystack: string; go: () => void }

const MAX_HITS = 40;
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Jump anywhere: machines and storages of every node, nodes, pages, creation forms. */
function PaletteDialog({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const create = useCreate();
  const { isAdmin } = useVdmAuth();
  const { nodes } = useNodes();
  const { rows } = useMachines();
  const { data: storage } = useStorageOverview();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const all = useMemo<Hit[]>(() => {
    const hit = (key: string, label: string, detail: string, icon: ReactNode, target: string | (() => void), extra = "", dot?: ReactNode): Hit => ({
      key, label, detail, icon, dot, haystack: fold(`${label} ${detail} ${extra}`),
      go: typeof target === "string" ? () => navigate(target) : target,
    });
    return [
      ...nodes.map((node) => hit(`node:${node.name}`, node.displayName, tr("Node"), <Server className="h-4 w-4" />, `/nodes/${encodeURIComponent(node.name)}`, node.name, <NodeDot status={node.status} />)),
      ...rows.map((row) => hit(row.key, row.label, `${row.type} · ${row.nodeDisplayName} · ${stateLabel(row.state)}`, <KindIcon kind={KIND_OF[row.type]} />, row.href, `${row.name} ${row.nodeName}`, <StateDot state={row.state} stale={row.stale} />)),
      ...(storage?.shared ?? []).map((share) => hit(`storage:${share.name}`, share.displayName, tr("Shared storage"), <Database className="h-4 w-4" />, `/storage/${encodeURIComponent(share.name)}`, `${share.name} ${share.source}`)),
      ...NAVIGATION.flatMap((group) => group.entries.map((entry) => hit(`page:${entry.to}`, entry.label, group.label, entry.icon, entry.to))),
      ...(isAdmin ? CREATIONS.map((entry) => hit(`create:${entry.kind}`, entry.label, tr("New"), entry.icon, () => create(entry.kind))) : []),
    ];
  }, [create, isAdmin, navigate, nodes, rows, storage]);

  const hits = useMemo(() => {
    const words = fold(query).split(/\s+/).filter(Boolean);
    const found = words.length ? all.filter((item) => words.every((word) => item.haystack.includes(word))) : [...all];
    // Names starting with what was typed come first.
    if (words.length) found.sort((a, b) => Number(b.haystack.startsWith(words[0])) - Number(a.haystack.startsWith(words[0])));
    return found.slice(0, MAX_HITS);
  }, [all, query]);

  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => { listRef.current?.children[active]?.scrollIntoView?.({ block: "nearest" }); }, [active]);

  const choose = (hit: Hit | undefined) => {
    if (!hit) return;
    onClose();
    hit.go();
  };
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") onClose();
    else if (event.key === "ArrowDown") setActive((i) => Math.min(hits.length - 1, i + 1));
    else if (event.key === "ArrowUp") setActive((i) => Math.max(0, i - 1));
    else if (event.key === "Enter") choose(hits[active]);
    else return;
    event.preventDefault();
    event.stopPropagation(); // Escape is not for the dialog underneath
  };
  const label = tr("Search a machine, a node, a page…");

  return (
    <div className="fixed inset-0 z-50 flex justify-center bg-black/60 sm:p-4 sm:pt-[12vh]" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={label} onKeyDown={onKeyDown} className="floating-panel flex h-full w-full flex-col max-sm:!rounded-none max-sm:!border-0 sm:h-fit sm:max-h-[70vh] sm:max-w-xl">
        <div className="flex items-center gap-2 border-b border-surface-500 px-3">
          <Search className="h-4 w-4 shrink-0 text-text-500" />
          <input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder={label} aria-label={label} aria-controls="palette-hits" aria-activedescendant={hits[active] ? `palette-${active}` : undefined} autoComplete="off" className="h-12 min-w-0 flex-1 bg-transparent text-base text-text-100 outline-none placeholder:text-text-500 sm:text-sm" />
          <button type="button" onClick={onClose} className="rounded border border-surface-500 px-1.5 py-0.5 text-2xs text-text-400 hover:text-text-100">Esc</button>
        </div>
        <div ref={listRef} id="palette-hits" role="listbox" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {hits.map((hit, index) => (
            <div key={hit.key} id={`palette-${index}`} role="option" aria-selected={index === active} onPointerMove={() => setActive(index)} onClick={() => choose(hit)} className={`flex min-h-[2.75rem] cursor-pointer items-center gap-3 rounded px-2.5 ${index === active ? "bg-surface-600" : ""}`}>
              <span className="relative shrink-0 text-text-400">{hit.icon}{hit.dot && <span className="absolute -bottom-1 -right-1 flex">{hit.dot}</span>}</span>
              <span className="min-w-0 flex-1 truncate text-sm text-text-100">{hit.label}</span>
              <span className="max-w-[50%] truncate text-xs text-text-500">{hit.detail}</span>
              {index === active && <CornerDownLeft className="hidden h-3.5 w-3.5 shrink-0 text-text-500 sm:block" />}
            </div>
          ))}
          {hits.length === 0 && <div className="px-3 py-8 text-center text-sm text-text-500">{tr("Nothing matches")}</div>}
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
