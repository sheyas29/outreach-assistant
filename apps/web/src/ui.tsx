import { useRef, useEffect, type ReactNode } from "react";
import { Link } from "react-router";
import { Plus, Search, X, Radio, ChevronDown, Inbox, AlertCircle } from "lucide-react";
import type { EnrollmentStatus } from "@outreach/shared";
import { useWorkspace } from "./lib/data";

export const statuses = {
  active: "Active",
  waiting: "Waiting",
  awaiting_reply: "Awaiting reply",
  completed: "Goal completed",
  stopped: "Stopped without completing the goal",
  opted_out: "Opted out",
  failed: "Failed",
};
export const channels = { discord: "Discord DM", email: "Email" };
export function Status({ value }: { value: EnrollmentStatus }) {
  return (
    <span className={"pill " + value}>
      <i />
      {statuses[value]}
    </span>
  );
}
export function Avatar({ name }: { name: string }) {
  return (
    <span className={"avatar hue" + (name.charCodeAt(0) % 5)}>
      {name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((n) => n[0])
        .join("")
        .toUpperCase()}
    </span>
  );
}
export function ErrorLine({ error }: { error?: string }) {
  return error ? (
    <p className="warning" role="alert">
      <AlertCircle size={16} />
      {error}
    </p>
  ) : null;
}
export function Heading({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="heading">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}
export function NewCampaign() {
  return (
    <Link className="btn primary" to="/campaigns/new">
      <Plus />
      New campaign
    </Link>
  );
}
export function Empty({
  title,
  description,
  children,
  art,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
  art?: ReactNode;
}) {
  return (
    <div className="empty">
      {art ?? (
        <div className="emptyIcon">
          <Inbox />
        </div>
      )}
      <h2>{title}</h2>
      {description && <p>{description}</p>}
      {children}
    </div>
  );
}
export function SearchBox({
  value,
  set,
  placeholder,
}: {
  value: string;
  set: (value: string) => void;
  placeholder: string;
}) {
  return (
    <div className="search">
      <Search />
      <input
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </div>
  );
}
export function Filter({
  label,
  value,
  set,
  items,
}: {
  label: string;
  value: string;
  set: (value: string) => void;
  items: [string, string][];
}) {
  return (
    <div className="filter">
      <select aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
        <option value="">{label}</option>
        {items.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <ChevronDown />
    </div>
  );
}
export function CampaignFilter({ value, set }: { value: string; set: (value: string) => void }) {
  const { campaigns } = useWorkspace();
  return (
    <Filter label="All campaigns" value={value} set={set} items={campaigns.map((c) => [c.id, c.name])} />
  );
}
export function Live() {
  const { live, toggle } = useWorkspace();
  return (
    <button
      role="switch"
      aria-checked={live}
      aria-label="Auto-refresh every 5 seconds"
      className="live"
      onClick={toggle}
    >
      <Radio />
      {live ? "Live · 5s" : "Paused"}
      <span className="toggle" />
    </button>
  );
}
export function Drawer({
  title,
  close,
  children,
  busy = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  busy?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      aria-label={title}
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      onClick={(e) => {
        if (e.target === dialog.current && !busy) close();
      }}
    >
      <div className="drawer">
        <header>
          <h2>{title}</h2>
          <button className="icon" aria-label="Close" disabled={busy} onClick={close}>
            <X />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
export function time(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}
export function relative(date: string | null) {
  if (!date) return "—";
  const minutes = Math.ceil((Date.parse(date) - Date.now()) / 60000);
  if (minutes <= 0) return "Due now";
  return (
    "In " +
    (minutes < 60
      ? minutes + "m"
      : minutes < 1440
        ? Math.floor(minutes / 60) + "h " + (minutes % 60) + "m"
        : Math.floor(minutes / 1440) + "d " + Math.floor((minutes % 1440) / 60) + "h")
  );
}
