import { useEffect, useRef, useState } from "react";
import { Link, useBlocker, useNavigate, useParams } from "react-router";
import {
  ArrowDown,
  ArrowLeft,
  Check,
  ChevronDown,
  Clock3,
  Flag,
  GitBranch,
  MessageCircle,
  MessageSquareWarning,
  Plus,
  Save,
  Send,
  Sparkles,
  Trash2,
  WandSparkles,
} from "lucide-react";
import type { WorkflowDefinition as Graph, Channel } from "@outreach/shared";
import { api, type Campaign } from "./lib/api";
import { useAction, useWorkspace } from "./lib/data";
import {
  duration,
  generatedDraft,
  initial,
  insert,
  paths,
  remove,
  route,
  stepName,
  terminalLabel,
  steps,
  toSeconds,
  units,
  validate,
  type Step,
  type Unit,
} from "./lib/workflow";
import { Empty, ErrorLine, Heading, channels } from "./ui";
import { JourneyTrack } from "./JourneyTrack";
import { buildRunJourney } from "./lib/journey";

const icons = {
  send: Send,
  wait: Clock3,
  await_reply: MessageCircle,
  review: MessageSquareWarning,
  end: Flag,
};
const pathNames = {
  next: "Next step",
  on_failure: "On delivery failure",
  reply: "On reply",
  timeout: "On timeout",
};
const examples = [
  [
    "Book an intro call",
    "Send a Discord DM with email as backup if DMs are closed. Wait two days for a reply, then follow up by email. Stop once an intro call is booked.",
  ],
  [
    "Invite to an event",
    "Invite the streamer by email with Discord as backup. If they haven’t replied in 3 days, send one reminder on Discord, then finish.",
  ],
  [
    "Check availability",
    "Ask about availability for a sponsored stream by Discord, fall back to email, then wait 24 hours for a reply.",
  ],
] as const;

