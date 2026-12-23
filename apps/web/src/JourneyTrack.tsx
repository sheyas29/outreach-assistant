import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  CircleAlert,
  CircleDashed,
  Clock3,
  Flag,
  Gamepad2,
  GitBranch,
  Mail,
  MessageCircle,
  MessageSquareWarning,
  Send,
  Route,
  SkipForward,
  Timer,
  UserMinus,
  XCircle,
} from "lucide-react";
import { api, type Activity, type Campaign, type Enrollment } from "./lib/api";
import { useResource, useWorkspace } from "./lib/data";
import {
  buildRunJourney,
  channelName,
  countdown,
  type Journey,
  type JourneyNode,
  type JourneyState,
} from "./lib/journey";
import { time } from "./ui";
import { WorkflowDiagram } from "./WorkflowDiagram";

const stepIcons = {
  wait: Clock3,
  await_reply: MessageCircle,
  review: MessageSquareWarning,
  end: Flag,
  send: Mail,
  human_reply: Send,
  wait_recheck: Clock3,
};
const statusIcons = {
  done: CheckCircle2,
  active: ArrowRight,
  countdown: Timer,
  listening: MessageCircle,
  review: MessageSquareWarning,
  planned: Circle,
  skipped: SkipForward,
  cancelled: CircleDashed,
  completed: CheckCircle2,
  stopped: CircleDashed,
  opted_out: UserMinus,
  failed: XCircle,
};
const tones: Record<JourneyState, string> = {
  done: "text-emerald-700",
  completed: "text-emerald-700",
  active: "text-teal-700",
  countdown: "text-teal-700",
  listening: "text-teal-700",
  review: "text-amber-800",
  planned: "text-slate-500",
  skipped: "text-slate-500",
  cancelled: "text-slate-500",
  stopped: "text-slate-700",
  opted_out: "text-slate-700",
  failed: "text-red-700",
};

function Connector({ node, next, fraction }: { node: JourneyNode; next: JourneyNode; fraction?: number }) {
  const done = node.state === "done";
  const dashed = ["cancelled", "skipped"].includes(next.state) || node.state === "skipped";
  if (node.state === "failed" && !dashed) {
    return (
      <svg width="38" height="88" aria-hidden className="text-teal-600">
        <path
          d="M0 44 Q19 82 38 44"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray="4 3"
        />
      </svg>
    );
  }
  return (
    <svg className="mt-[36px]" width="38" height="16" aria-hidden>
      <path
        d="M0 8H38"
        strokeWidth="2"
        strokeDasharray={dashed ? "4 4" : undefined}
        stroke="currentColor"
        className={dashed ? "text-slate-300" : done ? "text-emerald-300" : "text-slate-200"}
      />
      {!dashed && fraction !== undefined && (
        <path
          d="M0 8H38"
          pathLength="1"
          stroke="currentColor"
          strokeWidth="3"
          className="journeyProgress text-teal-600"
          strokeDasharray="1"
          strokeDashoffset={1 - fraction}
        />
      )}
    </svg>
  );
}

function Detour({ node }: { node: JourneyNode }) {
  const { review, fallback } = node;
  return (
    <>
      {fallback && (
        <span className="journeyDetour text-teal-700">
          <svg width="146" height="29" aria-hidden>
            <path
              d="M19 0 Q19 17 36 17 H109 Q126 17 126 0"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeDasharray="4 3"
            />
            <path d="M122 6l4-5 4 5" fill="none" stroke="currentColor" />
          </svg>
          <span className="block rounded-lg bg-teal-50 px-2 py-2">
            <strong className="block">
              {channelName[fallback.channel]} {fallback.sent ? "sent" : "backup"}
            </strong>
            {fallback.closed ? "DMs closed" : "Switched channels"}
          </span>
        </span>
      )}
      {review && (
        <span className="journeyDetour text-amber-800">
          <svg width="82" height="26" aria-hidden>
            <path
              d="M24 0 Q24 13 38 13 H56 Q70 13 70 26"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
            />
          </svg>
          <span className="block rounded-lg border border-amber-200 bg-amber-50 p-3">
            <strong className="flex items-center gap-1">
              <MessageCircle /> Reply
            </strong>
            <span className="my-1 line-clamp-3 text-[var(--ink)]">“{review.body}”</span>
            {review.confidence !== undefined && (
              <span>AI confidence {Math.round(review.confidence * 100)}%</span>
            )}
          </span>
        </span>
      )}
    </>
  );
}

