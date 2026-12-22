import { useState } from "react";
import { Link } from "react-router";
import {
  Activity,
  MessageCircle,
  CheckCircle2,
  UserMinus,
  CircleAlert,
  ChevronRight,
  UserPlus,
  Gamepad2,
  Mail,
  Timer,
  RotateCcw,
  Flag,
  GitBranch,
} from "lucide-react";
import { api, type Activity as Event, type Enrollment, type Campaign } from "./lib/api";
import { useAction, useResource, useWorkspace } from "./lib/data";
import {
  Avatar,
  CampaignFilter,
  Drawer,
  Empty,
  ErrorLine,
  Filter,
  Heading,
  Live,
  NewCampaign,
  SearchBox,
  Status,
  channels,
  relative,
  statuses,
  time,
} from "./ui";
import { stepName } from "./lib/workflow";
import { eventName, explanation } from "./lib/activity";

function current(e: Enrollment, campaign?: Campaign) {
  const nodes = e.context_json?.workflow?.nodes ?? campaign?.workflow_json.nodes ?? [];
  const index = nodes.findIndex((n) => n.id === e.current_node_id);
  return index === -1 ? "—" : stepName(nodes[index]!, index);
}
const metrics = [
  ["Active / waiting", Activity, "active", ["active", "waiting"]],
  ["Awaiting reply", MessageCircle, "awaiting_reply", ["awaiting_reply"]],
  ["Goal completed", CheckCircle2, "completed", ["completed"]],
  ["Opted out", UserMinus, "opted_out", ["opted_out"]],
  ["Failed", CircleAlert, "failed", ["failed"]],
] as const;
export function Monitor() {
  const { enrollments, campaigns, streamers, inspect, enroll, ready } = useWorkspace();
  const [campaign, setCampaign] = useState("");
  const [status, setStatus] = useState("");
  const byCampaign = enrollments.filter((e) => !campaign || e.campaign_id === campaign);
  const visible = byCampaign.filter((e) => !status || status === e.status);
  const people = new Map(streamers.map((s) => [s.id, s]));
  const projects = new Map(campaigns.map((c) => [c.id, c]));
  const enrollButton = (
    <button className="btn primary" onClick={() => enroll({})}>
      <UserPlus />
      Enroll streamers
    </button>
  );
  return (
    <>
      <Heading
        title="Live monitor"
        description="Track outreach and follow up with your streamers in real time."
      >
        <Live />
        {campaigns.length && streamers.length ? enrollButton : <NewCampaign />}
      </Heading>
      <section className="kpis" aria-label="Campaign totals">
        {metrics.map(([label, Icon, color, states]) => (
          <div className="panel" key={color}>
            <div>
              <span className={"symbol " + color}>
                <Icon />
              </span>
              {label}
            </div>
            <strong>
              {ready ? byCampaign.filter((e) => states.some((s) => e.status === s)).length : "—"}
            </strong>
          </div>
        ))}
      </section>
      <section className="panel">
        <div className="toolbar">
          <h2>
            Enrollments <span className="count">{ready ? visible.length : "—"}</span>
          </h2>
          <CampaignFilter value={campaign} set={setCampaign} />
          <Filter label="All statuses" value={status} set={setStatus} items={Object.entries(statuses)} />
        </div>
        <div className="row monitor labels">
          <span>Streamer</span>
          <span>Campaign</span>
          <span>Status</span>
          <span>Current step</span>
          <span>Next action</span>
          <span />
        </div>
        {visible.map((e) => {
          const person = people.get(e.streamer_id),
            project = projects.get(e.campaign_id);
          return (
            <button className="row monitor" key={e.id} onClick={() => inspect(e.id)}>
              <b>
                <Avatar name={person?.name ?? "?"} />
                {person?.name ?? "Unknown streamer"}
              </b>
              <span>{project?.name ?? "Unknown campaign"}</span>
              <Status value={e.status} />
              <span>{current(e, project)}</span>
              <span title={e.next_action_at ? time(e.next_action_at) : undefined}>
                {relative(e.next_action_at)}
              </span>
              <ChevronRight />
            </button>
          );
        })}
        {!visible.length &&
          ready &&
          (campaign || status ? (
            <Empty title="No enrollments match these filters">
              <button
                className="btn"
                onClick={() => {
                  setCampaign("");
                  setStatus("");
                }}
              >
                Clear filters
              </button>
            </Empty>
          ) : (
            <Empty
              art={<img alt="" width="184" height="112" src="/outreach.svg" />}
              title="No enrollments yet"
              description="Enroll streamers in a campaign to see their progress, replies and next steps here."
            >
              {!campaigns.length ? (
                <Link to="/campaigns/new" className="btn dark">
                  <GitBranch />
                  Create first campaign
                </Link>
              ) : !streamers.length ? (
                <Link to="/streamers" className="btn dark">
                  <UserPlus />
                  Add streamers
                </Link>
              ) : (
                enrollButton
              )}
            </Empty>
          ))}
        {!ready && <Empty title="Enrollment data unavailable" description="Refresh to try again." />}
      </section>
    </>
  );
}
function LogEntry({ event }: { event: Event }) {
  const { inspect } = useWorkspace();
  const text = explanation(event);
  return (
    <div className="logItem">
      <i />
      <div>
        <b>{eventName(event.event_type)}</b>
        {text && <p>{text}</p>}
        {event.streamer_name && event.enrollment_id && (
          <button className="textlink" onClick={() => inspect(event.enrollment_id!)}>
            {event.streamer_name} · {event.campaign_name}
            <ChevronRight />
          </button>
        )}
      </div>
      <time>{time(event.created_at)}</time>
    </div>
  );
}

