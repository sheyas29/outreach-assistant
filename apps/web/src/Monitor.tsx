import { useRef, useState } from "react";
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
  Flag,
  GitBranch,
} from "lucide-react";
import { api, type Activity as Event, type Enrollment } from "./lib/api";
import type { Continuation } from "@outreach/shared";
import { NextMoveCard } from "./NextMoveCard";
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
import { JourneyMicroStepper, JourneyTrack, useJourneyEvents } from "./JourneyTrack";
import { buildRunJourney } from "./lib/journey";
import { isDiscordId } from "@outreach/shared";
import { eventName, explanation } from "./lib/activity";

const metrics = [
  ["Active / waiting", Activity, "active", ["active", "waiting"]],
  ["Awaiting reply", MessageCircle, "awaiting_reply", ["awaiting_reply"]],
  ["Goal completed", CheckCircle2, "completed", ["completed"]],
  ["Stopped", CircleAlert, "stopped", ["stopped"]],
  ["Opted out", UserMinus, "opted_out", ["opted_out"]],
  ["Failed", CircleAlert, "failed", ["failed"]],
] as const;
export function Monitor() {
  const { enrollments, campaigns, streamers, inspect, enroll, ready } = useWorkspace();
  const { grouped, error } = useJourneyEvents();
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
        <ErrorLine error={error && "Recent activity unavailable. Some fallback indicators may be missing."} />
        <div className="row monitor labels">
          <span>Streamer</span>
          <span>Campaign</span>
          <span>Journey</span>
          <span>Scheduled</span>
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
              <JourneyMicroStepper run={e} campaign={project} events={grouped.get(e.id)} />
              <span title={e.next_action_at ? time(e.next_action_at) : undefined}>
                {e.context_json.lease ? "Sending" : relative(e.next_action_at)}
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
function LogEntry({ event, select, selected }: { event: Event; select?: () => void; selected?: boolean }) {
  const { inspect } = useWorkspace();
  const text = explanation(event);
  if (select)
    return (
      <button className="logItem w-full text-left" onClick={select} aria-pressed={selected}>
        <i />
        <span>
          <b>{eventName(event.event_type)}</b>
          {text && <span className="mt-1 block text-[var(--muted)]">{text}</span>}
        </span>
        <time>{time(event.created_at)}</time>
      </button>
    );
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
  const { live, revision, refresh, campaigns, notify } = useWorkspace();
  const { data, error } = useResource(api.detail, revision, live, id);
  const action = useAction();
  const [stopped, setStopped] = useState<Enrollment>();
  const e = stopped ?? data?.enrollment;
  const [selected, setSelected] = useState<string>();
  const track = useRef<HTMLDivElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const graph = e?.context_json.workflow ?? campaigns.find((c) => c.id === e?.campaign_id)?.workflow_json;
  const journey =
    data &&
    e &&
    graph &&
    buildRunJourney(
      graph,
      e,
      data.messages,
      data.activity_logs,
      {
        name: data.streamer.name,
        goal: data.campaign.goal,
      },
      data.continuations,
    );
  function selectStep(step: string, fromHistory = false) {
    setSelected(step);
    requestAnimationFrame(() => {
      const container = fromHistory ? track : history;
      container.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
    });
  }
  const locked =
    action.pending || e?.status === "stopped" || e?.status === "completed" || e?.status === "opted_out" || e?.status === "failed";
  function stop(reason: "completed" | "opted_out") {
    void action.run(async () => {
      setStopped(await api.stop(id, reason));
      refresh();
    });
  }
  const lastEvent = data?.activity_logs.at(-1);
  const inbound = data?.messages.findLast((m) => m.direction === "inbound");
  const review = journey?.state === "review";
  // Never re-stage a previous draft after the operator has already acted on it.
  const lastDecision = data?.activity_logs.findLast((event) =>
    ["inbound", "continuation_added", "sent"].includes(event.event_type),
  );
  const move = review && lastDecision?.event_type === "inbound" ? data?.nextMove : null;
  const alternatives = (
    <>
      <button
        className={"btn" + (!review || move?.recommendedAction === "verify_goal_met" ? " dark" : "")}
        disabled={locked}
        onClick={() => stop("completed")}
      >
        <Flag />
        Mark goal met
      </button>
      <button
        className={"btn " + (move?.recommendedAction === "confirm_opt_out" ? "primary" : "danger")}
        disabled={locked}
        onClick={() => stop("opted_out")}
      >
        <UserMinus />
        Opt out streamer
      </button>
    </>
  );
  function approve(input: Omit<Continuation, "expectedEventId">) {
    void action.run(async () => {
      try {
        await api.continue(id, { ...input, expectedEventId: lastEvent?.id ?? null });
        setSelected(undefined);
        track.current?.scrollIntoView({ block: "start" });
        notify(input.reply ? "Reply queued" : "Check-in scheduled");
      } finally {
        refresh();
      }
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
              <p>{isDiscordId(data.streamer.discord_id) ? "Discord available" : data.streamer.discord_id ? "Invalid Discord ID" : "No Discord account"}</p>
            </div>
            {journey?.state === "review" ? (
              <span className="pill waiting">Paused for review</span>
            ) : (
              <Status value={e.status} />
            )}
          </div>
          <div className="goal" ref={track}>
            <h2>{data.campaign.name}</h2>
            <p>{data.campaign.goal}</p>
            {journey ? (
              <JourneyTrack journey={journey} selected={selected} onSelect={selectStep}>
                {review && (
                  <NextMoveCard
                    key={lastEvent?.id}
                    move={move}
                    disabled={locked}
                    submit={approve}
                    channel={inbound?.channel ?? (isDiscordId(data.streamer.discord_id) ? "discord" : "email")}
                  >
                    {alternatives}
                  </NextMoveCard>
                )}
              </JourneyTrack>
            ) : (
              <p>Workflow unavailable.</p>
            )}
          </div>
          {!review && <div className="flex flex-wrap gap-2">{alternatives}</div>}
          <ErrorLine error={action.error} />
          <div ref={history} className="stack">
            <section className="stack">
              <h2 className="mb-0!">Conversation</h2>
              {!data.messages.length && <p>No messages yet.</p>}
              {data.messages.map((m) => {
                const step = journey?.messageSteps.get(m.id);
                return (
                  <button
                    key={m.id}
                    className={"bubble text-left " + m.direction}
                    aria-pressed={step ? selected === step : undefined}
                    disabled={!step}
                    onClick={() => step && selectStep(step, true)}
                  >
                    <span>
                      {m.channel === "discord" ? <Gamepad2 /> : <Mail />}
                      {channels[m.channel]} · {m.direction === "outbound" ? "Agency" : "Streamer"}
                      <span className={"pill " + m.delivery_status}>{m.delivery_status}</span>
                    </span>
                    <span className="my-2 block whitespace-pre-wrap text-[13px]">{m.body}</span>
                    <time>{time(m.created_at)}</time>
                  </button>
                );
              })}
            </section>
            <section>
              <h2>Engine & AI decisions</h2>
              {!data.activity_logs.length && <p>No decisions recorded yet.</p>}
              {data.activity_logs.map((event) => {
                const step = journey?.eventSteps.get(event.id);
                return (
                  <LogEntry
                    event={event}
                    key={event.id}
                    selected={selected === step}
                    select={step ? () => selectStep(step, true) : undefined}
                  />
                );
              })}
            </section>
          </div>
        </>
      )}
    </Drawer>
  );
}
