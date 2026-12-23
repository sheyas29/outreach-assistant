import { discordIdError, isDiscordId, requiresDiscord } from "@outreach/shared";
import { useState } from "react";
import { Link } from "react-router";
import { UserPlus, Mail, Gamepad2, GitBranch, Pencil, ArrowRight, Users, CheckCircle2 } from "lucide-react";
import { api, type Streamer } from "./lib/api";
import { useAction, useWorkspace, type EnrollmentChoice } from "./lib/data";
import { Avatar, Drawer, Empty, ErrorLine, Heading, NewCampaign, SearchBox } from "./ui";
import { JourneyMicroStepper, useJourneyEvents } from "./JourneyTrack";

export function Campaigns() {
  const { campaigns, enrollments, enroll, ready, streamers, inspect } = useWorkspace();
  const { grouped, error } = useJourneyEvents(true);
  const people = new Map(streamers.map((s) => [s.id, s.name]));
  return (
    <>
      <Heading title="Campaigns" description="Build outreach sequences and track progress toward each goal.">
        <NewCampaign />
      </Heading>
      {!campaigns.length && ready && (
        <div className="panel">
          <Empty
            title="Create your first campaign"
            description="Describe your outreach to Gemini or build a sequence step by step."
          >
            <NewCampaign />
          </Empty>
        </div>
      )}
      <ErrorLine error={error && "Recent activity unavailable. Some fallback indicators may be missing."} />
      <div className="campaignGrid">
        {campaigns.map((c) => {
          const rows = enrollments.filter((e) => e.campaign_id === c.id);
          const channels = new Set(c.workflow_json.nodes.flatMap((n) => [n.channel, n.fallbackChannel]));
          return (
            <article className="panel campaign" key={c.id}>
              <div className="flex items-center gap-2">
                <span className="pill">
                  <GitBranch />
                  {c.workflow_json.nodes.length} steps
                </span>
                {channels.has("discord") && (
                  <span className="pill awaiting_reply">
                    <Gamepad2 />
                    Discord
                  </span>
                )}
                {channels.has("email") && (
                  <span className="pill active">
                    <Mail />
                    Email
                  </span>
                )}
              </div>
              <h2>
                <Link to={"/campaigns/" + c.id}>{c.name}</Link>
              </h2>
              <p>{c.goal}</p>
              <div className="metrics">
                <span>
                  <strong>
                    {rows.filter((e) => ["active", "waiting", "awaiting_reply"].includes(e.status)).length}
                  </strong>{" "}
                  Active
                </span>
                <span>
                  <strong>{rows.filter((e) => e.status === "completed").length}</strong> Completed
                </span>
              </div>
              {rows.length > 0 && (
                <details className="campaignJourneys" open={rows.length <= 3}>
                  <summary>Streamer journeys ({rows.length})</summary>
                  {rows.map((run) => (
                    <button
                      key={run.id}
                      className="flex w-full items-center justify-between gap-3 py-3 text-left"
                      onClick={() => inspect(run.id)}
                    >
                      <span className="min-w-0 flex-1 text-[var(--ink)]">
                        {people.get(run.streamer_id) ?? "Unknown streamer"}
                      </span>
                      <JourneyMicroStepper run={run} campaign={c} events={grouped.get(run.id)} />
                    </button>
                  ))}
                </details>
              )}
              <footer>
                <Link className="btn" to={"/campaigns/" + c.id}>
                  <Pencil />
                  Edit workflow
                </Link>
                <button className="btn dark" onClick={() => enroll({ campaign: c.id })}>
                  <UserPlus />
                  Enroll streamers
                </button>
              </footer>
            </article>
          );
        })}
      </div>
    </>
  );
}
function matches(s: Streamer, q: string) {
  return [s.name, s.email, s.discord_id].join(" ").toLowerCase().includes(q.trim().toLowerCase());
}

