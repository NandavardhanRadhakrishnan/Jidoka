import { useState, type ReactNode } from "react";
import { splitToolName } from "../mcp/names";
import { writeToolsFromError } from "./chain";

/**
 * Asks whether a chain rule becomes the permanent rule for its type or runs for
 * this one task only. Each choice may need the person to acknowledge the write
 * tools the rule can use; the server's list (a 400 with `required`) wins over ours.
 */
export function SaveChoice({
  typeName,
  writeTools,
  onPermanent,
  onOneOff,
  onCancel,
  children,
  permanentDisabled = false,
}: {
  typeName: string;
  /** Extra fields shown above the choice (the new-task dialog asks for the type's name here). */
  children?: ReactNode;
  /** Holds the permanent choice back until its extra fields are filled in. */
  permanentDisabled?: boolean;
  /** Write tools the rule can use, as far as the client can tell. */
  writeTools: string[];
  /** Save and activate as the type's rule. */
  onPermanent: (acknowledgedWriteTools: string[]) => Promise<void>;
  /** Run the rule for this task only. */
  onOneOff: (acknowledgedWriteTools: string[] | undefined) => Promise<void>;
  onCancel: () => void;
}) {
  const [required, setRequired] = useState<string[]>(writeTools);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blocked = required.length > 0 && !acknowledged;

  async function choose(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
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

  return (
    <div className="dialog-backdrop">
      <div className="dialog" role="dialog" aria-label="Save this chain" style={{ width: "min(520px, 100%)" }}>
        <span className="dialog-title">Save this chain</span>
        <p className="dialog-body">Should every task of this type run it, or only this one?</p>
        {children}
        {required.length > 0 && (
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
        {error && <p className="error-text">{error}</p>}
        <div className="dialog-actions" style={{ flexWrap: "wrap" }}>
          <button className="btn btn-ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button
            className="btn btn-secondary"
            disabled={busy || blocked}
            onClick={() => void choose(() => onOneOff(required.length > 0 ? required : undefined))}
          >
            Just this task
          </button>
          <button className="btn btn-primary" disabled={busy || blocked || permanentDisabled} onClick={() => void choose(() => onPermanent(required))}>
            Make this the rule for {typeName}
          </button>
        </div>
      </div>
    </div>
  );
}
