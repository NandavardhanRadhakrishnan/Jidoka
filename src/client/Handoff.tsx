import { useEffect, useState } from "react";
import { api, ApiError, type HandoffTarget } from "./api";

/**
 * The pick-up view: everything the human needs open, in one click. URLs open in
 * tabs, drafts are shown to copy, and commands can be launched in a terminal when
 * the server has one configured — otherwise they are copyable text.
 */
export function Handoff({
  taskId,
  targets,
  canLaunchTerminal,
  onHandoffChange,
  onTaskChanged,
}: {
  taskId: string;
  targets: HandoffTarget[];
  canLaunchTerminal: boolean;
  /** Called with the server's updated targets after an edit or send. */
  onHandoffChange?: (targets: HandoffTarget[]) => void;
  /** Called after a successful send, which completes the task. */
  onTaskChanged?: () => Promise<void>;
}) {
  const [status, setStatus] = useState<string | null>(null);

  if (!targets.length) return null;

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus(`${what} copied`);
    } catch {
      setStatus("could not copy — select the text instead");
    }
  }

  async function launch(label: string) {
    setStatus("opening a terminal…");
    try {
      await api.runCommand(taskId, label);
      setStatus("terminal opened");
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {targets.map((target, index) =>
        target.kind === "draft" && target.send ? (
          <SendableDraft
            key={`${target.label}-${index}`}
            taskId={taskId}
            target={target}
            targets={targets}
            onHandoffChange={onHandoffChange}
            onTaskChanged={onTaskChanged}
          />
        ) : (
        <div key={`${target.label}-${index}`} className="handoff-target">
          <span className="kind">{target.kind}</span>
          <span style={{ flex: 1, minWidth: 0 }}>{target.label}</span>

          {target.kind === "url" && (
            <a href={target.url} target="_blank" rel="noreferrer">
              open
            </a>
          )}

          {target.kind === "draft" && (
            <button className="btn btn-ghost" style={{ padding: 0, fontSize: 11 }} onClick={() => void copy(target.content, target.label)}>
              copy
            </button>
          )}

          {target.kind === "command" && (
            <span style={{ display: "flex", gap: 10 }}>
              <button className="btn btn-ghost" style={{ padding: 0, fontSize: 11 }} onClick={() => void copy(target.command, "command")}>
                copy
              </button>
              {canLaunchTerminal && (
                <button className="btn btn-ghost" style={{ padding: 0, fontSize: 11 }} onClick={() => void launch(target.label)}>
                  open in terminal
                </button>
              )}
            </span>
          )}
        </div>
        ),
      )}
      {status && (
        <p className="mono" style={{ fontSize: 11, color: "var(--color-neutral-700)", margin: 0 }}>
          {status}
        </p>
      )}
    </div>
  );
}

/** Opens every url target in its own tab; the browser may ask to allow popups. */
export function openUrlTargets(targets: HandoffTarget[]): void {
  for (const target of targets) {
    if (target.kind === "url") window.open(target.url, "_blank", "noreferrer");
  }
}

type SendableTarget = Extract<HandoffTarget, { kind: "draft" }>;

/**
 * A draft carrying a prepared tool call: editable until sent, and sent only
 * after the human has seen exactly which call and arguments will run. The
 * server owns the truth; this only reflects `target.send.status`.
 */
function SendableDraft({
  taskId,
  target,
  targets,
  onHandoffChange,
  onTaskChanged,
}: {
  taskId: string;
  target: SendableTarget;
  targets: HandoffTarget[];
  onHandoffChange: ((targets: HandoffTarget[]) => void) | undefined;
  onTaskChanged: (() => Promise<void>) | undefined;
}) {
  const send = target.send!;
  const [text, setText] = useState(target.content);
  // A new pass can replace this draft while the drawer is open; show what is stored.
  useEffect(() => setText(target.content), [target.content]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = send.status === "sent" || send.status === "sending";

  async function save(): Promise<HandoffTarget[] | null> {
    if (text === target.content) return targets;
    try {
      const result = await api.editDraft(taskId, target.label, text);
      onHandoffChange?.(result.handoff);
      return result.handoff;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  async function review() {
    setError(null);
    // Save first, so the confirmation shows what the server holds, not local text.
    if (await save()) setConfirming(true);
  }

  async function confirmSend() {
    setBusy(true);
    setError(null);
    try {
      // The server runs its own stored call; `send.input` is what this person
      // reviewed, and the server refuses if the stored draft no longer matches.
      const result = await api.sendDraft(taskId, target.label, send.input);
      onHandoffChange?.(result.handoff);
      setConfirming(false);
      await onTaskChanged?.();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      setConfirming(false);
      // Only a failed call is recorded on the draft (502); a refusal leaves it as it was.
      if (e instanceof ApiError && e.status === 502) {
        onHandoffChange?.(
          targets.map((t) =>
            t === target && t.kind === "draft" && t.send ? { ...t, send: { ...t.send, status: "failed", error: message } } : t,
          ),
        );
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="handoff-target" style={{ flexDirection: "column", alignItems: "stretch" }}>
      <div style={{ display: "flex", gap: 8 }}>
        <span className="kind">draft</span>
        <span style={{ flex: 1, minWidth: 0 }}>{target.label}</span>
        <span className="mono" style={{ fontSize: 11 }}>
          {send.status === "sent" ? `sent ${send.sentAt ?? ""}` : send.status === "sending" ? "sending…" : send.status === "failed" ? "failed" : "ready to send"}
        </span>
      </div>
      <textarea
        className="input"
        rows={6}
        value={text}
        readOnly={locked || confirming}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (!locked && !confirming) void save();
        }}
      />
      {confirming && !locked && (
        <div className="mono" style={{ fontSize: 11, display: "flex", flexDirection: "column", gap: 6 }}>
          <span>This will run {send.server}__{send.tool} with:</span>
          <pre style={{ margin: 0, whiteSpace: "pre-wrap" }}>{JSON.stringify(send.input, null, 2)}</pre>
          <span style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-primary" disabled={busy} onClick={() => void confirmSend()}>
              Confirm send
            </button>
            <button className="btn btn-secondary" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </span>
        </div>
      )}
      {!confirming && !locked && (
        <span style={{ display: "flex", gap: 8 }}>
          <button className="btn btn-primary" disabled={busy} onClick={() => void review()}>
            Send
          </button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => void navigator.clipboard.writeText(text)}>
            copy
          </button>
        </span>
      )}
      {(error || send.error) && !locked && <p className="error-text">{error ?? send.error}</p>}
    </div>
  );
}