export function Streamers() {
  const { streamers, enroll, ready } = useWorkspace();
  const [editing, edit] = useState<Streamer | null>();
  const [query, search] = useState("");
  const list = streamers.filter((s) => matches(s, query));
  const add = (
    <button className="btn primary" onClick={() => edit(null)}>
      <UserPlus />
      Add streamer
    </button>
  );
  return (
    <>
      <Heading title="Streamers" description="Manage your roster and see which channels are available.">
        <button className="btn" disabled={!streamers.length} onClick={() => enroll({})}>
          <Users />
          Enroll in campaign
        </button>
        {add}
      </Heading>
      <section className="panel">
        <div className="toolbar">
          <h2>
            Roster <span className="count">{ready ? list.length : "—"}</span>
          </h2>
          <SearchBox placeholder="Search name, Discord ID or email" value={query} set={search} />
        </div>
        <div className="row roster labels">
          <span>Streamer</span>
          <span>Discord user ID</span>
          <span>Email</span>
          <span>Actions</span>
        </div>
        {list.map((s) => (
          <div key={s.id} className="row roster">
            <b>
              <Avatar name={s.name} />
              {s.name}
            </b>
            <div>
              {s.discord_id}
              <span className={"pill " + (isDiscordId(s.discord_id) ? "completed" : s.discord_id ? "failed" : "waiting")}>
                <Gamepad2 />
                {isDiscordId(s.discord_id) ? "Discord ready" : s.discord_id ? "Invalid Discord ID" : "Discord missing"}
              </span>
            </div>
            <div>
              {s.email}
              <span className={"pill " + (s.email ? "completed" : "waiting")}>
                <Mail />
                {s.email ? "Email ready" : "Email missing"}
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="btn" onClick={() => edit(s)}>
                Edit
              </button>
              <button
                className="btn"
                aria-label={"Enroll " + s.name + " in campaign"}
                onClick={() => enroll({ streamer: s.id })}
              >
                Enroll <ArrowRight />
              </button>
            </div>
          </div>
        ))}
        {!list.length &&
          ready &&
          (query ? (
            <Empty title="No matching streamers">
              <button className="btn" onClick={() => search("")}>
                Clear search
              </button>
            </Empty>
          ) : (
            <Empty
              title="Start your roster"
              description="Add a streamer with a Discord ID or email address to start reaching out."
            >
              {add}
            </Empty>
          ))}
      </section>
      {editing !== undefined && (
        <StreamerForm
          streamer={editing}
          close={() => edit(undefined)}
          saved={() => {
            search("");
            edit(undefined);
          }}
        />
      )}
    </>
  );
}
export function DiscordField({ discord, setDiscord }: { discord: string; setDiscord: (id: string) => void }) {
  const invalidDiscord = !!discord.trim() && !isDiscordId(discord);
  return (
    <label>
      Discord user ID
      <input
        aria-invalid={invalidDiscord}
        value={discord}
        onChange={(e) => setDiscord(e.target.value)}
        placeholder="Numeric user ID"
        inputMode="numeric"
      />
      {invalidDiscord && <span role="alert">{discordIdError}</span>}
    </label>
  );
}

