import { useCallback, useEffect, useState } from "react";
import type { Task } from "../domain/task";
import { splitToolName } from "../mcp/names";
import { api, type ChainView, type TypeWithRules } from "./api";
import { chainTag } from "./columns";
import { abandonConfirmText, chainStepView, writeToolsFromError } from "./chain";

/** The "Save as type…" control of a one-off chain: an existing type, or a new one by name. */
function SaveAsType({ taskId, onSaved }: { taskId: string; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [types, setTypes] = useState<TypeWithRules[]>([]);
  const [typeId, setTypeId] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [required, setRequired] = useState<string[] | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) void api.types().then(setTypes).catch(() => setTypes([]));
  }, [open]);

  const target = typeId ? { typeId } : { name: name.trim(), description: description.trim() };
  const ready = typeId !== "" || (name.trim() !== "" && description.trim() !== "");

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.promoteChain(taskId, target, required && acknowledged ? required : undefined);
      setOpen(false);
      setRequired(null);
      onSaved();
    } catch (e) {
      const needed = writeToolsFromError(e);
      if (needed) {
        setRequired(needed);
        setAcknowledged(false);
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button className="btn btn-secondary" style={{ alignSelf: "flex-start" }} onClick={() => setOpen(true)}>
        Save as type…
      </button>
    );
  }
  return (
    <div className="drawer-section">
      <div className="field">
        <label>Save this chain to</label>
        <select className="input" value={typeId} onChange={(e) => setTypeId(e.target.value)}>
          <option value="">(a new type)</option>
          {types.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </div>
      {typeId === "" && (
        <>
          <div className="field">
            <label>New type name</label>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label>What tasks of this type are</label>
            <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
        </>
      )}
      {required && (
        <label className="field" style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
          <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} style={{ marginTop: 3 }} />
          <span style={{ fontSize: 13 }}>
            I&apos;ve reviewed the write actions this rule can take:
            <span style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
              {required.map((tool) => (
                <span key={tool} className="tag tag-outline mono" style={{ fontSize: 10, display: "inline-flex", alignItems: "center", gap: 4 }}>
                  {splitToolName(tool).tool}
                  <span className="perm-badge perm-write">write</span>
                </span>
              ))}
            </span>
          </span>
        </label>
      )}
      {error && <div className="chain-stop-reason">{error}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="btn btn-primary" disabled={busy || !ready || (required !== null && !acknowledged)} onClick={() => void save()}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The chain a task belongs to: a "part of <parent>" link for a child, and for a
 * chain parent the stepper, the stop banner with Retry/Skip/Abandon, and (for a
 * one-off chain) "Save as type…". Renders nothing for a task outside a chain.
 */
export function ChainPanel({
  task,
  allTasks,
  onOpenTask,
  onChanged,
}: {
  task: Task;
  allTasks: Task[];
  onOpenTask: (taskId: string) => void;
  onChanged: () => Promise<void>;
}) {
  const [view, setView] = useState<ChainView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api.getChain(task.id));
    } catch {
      setView(null);
    }
  }, [task.id]);

  // The board refreshes `task` while the drawer is open, so follow its changes.
  useEffect(() => {
    void load();
  }, [load, task.updatedAt, task.state]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await onChanged();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const skip = () =>
    run(async () => {
      const first = await api.chainSkip(task.id);
      if ("warn" in first && window.confirm(`${first.message}\n\nSkip anyway?`)) await api.chainSkip(task.id, true);
    });

  const tag = chainTag(task, allTasks);
  const showChain = view !== null && view.kind !== null && view.steps.length > 0;
  if (!tag && !showChain) return null;

  return (
    <section className="drawer-section">
      {tag && (
        <button className="tag tag-neutral chain-tag" onClick={() => onOpenTask(tag.parentId)}>
          {tag.label}
        </button>
      )}
      {showChain && (
        <>
          <ol className="chain-stepper">
            {view.steps.map((step) => {
              const v = chainStepView(step.status);
              return (
                <li key={step.stepId} className={`chain-step ${v.cls}`}>
                  <span className="chain-step-dot mono">{step.index}</span>
                  <span className="chain-step-body">
                    {step.childTaskId ? (
                      <button className="chain-step-link" onClick={() => onOpenTask(step.childTaskId!)}>
                        {step.taskTypeName}
                      </button>
                    ) : (
                      <span className="chain-step-name">{step.taskTypeName}</span>
                    )}
                    <span className="mono chain-step-status">
                      {v.label}
                      {step.attempts > 1 ? ` · attempt ${step.attempts}` : ""}
                    </span>
                  </span>
                </li>
              );
            })}
          </ol>
          {view.stop && (
            <div className="triage">
              <div className="triage-why">This chain stopped</div>
              <div className="chain-stop-reason">{view.stop.reason}</div>
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn btn-primary" disabled={busy} onClick={() => void run(() => api.chainRetry(task.id))}>
                  Retry
                </button>
                <button className="btn btn-secondary" disabled={busy} onClick={() => void skip()}>
                  Skip
                </button>
                <button
                  className="btn btn-secondary"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(abandonConfirmText(task.title))) void run(() => api.chainAbandon(task.id));
                  }}
                >
                  Abandon
                </button>
              </div>
            </div>
          )}
          {error && <div className="chain-stop-reason">{error}</div>}
          {view.kind === "one_off" && <SaveAsType taskId={task.id} onSaved={() => void run(async () => undefined)} />}
        </>
      )}
    </section>
  );
}