interface Props {
  journey: Journey;
  mode?: "preview" | "live";
  selected?: string;
  onSelect?: (id: string) => void;
  children?: React.ReactNode;
}

export function JourneyTrack({ journey, mode = "live", selected, onSelect, children }: Props) {
  const { graph, nodes, headline, state, index } = journey;
  const preview = mode === "preview";
  const Icon = preview ? GitBranch : statusIcons[state];
  const [now, setNow] = useState(Date.now);
  const [expanded, setExpanded] = useState(false);
  const [tip, setTip] = useState<{ id: string; text: string; left: number; above: boolean }>();
  const tipId = useId();
  const rail = useRef<HTMLDivElement>(null);
  const timer = nodes[index]?.timer;
  const end = timer?.end;
  useEffect(() => {
    if (!end) return;
    setNow(Date.now());
    const interval = window.setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= end) window.clearInterval(interval);
    }, 1000);
    return () => window.clearInterval(interval);
  }, [end]);
  const active = nodes.findIndex((n) => n.step.id === selected);
  useEffect(() => {
    const el = rail.current;
    const item = el?.children[active < 0 ? index : active] as HTMLElement | undefined;
    if (!el || !item || preview) return;
    el.scrollLeft = item.offsetLeft - (el.clientWidth - item.offsetWidth) / 2;
  }, [index, active, preview]);
  function showTip(button: HTMLElement, node: JourneyNode) {
    const text = node.preview;
    if (!text) return;
    const box = button.getBoundingClientRect();
    const rect = rail.current!.getBoundingClientRect();
    const width = Math.min(300, rect.width);
    setTip({
      id: node.step.id,
      text,
      above: box.top > 215,
      left: Math.max(0, Math.min(rect.width - width, box.left - rect.left + (box.width - width) / 2)),
    });
  }
  return (
    <section aria-label={preview ? "Journey preview" : "Live journey"} className="journey panel min-w-0">
      <div className={`journeyVerdict flex items-center gap-3 ${tones[state]}`} data-state={state}>
        <Icon />
        <div className="flex flex-wrap items-baseline gap-x-2">
          <strong>{headline}</strong>
          {timer && <span className="text-[12px]">{time(new Date(timer.end).toISOString())}</span>}
        </div>
      </div>
      <div className="relative">
        <div
          ref={rail}
          className="relative flex items-start overflow-x-auto px-5 py-5"
          onScroll={() => setTip(undefined)}
        >
          {nodes.map((node, i) => {
            const { step, state, title, label } = node;
            const StepIcon =
              step.type === "send" && step.channel === "discord" ? Gamepad2 : stepIcons[step.type];
            const StateIcon = statusIcons[state];
            const clock = node.timer && countdown(node.timer, now);
            const next = nodes[i + 1];
            return (
              <div key={step.id} className="flex shrink-0 items-start">
                <button
                  type="button"
                  className="journeyStep"
                  data-state={state}
                  aria-pressed={!preview && onSelect ? selected === step.id : undefined}
                  aria-current={!preview && i === index ? "step" : undefined}
                  aria-describedby={tip?.id === step.id ? tipId : undefined}
                  onMouseEnter={(e) => showTip(e.currentTarget, node)}
                  onFocus={(e) => showTip(e.currentTarget, node)}
                  onMouseLeave={() => setTip(undefined)}
                  onBlur={() => setTip(undefined)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && tip) {
                      e.preventDefault();
                      setTip(undefined);
                    }
                  }}
                  onClick={() => {
                    setTip(undefined);
                    onSelect?.(step.id);
                  }}
                >
                  <span className="journeyCard">
                    <span className="flex items-center gap-2 font-semibold">
                      <StepIcon />
                      {title}
                    </span>
                    <span className={`flex items-center gap-1.5 text-[12px] font-medium ${tones[state]}`}>
                      <StateIcon />
                      {clock?.text ?? label}
                    </span>
                    {node.runtime && clock && (
                      <span className="h-1 overflow-hidden rounded-full bg-teal-100">
                        <span
                          className="block h-full bg-teal-600 transition-[width] duration-1000 ease-linear"
                          style={{ width: clock.fraction * 100 + "%" }}
                        />
                      </span>
                    )}
                  </span>
                  {node.runtime && (
                    <span className="mt-2 inline-block rounded-full bg-stone-100 px-2 py-1 text-[11px] text-stone-600">
                      Added from reply
                    </span>
                  )}
                  <Detour node={node} />
                </button>
                {next && <Connector node={node} next={next} fraction={clock?.fraction} />}
              </div>
            );
          })}
          {!nodes.length && (
            <p>{preview ? "Choose a starting step to preview the sequence." : "Workflow unavailable."}</p>
          )}
        </div>
        {tip && (
          <div
            id={tipId}
            role="tooltip"
            style={{ left: tip.left, ...(tip.above ? { bottom: "calc(100% - 8px)" } : { top: 112 }) }}
            className="pointer-events-none absolute z-10 w-[300px] max-w-full rounded-lg bg-stone-800 p-3 text-[13px] text-white shadow-lg"
          >
            <span className="line-clamp-5">{tip.text}</span>
          </div>
        )}
      </div>
      {children}
      <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
        <summary>View full workflow</summary>
        {expanded && <WorkflowDiagram journey={journey} onSelect={onSelect} selected={selected} />}
        {expanded && (
          <details>
            <summary>Inspect raw JSON</summary>
            <pre>
              {JSON.stringify({ ...graph, continuations: nodes.flatMap((n) => n.runtime ?? []) }, null, 2)}
            </pre>
          </details>
        )}
      </details>
    </section>
  );
}

