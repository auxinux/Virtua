import React, { useLayoutEffect, useRef } from "react";

/**
 * A <table> that turns into a list of cards on a phone. The header row is
 * hidden there, so each cell is tagged with its column title (data-label),
 * read from the header after every render, and CSS prints it beside the value.
 * On wider screens it stays a table, scrolling sideways inside its own box.
 */
export function DataTable({ className = "w-full text-sm", children, ...rest }: React.TableHTMLAttributes<HTMLTableElement>) {
  const ref = useRef<HTMLTableElement>(null);

  useLayoutEffect(() => {
    const table = ref.current;
    if (!table) return;
    const label = () => {
      const titles = Array.from(table.tHead?.rows[0]?.cells ?? []).map((cell) => cell.textContent?.trim() ?? "");
      for (const body of Array.from(table.tBodies)) {
        for (const row of Array.from(body.rows)) {
          let column = 0;
          for (const cell of Array.from(row.cells)) {
            const title = cell.colSpan > 1 ? "" : titles[column] ?? "";
            if (cell.dataset.label !== title) cell.dataset.label = title;
            column += cell.colSpan;
          }
        }
      }
    };
    label();
    // Rows may be added by a child component without this one rendering.
    const observer = new MutationObserver(label);
    observer.observe(table, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [children]);

  return (
    <div className="data-table-scroll">
      <table ref={ref} className={`data-table ${className}`} {...rest}>{children}</table>
    </div>
  );
}
