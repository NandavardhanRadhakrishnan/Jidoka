import { useEffect, useMemo, useState } from "react";
import type { Task } from "../domain/task";
import type { RuleDefinition } from "../domain/rule";
import { api, type Rule, type TypeWithRules } from "./api";
import { composeInputFromSteps, moveItem, readChainProposal, spawnableTypes } from "./chain";

interface Row {
  key: string;
  typeId: string;
  reason: string;
  ticked: boolean;
}

/** What the person chose: a definition to review, with how to land on it. */
export type ChainChoice =
  | { kind: "definition"; definition: RuleDefinition; view: "flow" | "editor" }
  | { kind: "draft"; rule: Rule };

/**
 * Shown above the type fields when triage thought a chain of existing types could do
 * this task. Nothing runs here: every route out ends in the rule editor for review.
 */
export function ChainProposal({
  task,
  typeId,
  beforeBuild,
  onChoose,
  onDismissed,
}: {
  task: Task;
  /** The proposed type, which a typed description is onboarded against. */
  typeId: string;
  beforeBuild: () => Promise<void>;
  onChoose: (choice: ChainChoice) => void;
  onDismissed: () => void;
}) {
  const proposal = useMemo(() => readChainProposal(task.context), [task.context]);
  const [types, setTypes] = useState<TypeWithRules[]>([]);
  const [rows, setRows] = useState<Row[]>(() =>
    (proposal ?? []).map((s, i) => ({ key: `p${i}`, typeId: s.typeId, reason: s.reason, ticked: true })),
  );
  const [counter, setCounter] = useState(0);
  const [addId, setAddId] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api.types().then(setTypes).catch(() => setTypes([]));
  }, []);

  if (!proposal) return null;

  const nameOf = (id: string) => types.find((t) => t.id === id)?.name ?? "(unknown type)";
  const input = composeInputFromSteps(rows);
  const addable = spawnableTypes(types).filter((t) => t.id !== typeId);

  async function run(work: () => Promise<ChainChoice | null>) {
    setBusy(true);
    setError(null);
    try {
      const choice = await work();
      if (choice) onChoose(choice);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const compose = (view: "flow" | "editor") =>
    run(async () => {
      if (!input) return null;
      const definition = await api.composeChain(task.id, input);
      return { kind: "definition", definition, view };
    });

  const build = () =>
    run(async () => {
      await beforeBuild();
      return { kind: "draft", rule: await api.onboard(typeId, description) };
    });

  const dismiss = () =>
    run(async () => {
      await api.dismissChainProposal(task.id);
      onDismissed();
      return null;
    });

  return (
    <section className="drawer-section" style={{ maxWidth: 560, marginTop: 16, marginBottom: 20 }}>
      <h6 style={{ margin: 0 }}>This may be a chain of types you already have</h6>
      <p className="text-muted" style={{ margin: 0, fontSize: 13 }}>
        Triage thinks these types, in this order, could handle the task. Nothing runs until you review and save it.
      </p>
      <ol className="chain-stepper">
        {rows.map((row, i) => (
          <li key={row.key} className={`chain-step ${row.ticked ? "" : "chain-step-skipped"}`}>
            <span className="chain-step-dot mono">{i + 1}</span>
            <span className="chain-step-body" style={{ flex: 1 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={row.ticked}
                  disabled={busy}
                  onChange={(e) => setRows(rows.map((r) => (r.key === row.key ? { ...r, ticked: e.target.checked } : r)))}
                />
                <span className="chain-step-name">{nameOf(row.typeId)}</span>
              </label>
              {row.reason && <span className="chain-stop-reason">{row.reason}</span>}
            </span>
            <span style={{ display: "flex", gap: 2, alignSelf: "flex-start" }}>
              <button
                type="button"
                className="btn btn-ghost"
                aria-label={`Move ${nameOf(row.typeId)} up`}
                disabled={busy || i === 0}
                onClick={() => setRows(moveItem(rows, i, -1))}
              >
                ↑
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                aria-label={`Move ${nameOf(row.typeId)} down`}
                disabled={busy || i === rows.length - 1}
                onClick={() => setRows(moveItem(rows, i, 1))}
              >
                ↓
              </button>
            </span>
          </li>
        ))}
      </ol>

      <div style={{ display: "flex", gap: 8 }}>
        <select className="input" aria-label="Add a type" value={addId} onChange={(e) => setAddId(e.target.value)}>
          <option value="">Add a type…</option>
          {addable.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy || !addId}
          onClick={() => {
            setRows([...rows, { key: `a${counter}`, typeId: addId, reason: "", ticked: true }]);
            setCounter(counter + 1);
            setAddId("");
          }}
        >
          Add
        </button>
      </div>

      <div className="field">
        <label>Or describe the chain instead</label>
        <textarea
          className="input"
          style={{ minHeight: 70 }}
          value={description}
          placeholder="e.g. First check the contract, then ask finance to raise the invoice"
          onChange={(e) => setDescription(e.target.value)}
        />
        <button
          type="button"
          className="btn btn-secondary"
          style={{ alignSelf: "flex-start" }}
          disabled={busy || !description.trim()}
          onClick={() => void build()}
        >
          {busy ? "Working…" : "Build from description"}
        </button>
      </div>

      {error && <p className="error-text">{error}</p>}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button className="btn btn-primary" disabled={busy || !input} onClick={() => void compose("flow")}>
          Use this chain
        </button>
        <button className="btn btn-secondary" disabled={busy || !input} onClick={() => void compose("editor")}>
          Review as rule
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={() => void dismiss()}>
          No, it&apos;s a new type
        </button>
      </div>
    </section>
  );
}