// One bounded request per list, independent of the number of enrollments.
export function useJourneyEvents(alwaysLive = false) {
  const { revision, live } = useWorkspace();
  const { data, error } = useResource(api.activity, revision, live || alwaysLive);
  const grouped = new Map<string, Activity[]>();
  for (const event of data ?? []) {
    if (!event.enrollment_id) continue;
    const events = grouped.get(event.enrollment_id) ?? [];
    events.unshift(event);
    grouped.set(event.enrollment_id, events);
  }
  return { grouped, error };
}

function actionHint(hint: Enrollment["review_hint"]) {
  switch (hint?.recommendedAction) {
    case "send_reply_and_wait":
      return "Draft ready";
    case "verify_goal_met":
      return "Check goal";
    case "confirm_opt_out":
      return "Opt-out?";
    case "snooze_recheck": {
      const seconds = hint.suggestedDelaySeconds;
      if (!seconds) return "Snooze suggested";
      return "Snooze " + (seconds >= 3600 ? Math.round(seconds / 3600) + "h" : Math.ceil(seconds / 60) + "m");
    }
    default:
      return "Needs review";
  }
}

export function JourneyMicroStepper({
  run,
  campaign,
  events,
}: {
  run: Enrollment;
  campaign?: Campaign;
  events?: Activity[];
}) {
  const graph = run.context_json.workflow ?? campaign?.workflow_json;
  if (!graph)
    return (
      <span className="flex gap-1">
        <CircleAlert /> Workflow unavailable
      </span>
    );
  const model = buildRunJourney(graph, run, [], events);
  const Icon = statusIcons[model.state];
  const start = Math.max(0, Math.min(model.index - 3, model.nodes.length - 7));
  const current = model.nodes[model.index];
  return (
    <span
      className="microJourney flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] font-medium"
      title={model.headline + (current && !run.context_json.runtimeStepId ? " · " + current.title : "")}
    >
      <span aria-hidden className="flex items-center gap-1">
        {model.nodes.slice(start, start + 7).map((n) => (
          <span key={n.step.id} className={tones[n.state]} data-state={n.state} />
        ))}
      </span>
      <span className={`inline-flex items-center gap-1.5 ${tones[model.state]}`}>
        <Icon />
        {model.summary}
      </span>
      {model.state === "review" && <span className="pill waiting">{actionHint(run.review_hint)}</span>}
      {model.viaBackup && (
        <span className="inline-flex items-center gap-1 text-teal-700">
          <Route />
          Fallback
        </span>
      )}
    </span>
  );
}
