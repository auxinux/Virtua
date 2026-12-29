import React, { useEffect, useState } from "react";
import { ConfirmModal } from "./Modal";

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel?: string;
  /** Red button. On by default: this is mostly used before losing something. */
  dangerous?: boolean;
  requireText?: string;
}

type Pending = ConfirmRequest & { answer: (ok: boolean) => void };
let show: ((request: Pending) => void) | null = null;

/** Asks before acting: `if (await confirmAction({…})) mutation.mutate()`. */
export function confirmAction(request: ConfirmRequest): Promise<boolean> {
  return new Promise((resolve) => {
    if (show) show({ ...request, answer: resolve });
    else resolve(window.confirm(request.message)); // page without the application shell
  });
}

/** Renders the dialog; mounted once by the application shell. */
export function ConfirmHost() {
  const [pending, setPending] = useState<Pending | null>(null);
  useEffect(() => {
    show = (request) => setPending((previous) => { previous?.answer(false); return request; });
    return () => { show = null; };
  }, []);
  if (!pending) return null;
  const close = (ok: boolean) => { pending.answer(ok); setPending(null); };
  return (
    <ConfirmModal
      open
      title={pending.title}
      message={pending.message}
      confirmLabel={pending.confirmLabel}
      requireText={pending.requireText}
      dangerous={pending.dangerous ?? true}
      onCancel={() => close(false)}
      onConfirm={() => close(true)}
    />
  );
}
