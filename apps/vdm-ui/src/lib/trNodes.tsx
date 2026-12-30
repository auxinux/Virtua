import { Fragment, type ReactNode } from "react";
import { tr } from "@/lib/i18n";

/** Same as tr(), for a sentence holding elements: a name in bold, a command, a link. */
export function trNodes(text: string, values: Record<string, ReactNode>): ReactNode {
  return tr(text).split(/(\{\{\w+\}\})/).map((part, i) => {
    const name = /^\{\{(\w+)\}\}$/.exec(part)?.[1];
    return <Fragment key={i}>{name && name in values ? values[name] : part}</Fragment>;
  });
}
