import { ArrowLeft, ChevronDown, Eye, EyeOff } from "lucide-react";
import { FormEvent, useEffect, useRef, useState } from "react";
import { hostOf, type SavedConnection } from "@/api/connections";
import { errorText } from "@/api/errors";
import { isInsecureEndpoint, virtuaClient } from "@/api/virtuaClient";
import { SavedConnections } from "@/components/SavedConnections";
import { useLanguage } from "@/i18n";

type AuthMode = "password" | "pairing";

/**
 * Sign in to a Virtua server: the saved ones first (one click when their
 * session is remembered), then the form, filled in for a server that asks
 * for its password again.
 */
export function AuthPage({
  onAuthenticated,
  onOpen,
  onForget,
  onBack,
  target,
  initialError,
}: {
  onAuthenticated: (connectionId: string) => void;
  onOpen: (connection: SavedConnection) => void;
  onForget: (connection: SavedConnection) => void;
  onBack?: () => void;
  /** The saved server to sign in to again. */
  target: SavedConnection | null;
  initialError?: string | null;
}) {
  const { t } = useLanguage();
  const [mode, setMode] = useState<AuthMode>("password");
  const [endpoint, setEndpoint] = useState(target?.endpoint ?? "");
  const [deviceName, setDeviceName] = useState(virtuaClient.getDeviceName());
  const [username, setUsername] = useState(target ? target.username || "admin" : "admin");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [pairingCode, setPairingCode] = useState("");
  // No server yet: open the options so the address field is visible.
  const [showOptions, setShowOptions] = useState(!target);
  const [error, setError] = useState<string | null>(null);
  const [dismissedInitialError, setDismissedInitialError] = useState(false);
  const [isSubmitting, setSubmitting] = useState(false);
  const passwordRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void virtuaClient.getDeviceNameAsync().then(setDeviceName);
  }, []);

  // Another card: its address and account, only the password is missing.
  useEffect(() => {
    setEndpoint(target?.endpoint ?? "");
    setUsername(target ? target.username || "admin" : "admin");
    setPassword("");
    setShowOptions(!target);
    setError(null);
    setDismissedInitialError(false);
    if (target) passwordRef.current?.focus();
  }, [target?.id]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!endpoint.trim()) {
      setShowOptions(true);
      setError("Indique l'adresse du serveur Virtua (Options > Serveur).");
      return;
    }
    setSubmitting(true);
    setError(null);
    setDismissedInitialError(true);
    try {
      const id = mode === "password"
        ? await virtuaClient.login(endpoint, username.trim(), password, deviceName.trim())
        : await virtuaClient.pair(endpoint, pairingCode.trim(), deviceName.trim());
      onAuthenticated(id);
    } catch (err) {
      setError(errorText(err, "Connexion impossible"));
      setSubmitting(false);
    }
  };

  return (
    <div className="grid h-screen overflow-y-auto bg-virtua-bg p-6 text-virtua-text">
      <div className="m-auto grid w-full max-w-[25rem] gap-5">
      <SavedConnections group="cloud" currentId={target?.id} onOpen={onOpen} onForget={onForget} />
      <form onSubmit={submit} className="rounded border border-virtua-border bg-virtua-panel p-5 shadow-panel">
        <div className="mb-5 flex items-center justify-between gap-3">
          <img
            src="/brand/auxinux-virtua-logo.svg"
            alt="AuxiNux Virtua - Desktop Client"
            className="h-auto w-[17rem]"
            draggable={false}
          />
          {onBack ? (
            <button type="button" onClick={onBack} className="virtua-icon-button shrink-0" title={t("conn.back")}>
              <ArrowLeft className="h-4 w-4" />
            </button>
          ) : null}
        </div>

        {target ? (
          <p className="mb-4 text-sm"><span className="text-virtua-muted">{t("conn.reconnect_to")}</span> <span className="font-medium">{target.label}</span> {target.label === hostOf(target.endpoint) ? null : <span className="text-virtua-muted">({hostOf(target.endpoint)})</span>}</p>
        ) : null}

        <div className="mb-4 grid grid-cols-2 gap-1 rounded bg-virtua-shade/20 p-1">
          <button
            type="button"
            onClick={() => setMode("password")}
            className={`h-9 rounded text-sm ${mode === "password" ? "bg-virtua-accent text-virtua-onAccent" : "text-virtua-muted hover:bg-virtua-panelHover"}`}
          >
            Mot de passe
          </button>
          <button
            type="button"
            onClick={() => setMode("pairing")}
            className={`h-9 rounded text-sm ${mode === "pairing" ? "bg-virtua-accent text-virtua-onAccent" : "text-virtua-muted hover:bg-virtua-panelHover"}`}
          >
            Code pairing
          </button>
        </div>

        <div className="grid gap-4">
          {mode === "password" ? (
            <>
              <label className="grid gap-1.5">
                <span className="text-xs font-medium text-virtua-muted">Utilisateur</span>
                <input className="virtua-input" value={username} onChange={(event) => setUsername(event.target.value)} autoCapitalize="none" autoCorrect="off" />
              </label>
              <label className="grid gap-1.5">
                <span className="text-xs font-medium text-virtua-muted">Mot de passe</span>
                <div className="flex rounded border border-virtua-border bg-virtua-shade/20 focus-within:border-virtua-accent">
                  <input
                    ref={passwordRef}
                    className="h-10 min-w-0 flex-1 bg-transparent px-3 text-sm text-virtua-text outline-none"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoCapitalize="none"
                    autoCorrect="off"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((value) => !value)}
                    className="flex h-10 w-10 items-center justify-center text-virtua-muted hover:text-virtua-text"
                    title={showPassword ? "Masquer" : "Afficher"}
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </label>
            </>
          ) : (
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-virtua-muted">Code de pairing</span>
              <input className="virtua-input uppercase" value={pairingCode} onChange={(event) => setPairingCode(event.target.value.toUpperCase())} placeholder="ABC123" />
            </label>
          )}

          <div className="rounded border border-virtua-border bg-virtua-shade/10">
            <button
              type="button"
              onClick={() => setShowOptions((value) => !value)}
              className="flex h-10 w-full items-center justify-between px-3 text-sm text-virtua-muted hover:text-virtua-text"
            >
              Options
              <ChevronDown className={`h-4 w-4 transition-transform ${showOptions ? "rotate-180" : ""}`} />
            </button>

            {showOptions && (
              <div className="grid gap-4 border-t border-virtua-border p-3">
                <label className="grid gap-1.5">
                  <span className="text-xs font-medium text-virtua-muted">Serveur</span>
                  <input className="virtua-input" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="https://virtua.example.com" />
                  <span className="text-[11px] leading-4 text-virtua-muted">
                    Noeud Virtua : <code>https://hote:8441</code>. Datacenter Manager (VDM) :{" "}
                    <code>http://hote:8440</code> — indiquez le schema, sinon https est suppose.
                  </span>
                  {isInsecureEndpoint(endpoint) && (
                    <span role="alert" className="rounded border border-virtua-yellow/40 bg-virtua-yellow/10 px-2 py-1 text-[11px] leading-4 text-virtua-yellow">
                      Connexion non chiffree (http://) : le mot de passe et les jetons de session circulent en clair
                      sur le reseau. A reserver a un reseau de confiance ; preferez https://.
                    </span>
                  )}
                </label>
                <label className="grid gap-1.5">
                  <span className="text-xs font-medium text-virtua-muted">Nom de cet appareil</span>
                  <input className="virtua-input" value={deviceName} onChange={(event) => setDeviceName(event.target.value)} />
                </label>
              </div>
            )}
          </div>
        </div>

        {(error || (initialError && !dismissedInitialError)) && (
          <div className="mt-4 rounded border border-virtua-red/30 bg-virtua-red/10 px-3 py-2 text-sm text-virtua-red">
            {error ?? initialError}
          </div>
        )}

        <button type="submit" disabled={isSubmitting} className="virtua-button-primary mt-5 w-full justify-center disabled:cursor-not-allowed disabled:opacity-60">
          {isSubmitting ? "Connexion..." : "Connecter"}
        </button>
      </form>
      </div>
    </div>
  );
}
