import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createBrowserRouter, NavLink, Outlet, RouterProvider, useLocation, Link } from "react-router";
import {
  LayoutDashboard,
  Users,
  Activity,
  Layers,
  Database,
  Mail,
  Send,
  Sparkles,
  Gamepad2,
  Menu,
  X,
  RefreshCw,
  ChevronRight,
  CheckCircle2,
} from "lucide-react";
import type { AuthUser } from "@outreach/shared";
import { AuthScreen, Account } from "./AuthScreen";
import { api, authEvents, type Health } from "./lib/api";
import { type EnrollmentChoice, useResource, WorkspaceContext } from "./lib/data";
import { Empty, ErrorLine } from "./ui";
import { Campaigns, Enroll, Streamers } from "./Directory";
import { Monitor, ActivityLog, Inspector } from "./Monitor";
import { Studio } from "./Studio";
import "@fontsource-variable/geist/index.css";
import "./index.css";

const navigation = [
  ["/", "Overview", LayoutDashboard],
  ["/campaigns", "Campaigns", Layers],
  ["/streamers", "Streamers", Users],
  ["/activity", "Activity", Activity],
] as const;
function Readiness({ health }: { health?: Health }) {
  const configured = health?.integrations;
  const runtime = health?.runtime;
  const systems = [
    ["Database", Database, true, health?.database, "Connected"],
    ["Discord bot", Gamepad2, configured?.discord, runtime?.discordConnected, "Connected"],
    ["Gmail", Mail, configured?.email, runtime?.emailPollerActive, "Poller active"],
    ["Gemini AI", Sparkles, configured?.gemini, configured?.gemini, "Configured"],
  ] as const;
  return (
    <section className="systems">
      <h3>System readiness</h3>
      {systems.map(([label, Icon, enabled, active, state]) => (
        <div
          key={label}
          title={
            label === "Gmail"
              ? "Gmail SMTP / IMAP · Status reflects configuration and inbox polling."
              : undefined
          }
        >
          <Icon />
          <span>
            {label}
            {label === "Gmail" && <small>SMTP / IMAP</small>}
          </span>
          <span className={"pill " + (!health || !enabled ? "" : active ? "completed" : "failed")}>
            <i />
            {!health
              ? "Unknown"
              : !enabled
                ? "Not configured"
                : active
                  ? state
                  : label === "Gmail"
                    ? "Poller off"
                    : "Offline"}
          </span>
        </div>
      ))}
    </section>
  );
}
function App() {
  const [user, setUser] = useState<AuthUser | null>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const reset = () => setUser(null);
    authEvents.addEventListener("unauthorized", reset);
    api.getMe(controller.signal).then(setUser).catch(error => {
      if (!controller.signal.aborted) setError(error.message);
    });
    return () => {
      controller.abort();
      authEvents.removeEventListener("unauthorized", reset);
    };
  }, []);
  if (user === undefined) return (
    <div className="grid min-h-dvh place-content-center gap-4">
      <p role="status">{error || "Checking your session…"}</p>
      {error && <button className="btn" onClick={() => location.reload()}>Try again</button>}
    </div>
  );
  if (!user) return <AuthScreen onLogin={setUser} />;
  return <Workspace user={user} onLogout={() => setUser(null)} />;
}

