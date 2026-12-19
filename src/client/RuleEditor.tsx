import { useCallback, useEffect, useState } from "react";
import type { RuleDefinition, RuleStep } from "../domain/rule";
import type { ToolSpec } from "../ai/provider";
import { computeWriteTools } from "../rule/writeTools";
import { splitToolName } from "../mcp/names";
import { api, type Hint, type ModelOption, type Rule, type TypeWithRules } from "./api";
import { StepList } from "./StepList";
import { RuleFlow } from "./RuleFlow";
import { SaveChoice } from "./SaveChoice";
import { hasSpawnStep } from "./chain";

function flattenSteps(steps: RuleStep[]): RuleStep[] {
  const out: RuleStep[] = [];
  for (const step of steps) {
    out.push(step);
    if (step.type === "branch") {
      for (const caseSteps of Object.values(step.cases)) {
        out.push(...flattenSteps(caseSteps));
      }
      if (step.default) out.push(...flattenSteps(step.default));
    }
  }
  return out;
}

function stepOutputLabel(steps: RuleStep[], stepId: string): string {
  const step = flattenSteps(steps).find((s) => s.id === stepId);
  if (step && (step.type === "ai" || step.type === "agent" || step.type === "mcp_tool")) {
    return step.output;
  }
  return stepId;
}

function promptCapableSteps(steps: RuleStep[]): { id: string; output: string }[] {
  return flattenSteps(steps)
    .filter((s) => s.type === "ai" || s.type === "agent")
    .map((s) => ({ id: s.id, output: s.output }));
}

interface ReconciliationState {
  newRuleId: string;
  oldRuleId: string;
  oldDefinition: RuleDefinition;
  hints: Hint[];
  choices: Record<string, string>;
}

