import { useState, type ReactNode } from "react";
import { AlarmClock, CircleAlert, Send, Sparkles } from "lucide-react";
import type { Channel, Continuation, NextMove } from "@outreach/shared";
import { channels } from "./ui";

const actions = {
  send_reply_and_wait: "Reply and wait",
  snooze_recheck: "Snooze and recheck",
  verify_goal_met: "Verify goal",
  confirm_opt_out: "Confirm opt-out",
  manual_handoff: "Review manually",
};
const delays = [
  [0, "None"],
  [60, "1m (Test)"],
  [14400, "4h"],
  [86400, "24h"],
  [259200, "3d"],
] as const;

function closest(seconds?: number | null) {
  if (!seconds) return 0;
  return delays
    .slice(1)
    .reduce((best, [s]) => (Math.abs(s - seconds) < Math.abs(best - seconds) ? s : best), 60 as number);
}

interface Props {
  move?: NextMove | null;
  channel: Channel;
  disabled: boolean;
  submit: (data: Omit<Continuation, "expectedEventId">) => void;
  children: ReactNode;
}

export function NextMoveCard({ move, channel: initial, disabled, submit, children }: Props) {
  const [draft, setDraft] = useState(move?.suggestedReplyDraft ?? "");
  const [channel, setChannel] = useState(initial);
  const [backup, setBackup] = useState(false);
  const [delay, setDelay] = useState(closest(move?.suggestedDelaySeconds));
  const [followUp, setFollowUp] = useState(false);
  const [copy, setCopy] = useState("");
  const later = delay > 0 && followUp;
  const missingCopy = later && !copy.trim();
  const other = channel === "discord" ? "email" : "discord";
  const recommended = move?.recommendedAction;

  function approve(sendNow: boolean) {
    const message = (body: string): NonNullable<Continuation["reply"]> => ({
      body: body.trim(),
      channel,
      fallbackChannel: backup ? other : undefined,
    });
    submit({
      reply: sendNow ? message(draft) : undefined,
      recheck: !delay
        ? undefined
        : later
          ? { mode: "send_followup", delaySeconds: delay, message: message(copy) }
          : { mode: "review_reminder", delaySeconds: delay },
    });
  }

  return (
    <fieldset
      disabled={disabled}
      className="nextMove grid min-w-0 gap-4 border-t border-stone-200 p-4 sm:p-5"
    >
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2>Next move</h2>
          {move && (
            <span className="pill completed">
              <Sparkles />
              {actions[move.recommendedAction]}
            </span>
          )}
        </div>
        <p>
          {move?.summaryLine ??
            "Automatic suggestion unavailable — read the reply below and pick your next step"}
        </p>
      </div>
      {move?.needsManualInfo && (
        <div className="flex items-center gap-2 text-amber-900">
          <span className="pill waiting">
            <CircleAlert />
            Missing details
          </span>
          {move.missingInfoHint || "Fill in any missing information before sending."}
        </div>
      )}
      <label>
        Your reply
        <textarea
          rows={3}
          maxLength={2000}
          value={draft}
          placeholder="Write a reply…"
          onChange={(e) => setDraft(e.target.value)}
        />
      </label>
      <div className="fields items-end">
        <label>
          Channel
          <select value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
            <option value="discord">Discord DM</option>
            <option value="email">Email</option>
          </select>
        </label>
        <label className="backupChoice">
          <input type="checkbox" checked={backup} onChange={(e) => setBackup(e.target.checked)} />
          Use {channels[other]} if delivery fails
        </label>
      </div>
      <div className="chips" role="group" aria-label="Check-in delay">
        <strong>Check in</strong>
        {delays.map(([seconds, text]) => (
          <button
            key={seconds}
            type="button"
            aria-pressed={delay === seconds}
            onClick={() => setDelay(seconds)}
          >
            {text}
          </button>
        ))}
      </div>
      {delay > 0 && (
        <div className="grid gap-3 rounded-lg bg-stone-50 p-3">
          <label>
            If there’s no new reply
            <select
              value={followUp ? "send" : "review"}
              onChange={(e) => setFollowUp(e.target.value === "send")}
            >
              <option value="review">Reminder only</option>
              <option value="send">Send a follow-up</option>
            </select>
          </label>
          {later && (
            <label>
              Follow-up via {channels[channel]}
              <textarea
                rows={2}
                value={copy}
                maxLength={2000}
                placeholder="Write the message to send later…"
                onChange={(e) => setCopy(e.target.value)}
              />
            </label>
          )}
          <small>{!later && "No message will be sent at check-in. "}A new reply cancels this check-in.</small>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          className={"btn" + (recommended === "send_reply_and_wait" ? " primary" : "")}
          disabled={!draft.trim() || missingCopy}
          onClick={() => approve(true)}
        >
          <Send />
          {later ? "Send reply & approve follow-up" : delay ? "Send reply & schedule check-in" : "Send reply"}
        </button>
        <button
          className={"btn" + (recommended === "snooze_recheck" ? " dark" : "")}
          disabled={!delay || missingCopy}
          onClick={() => approve(false)}
        >
          <AlarmClock />
          {later ? "Approve follow-up only" : "Snooze without sending"}
        </button>
      </div>
      <div className="flex flex-wrap gap-2 border-t border-stone-200 pt-4">{children}</div>
    </fieldset>
  );
}
