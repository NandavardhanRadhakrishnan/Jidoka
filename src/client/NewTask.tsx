import { useEffect, useState } from "react";
import type { RuleDefinition } from "../domain/rule";
import type { ToolSpec } from "../ai/provider";
import { computeWriteTools } from "../rule/writeTools";
import { api, type ModelOption, type TypeWithRules } from "./api";
import { StepList } from "./StepList";
import { RuleFlow } from "./RuleFlow";
import { SaveChoice } from "./SaveChoice";
import { SEVERAL_LABEL, chainSaveFor } from "./chain";

/** New-task dialog: one task through triage, or several steps drafted into a chain. */
export function NewTask({ onCreated, onClose }: { onCreated: () => Promise<void>; onClose: () => void }) {
  const [mode, setMode] = useState<"one" | "several">("one");
  return mode === "one" ? (
    <OneTask onCreated={onCreated} onClose={onClose} modeSwitch={<ModeSwitch mode={mode} onChange={setMode} />} />
  ) : (
    <SeveralSteps onCreated={onCreated} onClose={onClose} modeSwitch={<ModeSwitch mode={mode} onChange={setMode} />} />
  );
}

function ModeSwitch({ mode, onChange }: { mode: "one" | "several"; onChange: (m: "one" | "several") => void }) {
  return (
    <div className="seg" role="tablist" aria-label="Kind of task">
      <button role="tab" aria-selected={mode === "one"} className={`seg-opt ${mode === "one" ? "active" : ""}`} onClick={() => onChange("one")}>
        One task
      </button>
      <button role="tab" aria-selected={mode === "several"} className={`seg-opt ${mode === "several" ? "active" : ""}`} onClick={() => onChange("several")}>
        {SEVERAL_LABEL}
      </button>
    </div>
  );
}

/** Several steps: describe, draft, edit, review, choose how to keep it, then start. Nothing exists until the last click. */
function SeveralSteps({ onCreated, onClose, modeSwitch }: { onCreated: () => Promise<void>; onClose: () => void; modeSwitch: React.ReactNode }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [definition, setDefinition] = useState<RuleDefinition | null>(null);
  const [stage, setStage] = useState<"edit" | "review" | "save">("edit");
  const [typeName, setTypeName] = useState("");
  const [typeDescription, setTypeDescription] = useState("");
  const [models, setModels] = useState<ModelOption[]>([]);
  const [tools, setTools] = useState<ToolSpec[]>([]);
  const [types, setTypes] = useState<TypeWithRules[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api.models().then((r) => setModels(r.models)).catch(() => {});
    void api.mcpTools().then(setTools).catch(() => {});
    void api.types().then(setTypes).catch(() => {});
  }, []);

  async function draft() {
    setBusy(true);
    setError(null);
    try {
      setDefinition(await api.draftChain({ title, description }));
      setStage("edit");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function start(kind: "one_off" | "type", acknowledged: string[] | undefined) {
    const save = chainSaveFor(kind, typeName, typeDescription);
    if (!definition || !save) return;
    await api.startChain({
      title,
      body: description,
      definition,
      save,
      ...(acknowledged && acknowledged.length > 0 ? { acknowledgedWriteTools: acknowledged } : {}),
    });
    await onCreated();
    onClose();
  }

  const writeTools = definition ? computeWriteTools(definition, tools) : [];

  return (
    <div className="dialog-backdrop">
      <div className="dialog" style={{ width: "min(720px, 100%)", maxHeight: "90vh", overflowY: "auto" }}>
        {modeSwitch}
        <span className="dialog-title">Run several steps</span>
        <p className="dialog-body">Describe the work; the steps are drafted from your existing types. Nothing is created until you confirm.</p>
        <div className="field">
          <label>Title</label>
          <input className="input" autoFocus value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="field">
          <label>Description</label>
          <textarea
            className="input"
            rows={4}
            value={description}
            disabled={busy}
            placeholder="What should happen, in what order?"
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <button
          className="btn btn-secondary"
          style={{ alignSelf: "flex-start" }}
          disabled={busy || !title.trim() || !description.trim()}
          onClick={() => void draft()}
        >
          {busy ? "Drafting…" : definition ? "Draft again" : "Draft the steps"}
        </button>

        {definition && stage === "edit" && (
          <>
            <h6 style={{ margin: 0 }}>Steps</h6>
            <StepList steps={definition.steps} onChange={(steps) => setDefinition({ ...definition, steps })} ctx={{ models, tools, types }} />
          </>
        )}
        {definition && stage !== "edit" && <RuleFlow steps={definition.steps} tools={tools} types={types} onPick={() => setStage("edit")} />}

        {error && <p className="error-text">{error}</p>}

        <div className="dialog-actions">
          <button className="btn btn-secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          {definition && stage === "edit" && (
            <button className="btn btn-primary" disabled={busy || definition.steps.length === 0} onClick={() => setStage("review")}>
              Review &amp; run
            </button>
          )}
          {definition && stage !== "edit" && (
            <>
              <button className="btn btn-ghost" onClick={() => setStage("edit")}>
                Back to editing
              </button>
              <button className="btn btn-primary" onClick={() => setStage("save")}>
                Run…
              </button>
            </>
          )}
        </div>

        {definition && stage === "save" && (
          <SaveChoice
            typeName={typeName.trim() || "a new type"}
            writeTools={writeTools}
            permanentDisabled={!chainSaveFor("type", typeName, typeDescription)}
            onCancel={() => setStage("review")}
            onPermanent={(ack) => start("type", ack)}
            onOneOff={(ack) => start("one_off", ack)}
          >
            <div className="field">
              <label>Type name (to keep it permanently)</label>
              <input className="input" value={typeName} onChange={(e) => setTypeName(e.target.value)} />
            </div>
            <div className="field">
              <label>Type description</label>
              <textarea className="input" rows={2} value={typeDescription} onChange={(e) => setTypeDescription(e.target.value)} />
            </div>
          </SaveChoice>
        )}
      </div>
    </div>
  );
}

/** Inject-a-task dialog — the quickest way to exercise triage on a hand-typed case. */
function OneTask({ onCreated, onClose, modeSwitch }: { onCreated: () => Promise<void>; onClose: () => void; modeSwitch: React.ReactNode }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.createTask({ title, body, ...(url.trim() ? { url: url.trim() } : {}) });
      await onCreated();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dialog-backdrop">
      <div className="dialog" style={{ width: "min(520px, 100%)" }}>
        {modeSwitch}
        <span className="dialog-title">Inject a task</span>
        <p className="dialog-body">It goes through triage exactly like a polled one — useful for testing a rule on an edge case.</p>
        <div className="field">
          <label>Title</label>
          <input
            className="input"
            autoFocus
            value={title}
            placeholder="Policy JID-40218 issued without endorsement schedule"
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="field">
          <label>Body</label>
          <textarea
            className="input"
            rows={6}
            value={body}
            placeholder="Paste the email, the issue, the ticket…"
            onChange={(e) => setBody(e.target.value)}
          />
        </div>
        <div className="field">
          <label>URL (optional)</label>
          <input className="input" value={url} placeholder="https://github.com/org/repo/pull/123" onChange={(e) => setUrl(e.target.value)} />
        </div>

        {error && <p className="error-text">{error}</p>}

        <div className="dialog-actions">
          <button className="btn btn-secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !title.trim()} onClick={() => void submit()}>
            {busy ? "Adding…" : "Create task"}
          </button>
        </div>
      </div>
    </div>
  );
}