function StreamerForm({
  streamer,
  close,
  saved,
}: {
  streamer: Streamer | null;
  close: () => void;
  saved: () => void;
}) {
  const { refresh, notify } = useWorkspace();
  const { pending, error, run } = useAction();
  const [name, setName] = useState(streamer?.name ?? "");
  const [discord, setDiscord] = useState(streamer?.discord_id ?? "");
  const invalidDiscord = !!discord.trim() && !isDiscordId(discord);
  const [email, setEmail] = useState(streamer?.email ?? "");
  return (
    <Drawer title={streamer ? "Edit streamer" : "Add streamer"} close={close} busy={pending}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (invalidDiscord) return;
          void run(async () => {
            await api.saveStreamer(
              { name: name.trim(), email: email.trim() || null, discord_id: discord.trim() || null },
              streamer?.id,
            );
            refresh();
            saved();
            notify(streamer ? "Streamer updated" : "Streamer added");
          });
        }}
      >
        <label>
          Name
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Streamer name"
          />
        </label>
        <DiscordField discord={discord} setDiscord={setDiscord} />
        <label>
          Email
          <input
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            type="email"
            placeholder="name@example.com"
          />
        </label>
        {!email.trim() && !discord.trim() && <p>Add at least one contact method before sending outreach.</p>}
        <ErrorLine error={error} />
        <footer>
          <button type="button" className="btn" disabled={pending} onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={pending || invalidDiscord || !name.trim()}>
            {pending ? "Saving…" : "Save streamer"}
          </button>
        </footer>
      </form>
    </Drawer>
  );
}
export function Enroll({ choice, close }: { choice: EnrollmentChoice; close: () => void }) {
  const { campaigns, streamers, enrollments, refresh } = useWorkspace();
  const [campaign, setCampaign] = useState(choice.campaign ?? "");
  const [ids, select] = useState<string[]>(choice.streamer ? [choice.streamer] : []);
  const [query, search] = useState("");
  const graph = campaigns.find((c) => c.id === campaign)?.workflow_json;
  const blocked = streamers.filter((s) => graph && ids.includes(s.id) &&
    !enrollments.some((e) => e.campaign_id === campaign && e.streamer_id === s.id) &&
    requiresDiscord(graph, s));
  const [result, report] = useState<{ added: number; skipped: number }>();
  const { error, run, pending } = useAction();
  const list = streamers.filter((s) => matches(s, query));
  return (
    <Drawer title="Enroll in campaign" close={close} busy={pending}>
      {result ? (
        <Empty
          art={<CheckCircle2 className="text-emerald-600" size={36} />}
          title="Enrollment results"
          description={result.added + " newly enrolled · " + result.skipped + " already enrolled"}
        >
          <button className="btn" onClick={close}>
            Done
          </button>
          <Link className="btn primary" to="/" onClick={close}>
            View monitor
          </Link>
        </Empty>
      ) : !campaigns.length ? (
        <Empty title="Create a campaign first">
          <NewCampaign />
        </Empty>
      ) : !streamers.length ? (
        <Empty title="Add streamers first">
          <Link className="btn" to="/streamers">
            Open roster
          </Link>
        </Empty>
      ) : (
        <>
          <label>
            Campaign
            <select value={campaign} onChange={(e) => setCampaign(e.target.value)}>
              <option value="">Choose campaign</option>
              {campaigns.map((c) => (
                <option value={c.id} key={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <SearchBox placeholder="Search streamers" value={query} set={search} />
          <div className="selection">
            {list.map((s) => (
              <label key={s.id}>
                <input
                  type="checkbox"
                  checked={ids.includes(s.id)}
                  onChange={(e) =>
                    select(e.target.checked ? [...ids, s.id] : ids.filter((id) => id !== s.id))
                  }
                />
                <Avatar name={s.name} />
                <span>
                  {s.name}
                  <small>
                    {s.discord_id || "No Discord"} · {s.email || "No email"}
                  </small>
                </span>
              </label>
            ))}
            {!list.length && <p>No matches. Try a different name.</p>}
          </div>
          {blocked.length > 0 && (
            <p role="alert">
              A valid Discord user ID is required for {blocked.map((s) => s.name).join(", ")}. No usable email route is configured.
            </p>
          )}
          <p>
            Enrollment schedules outreach immediately. Streamers already in this campaign will be skipped.
          </p>
          <ErrorLine error={error} />
          <footer>
            <button
              className="btn primary"
              disabled={pending || !campaign || !ids.length || blocked.length > 0}
              onClick={() =>
                run(async () => {
                  const response = await api.enroll(campaign, ids);
                  report({ added: response.enrollments.length, skipped: response.skipped });
                  refresh();
                })
              }
            >
              {pending ? "Enrolling…" : "Enroll selected (" + ids.length + ")"}
            </button>
          </footer>
        </>
      )}
    </Drawer>
  );
}