export function RuleEditor({
  type,
  initialRule,
  onSaved,
  onDraftSaved,
  beforeGenerate,
  presetDefinition,
  presetView,
  onSaveChoice,
}: {
  type: TypeWithRules;
  initialRule?: Rule;
  onSaved: () => Promise<void>;
  onDraftSaved?: () => Promise<void>;
  beforeGenerate?: () => Promise<void>;
  /** A definition to review on open (not yet saved), e.g. a composed chain. */
  presetDefinition?: RuleDefinition;
  presetView?: "flow" | "editor";
  /**
   * Offered when the definition has a spawn step: the person picks between making it
   * the type's rule and running it for one task. Only the one-off half is the caller's.
   */
  onSaveChoice?: {
    /** Runs the definition for the one task; resolves when that is done. */
    oneOff: (definition: RuleDefinition, acknowledgedWriteTools: string[] | undefined) => Promise<void>;
  };
}) {
  const [description, setDescription] = useState("");
  const [definition, setDefinition] = useState<RuleDefinition | null>(initialRule?.definition ?? presetDefinition ?? null);
  const [choosing, setChoosing] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(initialRule?.status === "draft" ? initialRule.id : null);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [tools, setTools] = useState<ToolSpec[]>([]);
  const [allTypes, setAllTypes] = useState<TypeWithRules[]>([type]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<"flow" | "editor">(presetView ?? "flow");
  const [hints, setHints] = useState<Hint[]>([]);
  const [reconciliation, setReconciliation] = useState<ReconciliationState | null>(null);
  const [ackWriteTools, setAckWriteTools] = useState(false);

  const ruleIdForHints = draftId ?? initialRule?.id ?? null;
  const writeTools = definition ? computeWriteTools(definition, tools) : [];

  // Any change to the draft — a fresh build, a saved version, a hand edit —
  // requires a fresh look at what it can write before it can be activated.
  useEffect(() => {
    setAckWriteTools(false);
  }, [definition]);

  const loadHints = useCallback(async (ruleId: string) => {
    setHints(await api.ruleHints(ruleId));
  }, []);

  useEffect(() => {
    void api.models().then((r) => setModels(r.models));
    void api.mcpTools().then(setTools);
    void api.types().then(setAllTypes);
  }, []);

  useEffect(() => {
    if (!ruleIdForHints) {
      setHints([]);
      return;
    }
    void loadHints(ruleIdForHints);
  }, [ruleIdForHints, loadHints]);

  async function regenerate() {
    setBusy(true);
    setError(null);
    try {
      if (beforeGenerate) await beforeGenerate();
      const rule = await api.onboard(type.id, description);
      setDefinition(rule.definition);
      setDraftId(rule.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveAsNewVersion() {
    if (!definition) return;
    setBusy(true);
    setError(null);
    try {
      const rule = await api.saveRule(type.id, definition);
      setDraftId(rule.id);
      await loadHints(rule.id);
      if (onDraftSaved) await onDraftSaved();

      if (type.activeRuleId && type.activeRuleId !== rule.id) {
        const oldHints = await api.ruleHints(type.activeRuleId);
        if (oldHints.length > 0) {
          const oldRule = await api.rule(type.activeRuleId);
          setReconciliation({
            newRuleId: rule.id,
            oldRuleId: type.activeRuleId,
            oldDefinition: oldRule.definition,
            hints: oldHints,
            choices: Object.fromEntries(oldHints.map((h) => [h.id, ""])),
          });
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirmReconciliation() {
    if (!reconciliation || !definition) return;
    setBusy(true);
    setError(null);
    try {
      for (const hint of reconciliation.hints) {
        const chosen = reconciliation.choices[hint.id];
        if (!chosen) continue;
        await api.addRuleHint(reconciliation.newRuleId, {
          stepId: chosen,
          text: hint.text,
          excerpt: hint.excerpt ?? undefined,
        });
      }
      setReconciliation(null);
      await loadHints(reconciliation.newRuleId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function activate() {
    if (!draftId) return;
    setBusy(true);
    setError(null);
    try {
      await api.activate(draftId, writeTools);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  /** The permanent half of the save choice: the existing save-then-activate path. */
  async function saveAndActivate(acknowledged: string[]) {
    if (!definition) return;
    const rule = await api.saveRule(type.id, definition);
    setDraftId(rule.id);
    if (onDraftSaved) await onDraftSaved();
    await api.activate(rule.id, acknowledged);
    setChoosing(false);
    await onSaved();
  }

  const hintsByStep = hints.reduce<Map<string, Hint[]>>((groups, hint) => {
    const list = groups.get(hint.stepId) ?? [];
    list.push(hint);
    groups.set(hint.stepId, list);
    return groups;
  }, new Map());

  const newStepOptions = definition ? promptCapableSteps(definition.steps) : [];

  return (
    <div className="stack-3">
      <div className="field">
        <label>How should tasks of this type be handled?</label>
        <textarea
          className="input"
          rows={4}
          value={description}
          placeholder="e.g. Summarize the email, pull the order status, then assign it to a human"
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <button className="btn btn-primary self-start" disabled={busy || !description.trim()} onClick={regenerate}>
        {busy ? "Building…" : definition ? "Regenerate" : "Build rule"}
      </button>

      {error && <p className="error-text">{error}</p>}

      {definition && (
        <>
          <div className="row-gap-3">
            <h6 className="flush">Steps</h6>
            <div className="seg push-end">
              <button className={`seg-opt ${view === "flow" ? "active" : ""}`} onClick={() => setView("flow")}>
                Flowchart
              </button>
              <button className={`seg-opt ${view === "editor" ? "active" : ""}`} onClick={() => setView("editor")}>
                Editor
              </button>
            </div>
          </div>

          {view === "flow" ? (
            <RuleFlow steps={definition.steps} tools={tools} types={allTypes} onPick={() => setView("editor")} />
          ) : (
            <StepList steps={definition.steps} onChange={(steps) => setDefinition({ ...definition, steps })} ctx={{ models, tools, types: allTypes }} />
          )}

          {ruleIdForHints && hints.length > 0 && (
            <section className="stack-2">
              <h6 className="flush text-ink">Hints</h6>
              {[...hintsByStep.entries()].map(([stepId, group]) => (
                <div key={stepId}>
                  <span className="mono text-xs text-soft">
                    {stepOutputLabel(definition.steps, stepId)}
                  </span>
                  <ul className="step-hint-list">
                    {group.map((hint) => (
                      <li key={hint.id} className="row-gap-2 text-md" style={{ alignItems: "flex-start" }}>
                        <span style={{ flex: 1 }}>{hint.text}</span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-compact"
                          disabled={busy}
                          onClick={() =>
                            void (async () => {
                              await api.deleteHint(hint.id);
                              if (ruleIdForHints) await loadHints(ruleIdForHints);
                            })()
                          }
                        >
                          Delete
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          )}

          {reconciliation && definition && (
            <section className="reconcile-box">
              <h6 className="flush">Carry hints to this version?</h6>
              <p className="text-muted flush text-sm">
                The previous active rule had saved hints. Point each one at a step in this draft, or leave it behind.
              </p>
              {reconciliation.hints.map((hint) => (
                <div key={hint.id} className="stack-1 text-md">
                  <span>
                    {hint.text}
                    <span className="text-muted text-xs">
                      {" "}
                      (was on {stepOutputLabel(reconciliation.oldDefinition.steps, hint.stepId)})
                    </span>
                  </span>
                  <select
                    className="input"
                    value={reconciliation.choices[hint.id] ?? ""}
                    onChange={(e) =>
                      setReconciliation({
                        ...reconciliation,
                        choices: { ...reconciliation.choices, [hint.id]: e.target.value },
                      })
                    }
                  >
                    <option value="">Don&apos;t carry</option>
                    {newStepOptions.map((step) => (
                      <option key={step.id} value={step.id}>
                        {step.output} ({step.id})
                      </option>
                    ))}
                  </select>
                </div>
              ))}
              <div className="row-gap-2">
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void confirmReconciliation()}>
                  Confirm
                </button>
                <button type="button" className="btn btn-ghost btn-compact" disabled={busy} onClick={() => setReconciliation(null)}>
                  Skip
                </button>
              </div>
            </section>
          )}

          {draftId && writeTools.length > 0 && (
            <label
              className="field row-gap-2"
              style={{ flexDirection: "row", alignItems: "flex-start", cursor: "pointer" }}
            >
              <input
                type="checkbox"
                checked={ackWriteTools}
                onChange={(e) => setAckWriteTools(e.target.checked)}
                className="ack-checkbox"
              />
              <span className="text-md">
                I&apos;ve reviewed the write actions this rule can take:
                <span className="flow-step-tools">
                  {writeTools.map((name) => (
                    <span
                      key={name}
                      className="tag tag-outline mono tag-compact"
                    >
                      {splitToolName(name).tool}
                      <span className="perm-badge perm-write">write</span>
                    </span>
                  ))}
                </span>
              </span>
            </label>
          )}

          {choosing && onSaveChoice && (
            <SaveChoice
              typeName={type.name}
              writeTools={writeTools}
              onCancel={() => setChoosing(false)}
              onPermanent={saveAndActivate}
              onOneOff={async (ack) => {
                await onSaveChoice.oneOff(definition, ack);
                setChoosing(false);
              }}
            />
          )}

          <div className="row-gap-2">
            {onSaveChoice && hasSpawnStep(definition) ? (
              <button className="btn btn-primary" disabled={busy} onClick={() => setChoosing(true)}>
                Save…
              </button>
            ) : (
              <button className="btn btn-secondary" disabled={busy} onClick={saveAsNewVersion}>
                Save as new version
              </button>
            )}
            {draftId && !(onSaveChoice && hasSpawnStep(definition)) && (
              <button
                className="btn btn-primary"
                disabled={busy || (writeTools.length > 0 && !ackWriteTools)}
                onClick={activate}
              >
                Activate
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