function Duration({
  seconds,
  set,
  label,
}: {
  seconds: number;
  set: (seconds: number) => void;
  label: string;
}) {
  const [unit, change] = useState<Unit>(() => duration(seconds).unit);
  return (
    <div className="fields">
      <label>
        {label}
        <input
          type="number"
          min="1"
          step="1"
          value={seconds ? seconds / units[unit] : ""}
          onChange={(e) => set(toSeconds(Number(e.target.value), unit))}
        />
      </label>
      <label>
        Unit
        <select
          value={unit}
          onChange={(e) => {
            const next = e.target.value as Unit;
            change(next);
            set(toSeconds(seconds / units[unit], next));
          }}
        >
          {Object.keys(units).map((key) => (
            <option key={key}>{key}</option>
          ))}
        </select>
      </label>
    </div>
  );
}
function Message({ node, patch }: { node: Step; patch: (p: Partial<Step>) => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  function variable(text: string) {
    const el = input.current!;
    const cursor = el.selectionStart + text.length;
    patch({ template: el.value.slice(0, el.selectionStart) + text + el.value.slice(el.selectionEnd) });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  }
  return (
    <>
      <div className="fields">
        <label>
          Channel
          <select
            value={node.channel}
            onChange={(e) => {
              const channel = e.target.value as Channel;
              patch({
                channel,
                fallbackChannel: node.fallbackChannel === channel ? undefined : node.fallbackChannel,
              });
            }}
          >
            <option value="discord">Discord DM</option>
            <option value="email">Email</option>
            <option disabled>SMS (Coming soon)</option>
          </select>
        </label>
        <label>
          Fallback channel
          <select
            value={node.fallbackChannel ?? ""}
            onChange={(e) => patch({ fallbackChannel: (e.target.value as Channel) || undefined })}
          >
            <option value="">None</option>
            {Object.entries(channels).map(([id, name]) => (
              <option key={id} value={id} disabled={id === node.channel}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Message
        <textarea
          ref={input}
          rows={3}
          placeholder="Write your message…"
          value={node.template ?? ""}
          onChange={(e) => patch({ template: e.target.value })}
        />
      </label>
      <div className="chips">
        Insert{" "}
        {["{{name}}", "{{goal}}"].map((v) => (
          <button key={v} onClick={() => variable(v)}>
            {v}
          </button>
        ))}
        <span className="pill ml-auto" aria-disabled>
          SMS · Coming soon
        </span>
      </div>
    </>
  );
}
function AddStep({ add }: { add: (type: Step["type"]) => void }) {
  return (
    <div className="addStep btn">
      <Plus />
      Add step
      <ChevronDown />
      <select aria-label="Add step" value="" onChange={(e) => add(e.target.value as Step["type"])}>
        <option value="" disabled>
          Add step
        </option>
        {Object.entries(steps).map(([type, label]) => (
          <option value={type} key={type}>
            {label}
          </option>
        ))}
      </select>
    </div>
  );
}
function Editor({ source }: { source?: Campaign }) {
  const { refresh, notify } = useWorkspace();
  const navigate = useNavigate();
  const [form, setForm] = useState(() => ({
    name: source?.name ?? "",
    goal: source?.goal ?? "",
    workflow_json: source?.workflow_json ?? initial,
  }));
  const { name, goal, workflow_json: graph } = form;
  const manual = useRef({ name: source?.name ?? "", goal: source?.goal ?? "" });
  const [prompt, setPrompt] = useState("");
  const [generation, setGeneration] = useState(0);
  const [repair, setRepair] = useState(false);
  const [dirty, setDirty] = useState(false);
  const saved = useRef(false);
  const generate = useAction();
  const save = useAction();
  const errors = validate(graph);
  const busy = generate.pending || save.pending;
  const valid = errors.length === 0 && !!name.trim() && !!goal.trim();
  const blocker = useBlocker(() => !saved.current && (busy || dirty));
  useEffect(() => {
    if (blocker.state === "blocked") {
      if (!busy && window.confirm("Discard your unsaved workflow changes?")) blocker.proceed();
      else blocker.reset();
    }
  }, [blocker, busy]);
  useEffect(() => {
    if (!dirty) return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function update(g: Graph) {
    setDirty(true);
    setForm({ ...form, workflow_json: g });
  }
  function draft() {
    if (
      (dirty || source) &&
      !window.confirm(
        "Replace this draft with a generated workflow? Your saved campaign will stay unchanged until you save.",
      )
    )
      return;
    void generate.run(async () => {
      const data = await api.generate(prompt.trim(), manual.current.goal.trim() || undefined);
      setForm(generatedDraft(data, manual.current));
      setDirty(true);
      setGeneration((g) => g + 1);
      setRepair(data.repairAttempted);
    });
  }
  function submit() {
    void save.run(async () => {
      await api.saveCampaign({ name: name.trim(), goal: goal.trim(), workflow_json: graph }, source?.id);
      saved.current = true;
      refresh();
      notify("Campaign saved");
      void navigate("/campaigns");
    });
  }
  return (
    <>
      <Link className="textlink mb-4" to="/campaigns">
        <ArrowLeft />
        Campaigns
      </Link>
      <Heading
        title="Workflow studio"
        description={
          source
            ? "Changes apply to new enrollments only."
            : "Design your sequence, then review every step before you enroll."
        }
      >
        <button className="btn primary" disabled={!valid || busy} onClick={submit}>
          <Save />
          {save.pending ? "Saving…" : "Save campaign"}
        </button>
      </Heading>
      <fieldset disabled={busy} className="stack min-w-0">
        <ErrorLine error={save.error} />
        <section className="panel generator">
          <h2>
            <Sparkles />
            Draft with Gemini
          </h2>
          <textarea
            rows={2}
            value={prompt}
            aria-label="Outreach description"
            placeholder="Describe your outreach sequence in plain English…"
            onChange={(e) => setPrompt(e.target.value)}
          />
          <div className="chips">
            Try{" "}
            {examples.map(([title, value]) => (
              <button key={title} onClick={() => setPrompt(value)}>
                {title}
              </button>
            ))}
          </div>
          <div className="generateRow">
            <span className="mr-auto">
              Set a goal below to guide Gemini, or leave it blank for a suggestion.
            </span>
            <button className="btn dark" disabled={!prompt.trim()} onClick={draft}>
              <WandSparkles />
              {generate.pending ? "Generating…" : "Generate workflow"}
            </button>
          </div>
          <ErrorLine error={generate.error} />
          {generation > 0 && (
            <span role="status" className="pill completed">
              <Check />
              {repair ? "Automatically repaired by Gemini · Review before saving" : "Draft ready to review"}
            </span>
          )}
        </section>
        <div className="fields panel basics">
          <label>
            Campaign name
            <input
              placeholder="e.g. Creator partnerships"
              value={name}
              onChange={(e) => {
                manual.current.name = e.target.value;
                setForm({ ...form, name: e.target.value });
                setDirty(true);
              }}
            />
          </label>
          <label>
            Campaign goal
            <input
              placeholder="e.g. Book an intro call"
              value={goal}
              onChange={(e) => {
                manual.current.goal = e.target.value;
                setForm({ ...form, goal: e.target.value });
                setDirty(true);
              }}
            />
          </label>
        </div>
        <JourneyTrack
          key={generation}
          mode="preview"
          journey={buildRunJourney(graph, undefined, [], [], { goal })}
          onSelect={(id) =>
            document.getElementById("step-" + graph.nodes.findIndex((n) => n.id === id))?.scrollIntoView()
          }
        />
        <div className="studio">
          <div className="outlinePanel panel">
            <h2>
              Sequence <span className="count">{graph.nodes.length}</span>
            </h2>
            {graph.nodes.map((n, i) => (
              <button
                key={n.id}
                onClick={() => document.getElementById("step-" + i)?.scrollIntoView()}
                className={errors.some((e) => e.nodeId === n.id) ? "danger" : ""}
              >
                {stepName(n, i)}
                {n.id === graph.startNodeId && <Flag />}
              </button>
            ))}
            <AddStep add={(type) => update(insert(graph, type))} />
            <small>
              {errors.length
                ? errors.length + (errors.length === 1 ? " issue to resolve" : " issues to resolve")
                : !valid
                  ? "Add a name and goal to save."
                  : "Ready to save"}
            </small>
          </div>
          <div className="min-w-0" key={generation}>
            {!graph.nodes.length && (
              <Empty title="Add a starting step">
                <AddStep add={(type) => update(insert(graph, type))} />
              </Empty>
            )}
            {graph.nodes.map((node, index) => {
              const Icon = icons[node.type];
              const issues = errors.filter((e) => e.nodeId === node.id);
              function patch(data: Partial<Step>) {
                update({ ...graph, nodes: graph.nodes.map((n) => (n === node ? { ...n, ...data } : n)) });
              }
              return (
                <div key={node.id} id={"step-" + index} className="step">
                  <article className={"panel stack " + (issues.length ? "invalid" : "")}>
                    <header>
                      <h2>
                        <span className="symbol active">
                          <Icon />
                        </span>
                        {index + 1}. {node.type === "end" ? terminalLabel(node) : steps[node.type]}
                      </h2>
                      {graph.startNodeId === node.id ? (
                        <span className="pill completed">
                          <Flag />
                          Start
                        </span>
                      ) : (
                        <button
                          className="textlink"
                          onClick={() => update({ ...graph, startNodeId: node.id })}
                        >
                          Set start step
                        </button>
                      )}
                      <button
                        className="icon danger"
                        aria-label={"Delete step " + (index + 1)}
                        title="Delete step"
                        onClick={() => {
                          if (!node.template || window.confirm("Delete this message and its routing?"))
                            update(remove(graph, node.id));
                        }}
                      >
                        <Trash2 />
                      </button>
                    </header>
                    {node.type === "send" && <Message node={node} patch={patch} />}
                    {node.type === "wait" && (
                      <Duration
                        label="Wait for"
                        seconds={node.waitSeconds ?? 0}
                        set={(value) => patch({ waitSeconds: value })}
                      />
                    )}
                    {node.type === "await_reply" && (
                      <Duration
                        label="Reply timeout"
                        seconds={node.timeoutSeconds ?? 0}
                        set={(value) => patch({ timeoutSeconds: value })}
                      />
                    )}
                    {node.type === "review" && <p>Pause outreach until someone reviews the conversation.</p>}
                    {node.type === "end" && (
                      <label>
                        End outcome
                        <select
                          value={node.outcome ?? "completed"}
                          onChange={(e) => patch({ outcome: e.target.value as Step["outcome"] })}
                        >
                          <option value="completed">Mark the goal as completed</option>
                          <option value="stopped">Stop without completing the goal</option>
                          <option value="failed">Stop as failed without completing the goal</option>
                        </select>
                      </label>
                    )}
                    {paths[node.type].map((trigger) => {
                      const edge = graph.edges.find((e) => e.from === node.id && e.trigger === trigger);
                      return (
                        <div className="branch" key={trigger}>
                          <label>
                            <span>
                              <GitBranch />
                              {pathNames[trigger]}
                            </span>
                            <select
                              value={edge?.to ?? ""}
                              onChange={(e) => update(route(graph, node.id, trigger, e.target.value))}
                            >
                              <option value="">
                                {trigger === "on_failure" ? "No failure path" : "Choose step"}
                              </option>
                              {graph.nodes.map(
                                (n, i) =>
                                  n.id !== node.id && (
                                    <option key={n.id} value={n.id}>
                                      {stepName(n, i)}
                                    </option>
                                  ),
                              )}
                            </select>
                          </label>
                          <AddStep add={(type) => update(insert(graph, type, node.id, trigger))} />
                        </div>
                      );
                    })}
                    {issues.map((issue, i) => (
                      <ErrorLine key={i} error={issue.reason} />
                    ))}
                  </article>
                  {index < graph.nodes.length - 1 && (
                    <div className="connector">
                      {graph.edges.some((e) => e.from === node.id && e.to === graph.nodes[index + 1]?.id) && (
                        <ArrowDown />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            <ErrorLine error={save.error} />
            <footer>
              <button className="btn primary" disabled={!valid} onClick={submit}>
                <Save />
                Save campaign
              </button>
            </footer>
          </div>
        </div>
      </fieldset>
    </>
  );
}
export function Studio() {
  const { id } = useParams();
  const { campaigns, ready } = useWorkspace();
  const source = campaigns.find((c) => c.id === id);
  if (!source && id !== "new")
    return (
      <Empty title={ready ? "Campaign not found" : "Campaign unavailable"}>
        <Link to="/campaigns" className="btn">
          Back to campaigns
        </Link>
      </Empty>
    );
  return <Editor key={id} source={source} />;
}
