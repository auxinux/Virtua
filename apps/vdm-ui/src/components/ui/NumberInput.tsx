import { useEffect, useState } from "react";

/**
 * Number field that can be emptied while typing. Turning every keystroke into a
 * number refilled an emptied field at once: replacing "2" by "4" gave "14".
 */
export function NumberInput({ value, onChange, min, max, step, className = "vdm-input", ...rest }: {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  className?: string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => { setDraft((current) => (Number(current) === value && current !== "" ? current : String(value))); }, [value]);
  const accept = (text: string): number | null => {
    const parsed = Number.parseInt(text, 10);
    if (!Number.isFinite(parsed)) return null;
    if (min !== undefined && parsed < min) return null;
    if (max !== undefined && parsed > max) return null;
    return parsed;
  };
  return (
    <input
      {...rest}
      className={className}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={step}
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        const next = accept(e.target.value);
        if (next !== null) onChange(next);
      }}
      // An empty or out-of-range field goes back to the value that will be sent.
      onBlur={() => { if (accept(draft) === null) setDraft(String(value)); }}
    />
  );
}
