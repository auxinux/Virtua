import React, { useEffect, useRef } from "react";

export interface Tab {
  /** Tab identifier — use either `id` or `key` */
  id?: string;
  key?: string;
  label: string;
  icon?: React.ReactNode;
}

interface TabsProps {
  tabs: Tab[];
  active: string;
  onChange: (id: string) => void;
  className?: string;
}

/** One line of tabs; on a narrow screen it scrolls sideways to the active one. */
export function Tabs({ tabs, active, onChange, className = "" }: TabsProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const strip = ref.current;
    const tab = strip?.querySelector<HTMLElement>("[aria-selected=true]");
    if (!strip || !tab) return;
    // Not scrollIntoView: it would also scroll the page.
    strip.scrollLeft = tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
  }, [active]);

  return (
    <div ref={ref} role="tablist" className={`scrollbar-hide relative flex overflow-x-auto border-b border-surface-500 ${className}`}>
      {tabs.map((tab) => {
        const tabId = tab.id ?? tab.key ?? tab.label;
        return (
          <button
            key={tabId}
            type="button"
            role="tab"
            aria-selected={active === tabId}
            onClick={() => onChange(tabId)}
            className={`flex min-h-[2.75rem] shrink-0 items-center gap-1.5 whitespace-nowrap px-3.5 text-sm font-medium transition-colors sm:min-h-[2.375rem] ${
              active === tabId ? "tab-active" : "tab-inactive"
            }`}
          >
            {tab.icon && <span className="h-4 w-4">{tab.icon}</span>}
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}
