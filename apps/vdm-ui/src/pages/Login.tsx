import { useEffect, useState } from "react";
import logo from "@/assets/logo-AuxiNux.png";
import { trNodes } from "@/lib/trNodes";
import { tr } from "@/lib/i18n";
import { useVdmAuth } from "@/hooks/useVdmAuth";

/** Fresh install: where the generated first password is (never the password). */
function useFirstLoginHint(): string | null {
  const [file, setFile] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/vdm/auth/first-login")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { initialPasswordFile?: string | null } | null) => { if (!cancelled) setFile(data?.initialPasswordFile ?? null); })
      .catch(() => { /* hint only */ });
    return () => { cancelled = true; };
  }, []);
  return file;
}

export default function Login() {
  const { login, loginError, isLoggingIn } = useVdmAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const initialPasswordFile = useFirstLoginHint();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await login({ username, password });
    } catch {}
  };

  return (
    <div className="min-h-screen bg-vdm-bg flex items-center justify-center p-4">
      <div className="w-full max-w-sm">
        {/* Logo */}
        <div className="text-center mb-8">
          <img src={logo} alt="" className="mx-auto -mb-4 -mt-8 h-32 w-auto" />
          <h1 className="text-2xl font-semibold text-vdm-text">Virtua VDM</h1>
          <p className="text-sm text-vdm-textMuted mt-1">{tr("All your Virtua servers in one place")}</p>
        </div>

        <form onSubmit={handleSubmit} className="vdm-card p-6 space-y-4">
          <h2 className="text-base font-semibold text-vdm-text">{tr("Sign in to your account")}</h2>

          {initialPasswordFile && (
            <div className="px-3 py-2.5 bg-vdm-accent/10 border border-vdm-accent/30 rounded text-sm text-vdm-text">
              {trNodes("First sign-in: user {{user}}. The initial password was generated at install time; read it over SSH, as root on the Virtua host running the VDM container ({{command}}). You will choose a new one right after signing in.", {
                user: <strong>admin</strong>,
                command: <code className="font-mono text-xs break-all">lxc-attach -n auxinux-vdm -- cat {initialPasswordFile}</code>,
              })}
            </div>
          )}

          {loginError && (
            <div className="px-3 py-2.5 bg-vdm-danger/10 border border-vdm-danger/30 rounded text-sm text-vdm-danger">
              {loginError}
            </div>
          )}

          <div>
            <label className="vdm-label">{tr("Username")}</label>
            <input
              type="text"
              aria-label={tr("Username")}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              className="vdm-input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="admin"
              autoFocus
              required
            />
          </div>

          <div>
            <label className="vdm-label">{tr("Password")}</label>
            <input
              type="password"
              aria-label={tr("Password")}
              autoComplete="current-password"
              className="vdm-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              required
            />
          </div>

          <button
            type="submit"
            className="vdm-btn-primary w-full justify-center py-2"
            disabled={isLoggingIn}
          >
            {isLoggingIn ? (
              <span className="flex items-center gap-2">
                <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                {tr("Signing in…")}
              </span>
            ) : tr("Sign in")}
          </button>
        </form>

        <p className="text-center text-xs text-vdm-textMuted mt-5">
          AuxiNux Virtua VDM {__APP_VERSION__}
        </p>
      </div>
    </div>
  );
}
