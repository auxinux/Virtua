import { useCallback, useEffect, useRef, useState } from "react";
import { tr } from "@/lib/i18n";

/**
 * Submit of a dialog: it stays open until the server accepted the request, so a
 * refusal is read next to the form and nothing typed is lost; a second click
 * while the first one is on its way does nothing.
 */
export function useSubmit(onDone: () => void) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const submit = useCallback(async (action: () => unknown) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError(null);
    try {
      await action();
      if (mounted.current) onDone();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : tr("The operation failed"));
    } finally {
      running.current = false;
      if (mounted.current) setPending(false);
    }
  }, [onDone]);

  return { submit, pending, error, setError };
}