function Workspace({ user, onLogout }: { user: AuthUser; onLogout: () => void }) {
  const { pathname } = useLocation();
  const [revision, setRevision] = useState(0);
  const [auto, toggle] = useState(true);
  const [menu, setMenu] = useState(false);
  const [choice, enroll] = useState<EnrollmentChoice>();
  const [inspecting, inspect] = useState<string>();
  const [notice, notify] = useState("");
  const live = auto && (pathname === "/" || pathname === "/activity" || !!inspecting);
  const health = useResource(api.health, revision, true);
  const campaigns = useResource(api.campaigns, revision, live);
  const streamers = useResource(api.streamers, revision, live);
  const enrollments = useResource(api.enrollments, revision, live || pathname === "/campaigns");
  const refresh = () => setRevision((v) => v + 1);
  const active = navigation.find(([path]) => (path === "/" ? pathname === "/" : pathname.startsWith(path)));
  const error = campaigns.error || streamers.error || enrollments.error;
  const ready = !!(campaigns.data && streamers.data && enrollments.data);
  useEffect(() => {
    const media = window.matchMedia("(max-width:1050px)");
    const closeMenu = () => setMenu(false);
    media.addEventListener("change", closeMenu);
    return () => media.removeEventListener("change", closeMenu);
  }, []);
  useEffect(() => {
    setMenu(false);
    inspect(undefined);
    enroll(undefined);
    window.scrollTo(0, 0);
  }, [pathname]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => notify(""), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  return (
    <WorkspaceContext.Provider
      value={{
        revision,
        live,
        toggle: () => toggle((v) => !v),
        refresh,
        enroll,
        inspect,
        notify,
        ready,
        campaigns: campaigns.data ?? [],
        streamers: streamers.data ?? [],
        enrollments: enrollments.data ?? [],
      }}
    >
      <div
        className={"workspace " + (menu ? "expanded" : "")}
        onKeyDown={(e) => {
          if (e.key === "Escape") setMenu(false);
        }}
      >
        {menu && <button className="scrim" aria-label="Dismiss navigation" onClick={() => setMenu(false)} />}
        <aside>
          <div className="brand">
            <Send size={26} aria-hidden />
            Outreach Assistant
            <button className="icon mobile" aria-label="Close navigation" onClick={() => setMenu(false)}>
              <X />
            </button>
          </div>
          <nav>
            <h3>Workspace</h3>
            {navigation.map(([to, label, Icon]) => (
              <NavLink onClick={() => setMenu(false)} to={to} key={to}>
                <Icon />
                {label}
              </NavLink>
            ))}
          </nav>
          <Readiness health={health.error ? undefined : health.data} />
          <Account user={user} onLogout={onLogout} />
        </aside>
        <main inert={menu}>
          <header className="top">
            <button
              className="icon mobile"
              aria-expanded={menu}
              aria-label="Open navigation"
              onClick={() => {
                setMenu(true);
                requestAnimationFrame(() =>
                  document.querySelector<HTMLButtonElement>(".brand button")?.focus(),
                );
              }}
            >
              <Menu />
            </button>
            <span className="crumb">
              Workspace <ChevronRight />
            </span>
            {active?.[1] ?? "Page missing"}
            {pathname.startsWith("/campaigns/") && (
              <span className="crumb">
                <ChevronRight />
                Workflow studio
              </span>
            )}
            <div className="ml-auto flex items-center gap-4">
              {enrollments.updated && !error && (
                <span className="sync">Updated {enrollments.updated.toLocaleTimeString()}</span>
              )}
              <button className="btn refresh" onClick={refresh}>
                <RefreshCw className={enrollments.pending ? "animate-spin" : ""} />
                Refresh
              </button>
            </div>
          </header>
          <div className="content">
            <ErrorLine
              error={
                error
                  ? (ready ? "Showing the last available data. " : "") + error
                  : health.error
                    ? "System readiness is unavailable."
                    : undefined
              }
            />
            {!ready && !error ? <p role="status">Loading workspace…</p> : <Outlet />}
          </div>
        </main>
        {choice && <Enroll choice={choice} close={() => enroll(undefined)} />}
        {inspecting && <Inspector key={inspecting} id={inspecting} close={() => inspect(undefined)} />}
        {notice && (
          <div className="toast" role="status">
            <CheckCircle2 />
            {notice}
          </div>
        )}
      </div>
    </WorkspaceContext.Provider>
  );
}
const router = createBrowserRouter([
  {
    path: "/",
    element: <App />,
    children: [
      { index: true, element: <Monitor /> },
      { path: "campaigns", element: <Campaigns /> },
      { path: "campaigns/:id", element: <Studio /> },
      { path: "streamers", element: <Streamers /> },
      { path: "activity", element: <ActivityLog /> },
      {
        path: "*",
        element: (
          <Empty title="Page not found">
            <Link className="btn" to="/">
              Back to overview
            </Link>
          </Empty>
        ),
      },
    ],
  },
]);
createRoot(document.getElementById("root")!).render(<RouterProvider router={router} />);
