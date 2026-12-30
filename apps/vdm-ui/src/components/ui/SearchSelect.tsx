import { Select } from "./Select";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** One choice among options given as data; long lists get a filter field. */
export function SearchSelect({ options, value, onChange, placeholder, ariaLabel, disabled, className = "" }: {
  options: SelectOption[];
  value: string;
  onChange: (value: string) => void;
  /** Shown when nothing is chosen; also the entry that clears the choice. */
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <Select className={`vdm-input ${className}`} aria-label={ariaLabel} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
    </Select>
  );
}
