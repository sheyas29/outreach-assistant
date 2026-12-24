import { useState, type FormEvent } from "react";
import { LogOut, Send } from "lucide-react";
import type { AuthUser } from "@outreach/shared";
import { api } from "./lib/api";
import { ErrorLine } from "./ui";

export function AuthScreen({ onLogin }: { onLogin: (user: AuthUser) => void }) {
  const [create, setCreate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = create ? "Create Account" : "Sign In";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const credentials = { email: String(form.get("email")), password: String(form.get("password")) };
    setBusy(true);
    setError("");
    try {
      if (create) {
        await api.signUp({ ...credentials, name: String(form.get("name")), inviteCode: String(form.get("inviteCode")) });
      } else {
        await api.signIn(credentials);
      }
      // Confirm the browser accepted the cookie before mounting workspace polls.
      onLogin(await api.getMe());
    } catch (err) {
      const message = err instanceof Error ? err.message : "Please try again.";
      setError(message === "Unauthorized" ? "Session cookie unavailable. Allow cookies for this site and sign in again." : message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh items-center justify-center p-5">
      <section className="w-full max-w-md rounded-2xl border border-stone-200 bg-white p-8 shadow-sm">
        <div className="brand !p-0"><Send aria-hidden />Outreach Assistant</div>
        <h1 className="mt-8 mb-6">{title}</h1>
        <form onSubmit={submit}>
          <fieldset className="grid gap-5" disabled={busy}>
            {create && <label>Name<input name="name" autoComplete="name" maxLength={100} required /></label>}
            <label>Email<input name="email" type="email" autoComplete="username" required maxLength={254} /></label>
            <label>Password
              <input name="password" type="password" required minLength={create ? 8 : 1} maxLength={1024}
                autoComplete={create ? "new-password" : "current-password"} />
              {create && <small>Use at least 8 characters.</small>}
            </label>
            {create && <label>Invite code <small>(if required)</small>
              <input name="inviteCode" type="password" autoComplete="off" />
            </label>}
            <ErrorLine error={error} />
            <button className="btn primary" type="submit">
              {busy ? (create ? "Creating account…" : "Signing in…") : title}
            </button>
          </fieldset>
        </form>
        <p className="mt-6 text-center text-sm">
          {create ? "Already have an account?" : "New to Outreach Assistant?"}{" "}
          <button className="textlink" disabled={busy} onClick={() => {
            setError("");
            setCreate(!create);
          }}>{create ? "Sign In" : "Create Account"}</button>
        </p>
      </section>
    </div>
  );
}

export function Account({ user, onLogout }: { user: AuthUser; onLogout: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function logout() {
    setBusy(true);
    try {
      await api.signOut();
      onLogout();
    } catch {
      setError("Couldn’t sign out. Try again.");
      setBusy(false);
    }
  }
  return (
    <section className="mx-5 border-t border-stone-200 py-5">
      <strong className="block truncate" title={user.name}>{user.name}</strong>
      <small className="block truncate" title={user.email}>{user.email}</small>
      <button className="btn mt-3 w-full" disabled={busy} onClick={logout}>
        <LogOut />{busy ? "Signing out…" : "Sign out"}
      </button>
      <ErrorLine error={error} />
    </section>
  );
}
