/** Views of one page. Scrolls sideways where they do not fit. */
export function Tabs<K extends string>({ tabs, value, onChange }: { tabs: Array<[K, string]>; value: K; onChange: (key: K) => void }) {
  return (
    <div className="vdm-tabs" role="tablist">
      {tabs.map(([key, label]) => (
        <button key={key} type="button" role="tab" aria-selected={value === key} onClick={() => onChange(key)}
          className={`border-b-2 px-3 py-2 text-sm transition-colors ${value === key ? "border-accent-blue font-medium text-text-100" : "border-transparent text-text-400 hover:text-text-200"}`}>
          {label}
        </button>
      ))}
    </div>
  );
}