export function ActivityLog() {
  const { revision, live } = useWorkspace();
  const { data, error } = useResource(api.activity, revision, live);
  const [campaign, setCampaign] = useState("");
  const [type, setType] = useState("");
  const [query, search] = useState("");
  const types = Array.from(new Set((data ?? []).map((e) => e.event_type))).sort();
  const events = data?.filter(
    (e) =>
      (!type || e.event_type === type) &&
      (!campaign || campaign === e.campaign_id) &&
      [e.streamer_name, e.campaign_name, eventName(e.event_type), explanation(e)]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase().trim()),
  );
  return (
    <>
      <Heading title="Activity log" description="Review the latest 500 events across all campaigns.">
        <Live />
      </Heading>
      <section className="panel">
        <div className="toolbar">
          <SearchBox value={query} set={search} placeholder="Search activity" />
          <CampaignFilter value={campaign} set={setCampaign} />
          <Filter label="All events" value={type} set={setType} items={types.map((t) => [t, eventName(t)])} />
        </div>
        <ErrorLine error={error} />
        {events?.map((event) => (
          <LogEntry key={event.id} event={event} />
        ))}
        {events?.length === 0 &&
          (query || type || campaign ? (
            <Empty title="No matching events">
              <button
                className="btn"
                onClick={() => {
                  search("");
                  setType("");
                  setCampaign("");
                }}
              >
                Clear filters
              </button>
            </Empty>
          ) : (
            <Empty title="No activity yet" description="Events will appear here as outreach runs.">
              <Link to="/campaigns" className="btn">
                View campaigns
              </Link>
            </Empty>
          ))}
        {!events && !error && <p className="p-6">Loading activity…</p>}
      </section>
    </>
  );
}
export function Inspector({ id, close }: { id: string; close: () => void }) {
  const { live, revision, refresh, campaigns } = useWorkspace();
  const { data, error } = useResource(api.detail, revision, live, id);
  const action = useAction();
  const [stopped, setStopped] = useState<Enrollment>();
  const e = stopped ?? data?.enrollment;
  const locked =
    action.pending || e?.status === "completed" || e?.status === "opted_out" || e?.status === "failed";
  function stop(reason: "completed" | "opted_out") {
    void action.run(async () => {
      setStopped(await api.stop(id, reason));
      refresh();
    });
  }
  return (
    <Drawer title="Enrollment details" close={close} busy={action.pending}>
      <ErrorLine error={error} />
      {error && (
        <button className="btn" onClick={refresh}>
          Try again
        </button>
      )}
      {!data && !error && <p>Loading enrollment…</p>}
      {data && e && (
        <>
          <div className="flex items-center gap-3">
            <Avatar name={data.streamer.name} />
            <div className="mr-auto min-w-0">
              <h2>{data.streamer.name}</h2>
              <p>{data.streamer.email || "No email"}</p>
              <p>Discord · {data.streamer.discord_id || "Missing"}</p>
            </div>
            <Status value={e.status} />
          </div>
          <div className="goal">
            <h2>{data.campaign.name}</h2>
            <p>{data.campaign.goal}</p>
            <dl>
              <div>
                <dt>
                  <GitBranch />
                  Current step
                </dt>
                <dd>
                  {current(
                    e,
                    campaigns.find((c) => c.id === e.campaign_id),
                  )}
                </dd>
              </div>
              <div>
                <dt>
                  <Timer />
                  Next action
                </dt>
                <dd title={e.next_action_at ? time(e.next_action_at) : undefined}>
                  {relative(e.next_action_at)}
                </dd>
              </div>
              <div>
                <dt>
                  <RotateCcw />
                  Retries
                </dt>
                <dd>{e.retry_count}</dd>
              </div>
            </dl>
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn dark" disabled={locked} onClick={() => stop("completed")}>
              <Flag />
              Mark goal met
            </button>
            <button className="btn danger" disabled={locked} onClick={() => stop("opted_out")}>
              <UserMinus />
              Opt out streamer
            </button>
          </div>
          {e.status === "failed" && <p>Outreach stopped. Review the decision history below.</p>}
          <ErrorLine error={action.error} />
          <section className="stack">
            <h2>Conversation</h2>
            {!data.messages.length && <p>No messages yet.</p>}
            {data.messages.map((m) => (
              <div key={m.id} className={"bubble " + m.direction}>
                <div>
                  {m.channel === "discord" ? <Gamepad2 /> : <Mail />}
                  {channels[m.channel]} · {m.direction === "outbound" ? "Agency" : "Streamer"}
                  <span className={"pill " + m.delivery_status}>{m.delivery_status}</span>
                </div>
                <p>{m.body}</p>
                <time>{time(m.created_at)}</time>
              </div>
            ))}
          </section>
          <section>
            <h2>Engine & AI decisions</h2>
            {!data.activity_logs.length && <p>No decisions recorded yet.</p>}
            {data.activity_logs.map((event) => (
              <LogEntry event={event} key={event.id} />
            ))}
          </section>
        </>
      )}
    </Drawer>
  );
}
