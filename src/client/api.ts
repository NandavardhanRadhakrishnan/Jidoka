import type { Task } from "../domain/task";
import type { TaskType } from "../domain/taskType";
import type { Priority } from "../domain/priority";
import type { Rule, RuleDefinition } from "../domain/rule";
import type { Hint } from "../domain/hint";
import type { ExtensionAuth } from "../domain/extension";
import type { ToolSpec } from "../ai/provider";
import type { Org, Person, ResolvedParticipant, Roster } from "../domain/roster";
import type { PollRecord } from "../repo/sourcePolls";
import type { SourceItemRow } from "../repo/sourceItems";
import type { SourceItem } from "../sources/types";
import type { Theme } from "../domain/theme";

export type ThemesListing = { activeId: string; themes: (Theme & { bundled?: boolean })[] };

export type { Rule };
export type { Hint };
export type { PollRecord, SourceItemRow };

/** An item the test poll would file (the same shape `list()` returns). */
export type TestPollItem = SourceItem;
export type PreviewFailure = { key?: string; error: string };
export type TestPollResult = { items: TestPollItem[]; failures: PreviewFailure[]; checkFailures: PreviewFailure[] };

/** A non-2xx response; `status` lets callers tell a 404 from other failures. */
export class ApiError extends Error {
  status: number;
  /** The parsed response body, for callers that need more than the message (e.g. `required`). */
  body?: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export interface ModelOption {
  id: string;
  label: string;
  blurb: string;
}

export interface EffectiveSettings {
  ai: { provider: string; apiKeyConfigured: boolean; model?: string; baseUrl?: string };
  agent: { runner: string; model?: string; concurrency: number; maxBudgetUsd?: number };
  mcpServers: { name: string; command: string; args: string[] }[];
  extensionsDir: string;
  pollIntervalMs: number;
  terminalCommand?: string;
  auditRetentionDays: number;
}

export interface SettingsPatch {
  ai?: { provider?: string; apiKey?: string; model?: string; baseUrl?: string };
  agent?: { runner?: string; model?: string; concurrency?: number; maxBudgetUsd?: number };
  mcpServers?: { name: string; command: string; args: string[] }[];
  extensionsDir?: string;
  pollIntervalMs?: number;
  terminalCommand?: string;
  auditRetentionDays?: number;
}

export type HandoffTarget =
  | { kind: "url"; label: string; url: string }
  | { kind: "draft"; label: string; content: string; send?: DraftSend }
  | { kind: "command"; label: string; command: string };

/** A prepared tool call on a draft; `status` is the server's record of how far it got. */
export interface DraftSend {
  server: string;
  tool: string;
  input: Record<string, unknown>;
  bodyField: string;
  status: "ready" | "sending" | "sent" | "failed";
  sentAt?: string;
  error?: string;
}

export interface AuthProviderStatus {
  id: string;
  connected: boolean;
  expiresAt: string | null;
  expired: boolean;
  canRefresh: boolean;
}

export interface TypeWithRules extends TaskType {
  activeRuleId: string | null;
  rules: { id: string; version: number; status: string }[];
}

export interface ExtensionListItem {
  id: string;
  name: string;
  summary: string;
  readOnly: boolean;
  auth: ExtensionAuth | null;
  enabled: boolean;
  valid: boolean;
  error: string | null;
  status: "connected" | "not_connected" | "needs_reauth" | "unknown" | "invalid";
  lastPoll: PollRecord | null;
  failedCount: number;
}

export interface GeneratedManifest {
  id: string;
  name: string;
  summary: string;
  readOnly: boolean;
  auth: ExtensionAuth;
}

export interface GenerationDraft {
  generationId: string;
  manifest: GeneratedManifest;
}

async function json<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new ApiError(body.error ?? `request failed: ${response.status}`, response.status, body);
  return body;
}

/** A task's open wait, as the server stores it. */
export interface WaitInfo {
  who: string;
  note: string | null;
  wakeAt: string | null;
  endsOn: ("reply" | "human")[];
  startedAt: string;
}

/** One step of a chain, as `GET /api/tasks/:id/chain` reports it. */
export interface ChainStepView {
  stepId: string;
  index: number;
  taskType: string;
  taskTypeName: string;
  status: "done" | "current" | "stopped" | "pending" | "skipped";
  childTaskId: string | null;
  attempts: number;
}

export interface ChainView {
  steps: ChainStepView[];
  stop: { stepId: string; reason: string } | null;
  kind: "type" | "one_off" | null;
  children: Task[];
}

/** Where to keep a chain started from `startChain`. */
export type ChainSave = { kind: "one_off" } | { kind: "type"; name: string; description: string };

export type ChainSkipResult = { task: Task } | { warn: true; message: string };

/** Skip answers 409 `{warn:true}` until confirmed; that is a result, not an error. */
async function postSkip(taskId: string, confirm: boolean): Promise<ChainSkipResult> {
  const response = await fetch(`/api/tasks/${taskId}/chain/skip`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(confirm ? { confirm: true } : {}),
  });
  const body = (await response.json()) as { task?: Task; error?: string; warn?: boolean };
  if (response.ok && body.task) return { task: body.task };
  if (response.status === 409 && body.warn) return { warn: true, message: body.error ?? "A later step needs this step's result." };
  throw new ApiError(body.error ?? `request failed: ${response.status}`, response.status);
}

export const api = {
  tasks: () => json<{ tasks: Task[] }>("/api/tasks").then((r) => r.tasks),
  types: () => json<{ types: TypeWithRules[] }>("/api/types").then((r) => r.types),
  rule: (id: string) => json<{ rule: Rule }>(`/api/rules/${id}`).then((r) => r.rule),
  ruleHints: (ruleId: string) =>
    json<{ hints: Hint[] }>(`/api/rules/${ruleId}/hints`).then((r) => r.hints),
  addRuleHint: (ruleId: string, input: { stepId: string; text: string; excerpt?: string }) =>
    json<{ hint: Hint }>(`/api/rules/${ruleId}/hints`, {
      method: "POST",
      body: JSON.stringify(input),
    }).then((r) => r.hint),
  addTaskHint: (taskId: string, input: { stepId: string; text: string; excerpt?: string }) =>
    json<{ hint: Hint }>(`/api/tasks/${taskId}/hints`, {
      method: "POST",
      body: JSON.stringify(input),
    }).then((r) => r.hint),
  deleteHint: async (hintId: string) => {
    const response = await fetch(`/api/hints/${hintId}`, { method: "DELETE" });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `request failed: ${response.status}`);
    }
  },
  rerunStep: (taskId: string, stepId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/rerun-step`, {
      method: "POST",
      body: JSON.stringify({ stepId }),
    }).then((r) => r.task),
  dependents: (taskId: string, stepId: string) =>
    json<{ safe: string[]; unsafe: string[] }>(
      `/api/tasks/${taskId}/dependents?stepId=${encodeURIComponent(stepId)}`,
    ),
  taskStepHints: (taskId: string, stepId: string) =>
    json<{ hints: Hint[] }>(
      `/api/tasks/${taskId}/hints?stepId=${encodeURIComponent(stepId)}`,
    ).then((r) => r.hints),
  auth: () =>
    json<{ providers: AuthProviderStatus[] }>("/api/auth").then((r) => r.providers),
  signOut: (providerId: string) =>
    json<{ signedOut: boolean }>(`/api/auth/${providerId}/signout`, { method: "POST" }),
  createTask: (input: { title: string; body: string; url?: string }) =>
    json<{ task: Task }>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((r) => r.task),
  confirmType: (taskId: string, typeId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/type`, {
      method: "POST",
      body: JSON.stringify({ typeId }),
    }).then((r) => r.task),
  getWait: (taskId: string) => json<{ wait: WaitInfo | null }>(`/api/tasks/${taskId}/wait`).then((r) => r.wait),
  resumeWait: (taskId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/wait/resume`, { method: "POST" }).then((r) => r.task),
  pickUp: (taskId: string) =>
    json<{ task: Task; handoff: HandoffTarget[]; canLaunchTerminal: boolean }>(
      `/api/tasks/${taskId}/pick-up`,
      { method: "POST" },
    ),
  editDraft: (taskId: string, label: string, content: string) =>
    json<{ handoff: HandoffTarget[] }>(`/api/tasks/${taskId}/handoff/draft`, {
      method: "PUT",
      body: JSON.stringify({ label, content }),
    }),
  /** `input` is the argument set the person reviewed; the server refuses if the stored draft differs. */
  sendDraft: (taskId: string, label: string, input: Record<string, unknown>) =>
    json<{ task: Task; handoff: HandoffTarget[] }>(`/api/tasks/${taskId}/handoff/send`, {
      method: "POST",
      body: JSON.stringify({ label, input }),
    }),
  runCommand: (taskId: string, label: string) =>
    json<{ launched: string }>(`/api/tasks/${taskId}/run-command`, {
      method: "POST",
      body: JSON.stringify({ label }),
    }),
  completeTask: (taskId: string, note?: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/complete`, {
      method: "POST",
      body: JSON.stringify({ note: note ?? "" }),
    }).then((r) => r.task),
  reopenTask: (taskId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/reopen`, { method: "POST" }).then((r) => r.task),
  skipOnboarding: (taskId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/skip-onboarding`, { method: "POST" }).then(
      (r) => r.task,
    ),
  resolveDuplicate: (taskId: string, isDuplicate: boolean) =>
    json<{ task?: Task; merged?: boolean; intoTaskId?: string }>(`/api/tasks/${taskId}/dedup`, {
      method: "POST",
      body: JSON.stringify({ isDuplicate }),
    }),
  markDuplicate: (taskId: string, ofTaskId: string) =>
    json<{ merged: true; intoTaskId: string }>(`/api/tasks/${taskId}/mark-duplicate`, {
      method: "POST",
      body: JSON.stringify({ ofTaskId }),
    }),
  setPriority: (taskId: string, priority: Priority | "auto") =>
    json<{ task: Task }>(`/api/tasks/${taskId}/priority`, {
      method: "POST",
      body: JSON.stringify({ priority }),
    }).then((r) => r.task),
  patchType: (
    typeId: string,
    patch: { name?: string; description?: string; mergeInto?: string; defaultPriority?: Priority },
  ) =>
    json<{ type?: TaskType; merged?: boolean }>(`/api/types/${typeId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  onboard: (typeId: string, description: string) =>
    json<{ rule: Rule }>(`/api/types/${typeId}/onboard`, {
      method: "POST",
      body: JSON.stringify({ description }),
    }).then((r) => r.rule),
  activate: (ruleId: string, acknowledgedWriteTools: string[] = []) =>
    json<{ rule: Rule }>(`/api/rules/${ruleId}/activate`, {
      method: "POST",
      body: JSON.stringify({ acknowledgedWriteTools }),
    }).then((r) => r.rule),
  extensions: () => json<{ extensions: ExtensionListItem[] }>("/api/extensions").then((r) => r.extensions),
  rescanExtensions: () =>
    json<{ discovered: { valid: string[]; invalid: { id: string; error: string }[] } }>(
      "/api/extensions/rescan",
      { method: "POST" },
    ),
  connectApiKey: (id: string, apiKey: string) =>
    json<{ connected: true }>(`/api/extensions/${id}/connect/api-key`, {
      method: "POST",
      body: JSON.stringify({ apiKey }),
    }),
  startDeviceConnect: (id: string) =>
    json<{
      userCode: string;
      verificationUri: string;
      deviceCode: string;
      expiresIn: number;
      interval: number;
    }>(`/api/extensions/${id}/connect/device/start`, { method: "POST" }),
  completeDeviceConnect: (id: string, deviceCode: string) =>
    json<{ connected?: true; pending?: true }>(`/api/extensions/${id}/connect/device/complete`, {
      method: "POST",
      body: JSON.stringify({ deviceCode }),
    }),
  disconnectExtension: (id: string) =>
    json<{ disconnected: true }>(`/api/extensions/${id}/disconnect`, { method: "POST" }),
  enableExtension: (id: string) =>
    json<{ enabled: true }>(`/api/extensions/${id}/enable`, { method: "POST" }),
  disableExtension: (id: string) =>
    json<{ enabled: false }>(`/api/extensions/${id}/disable`, { method: "POST" }),
  generateExtension: (description: string) =>
    json<GenerationDraft>("/api/extensions/generate", {
      method: "POST",
      body: JSON.stringify({ description }),
    }),
  approveGeneration: (generationId: string) =>
    json<{ extensionId: string }>(`/api/extensions/generate/${generationId}/approve`, {
      method: "POST",
    }),
  discardGeneration: (generationId: string) =>
    json<{ discarded: true }>(`/api/extensions/generate/${generationId}/discard`, { method: "POST" }),
  testPoll: (id: string) =>
    json<TestPollResult>(`/api/extensions/${id}/test-poll`, { method: "POST" }),
  polls: (id: string) =>
    json<{ polls: PollRecord[] }>(`/api/extensions/${id}/polls`).then((r) => r.polls),
  failures: (id: string) =>
    json<{ failures: SourceItemRow[] }>(`/api/extensions/${id}/failures`).then((r) => r.failures),
  retryFailure: (id: string, key: string) =>
    json<{ poll: PollRecord }>(`/api/extensions/${id}/failures/${encodeURIComponent(key)}/retry`, {
      method: "POST",
    }).then((r) => r.poll),
  dismissFailure: (id: string, key: string) =>
    json<{ dismissed: true }>(`/api/extensions/${id}/failures/${encodeURIComponent(key)}/dismiss`, {
      method: "POST",
    }),
  rescanSource: (id: string) =>
    json<{ recovered: number; poll: PollRecord }>(`/api/extensions/${id}/rescan`, { method: "POST" }),
  deleteExtension: (id: string) =>
    json<{ deleted: true }>(`/api/extensions/${id}/delete`, { method: "POST" }),
  fixExtension: (id: string, error: string) =>
    json<GenerationDraft>(`/api/extensions/${id}/fix`, {
      method: "POST",
      body: JSON.stringify({ error }),
    }),
  models: () => json<{ provider: string; models: ModelOption[] }>("/api/models"),
  mcpTools: () => json<{ tools: ToolSpec[] }>("/api/mcp/tools").then((r) => r.tools),
  saveRule: (typeId: string, definition: RuleDefinition) =>
    json<{ rule: Rule }>(`/api/types/${typeId}/rules`, {
      method: "POST",
      body: JSON.stringify({ definition }),
    }).then((r) => r.rule),
  settingsGet: () => json<{ settings: unknown; effective: EffectiveSettings }>("/api/settings"),
  saveSettings: (patch: SettingsPatch) =>
    json<{ settings: unknown; effective: EffectiveSettings }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((r) => r.effective),
  assignTask: (taskId: string, personId: string | null) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/assignee`, {
      method: "POST",
      body: JSON.stringify({ personId }),
    }).then((r) => r.task),
  roster: () => json<Roster>("/api/roster"),
  createOrg: (name: string) =>
    json<{ org: Org }>("/api/orgs", { method: "POST", body: JSON.stringify({ name }) }).then((r) => r.org),
  patchOrg: (id: string, name: string) =>
    json<{ org: Org }>(`/api/orgs/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }).then((r) => r.org),
  deleteOrg: (id: string) => json<{ deleted: true }>(`/api/orgs/${id}`, { method: "DELETE" }),
  addDomain: (orgId: string, domain: string) =>
    json<{ org: Org; suggestedMoves: Person[] }>(`/api/orgs/${orgId}/domains`, {
      method: "POST",
      body: JSON.stringify({ domain }),
    }),
  removeDomain: (orgId: string, domain: string) =>
    json<{ org: Org }>(`/api/orgs/${orgId}/domains/${encodeURIComponent(domain)}`, { method: "DELETE" }),
  movePeopleToOrg: (orgId: string, personIds: string[]) =>
    json<{ moved: Person[] }>(`/api/orgs/${orgId}/people`, {
      method: "POST",
      body: JSON.stringify({ personIds }),
    }).then((r) => r.moved),
  createPerson: (name: string, orgId: string | null) =>
    json<{ person: Person }>("/api/people", { method: "POST", body: JSON.stringify({ name, orgId }) }).then(
      (r) => r.person,
    ),
  patchPerson: (id: string, patch: { name?: string; orgId?: string | null }) =>
    json<{ person: Person }>(`/api/people/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then(
      (r) => r.person,
    ),
  deletePerson: (id: string) => json<{ deleted: true }>(`/api/people/${id}`, { method: "DELETE" }),
  addIdentity: (personId: string, identity: string) =>
    json<{ person: Person }>(`/api/people/${personId}/identities`, {
      method: "POST",
      body: JSON.stringify({ identity }),
    }).then((r) => r.person),
  removeIdentity: (personId: string, identity: string) =>
    json<{ person: Person }>(`/api/people/${personId}/identities/${encodeURIComponent(identity)}`, {
      method: "DELETE",
    }).then((r) => r.person),
  participants: (taskId: string) =>
    json<{ participants: ResolvedParticipant[] }>(`/api/tasks/${taskId}/participants`).then((r) => r.participants),
  addParticipant: (
    taskId: string,
    input: { personId: string } | { name: string; identity?: string; orgId?: string | null },
  ) =>
    json<{ participants: ResolvedParticipant[] }>(`/api/tasks/${taskId}/participants`, {
      method: "POST",
      body: JSON.stringify(input),
    }).then((r) => r.participants),
  removeParticipant: (taskId: string, participantId: string) =>
    json<{ participants: ResolvedParticipant[] }>(`/api/tasks/${taskId}/participants/${participantId}`, {
      method: "DELETE",
    }).then((r) => r.participants),
  getChain: (taskId: string) => json<ChainView>(`/api/tasks/${taskId}/chain`),
  chainRetry: (taskId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/chain/retry`, { method: "POST" }).then((r) => r.task),
  /** Resolves `{warn:true,message}` (not an error) when a later step needs this one's result and `confirm` is not set. */
  chainSkip: (taskId: string, confirm?: boolean) => postSkip(taskId, confirm === true),
  chainAbandon: (taskId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/chain/abandon`, { method: "POST" }).then((r) => r.task),
  dismissChainProposal: (taskId: string) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/chain/dismiss-proposal`, { method: "POST" }).then((r) => r.task),
  saveOneOff: (taskId: string, definition: RuleDefinition, acknowledgedWriteTools?: string[]) =>
    json<{ task: Task }>(`/api/tasks/${taskId}/chain/one-off`, {
      method: "POST",
      body: JSON.stringify({ definition, ...(acknowledgedWriteTools ? { acknowledgedWriteTools } : {}) }),
    }).then((r) => r.task),
  promoteChain: (
    taskId: string,
    target: { typeId: string } | { name: string; description: string },
    acknowledgedWriteTools?: string[],
  ) =>
    json<{ rule: Rule }>(`/api/tasks/${taskId}/chain/promote`, {
      method: "POST",
      body: JSON.stringify({ ...target, ...(acknowledgedWriteTools ? { acknowledgedWriteTools } : {}) }),
    }).then((r) => r.rule),
  composeChain: (
    taskId: string,
    input: { steps: { typeId: string; brief?: string }[]; closing?: "human" | "ai" },
  ) =>
    json<{ definition: RuleDefinition }>(`/api/tasks/${taskId}/chain/compose`, {
      method: "POST",
      body: JSON.stringify(input),
    }).then((r) => r.definition),
  draftChain: (input: { title: string; description: string }) =>
    json<{ definition: RuleDefinition }>("/api/chains/draft", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((r) => r.definition),
  startChain: (input: {
    title: string;
    body?: string;
    definition: RuleDefinition;
    save: ChainSave;
    acknowledgedWriteTools?: string[];
  }) =>
    json<{ task: Task }>("/api/chains", { method: "POST", body: JSON.stringify(input) }).then((r) => r.task),
  themesList: () => json<ThemesListing>("/api/themes"),
  themeActivate: (id: string) =>
    json<{ activeId: string }>("/api/themes/active", { method: "PUT", body: JSON.stringify({ id }) }),
  themeCreate: (input: { name: string; tokens: Record<string, string> }) =>
    json<{ theme: Theme; ignored: string[] }>("/api/themes", { method: "POST", body: JSON.stringify(input) }),
  themeUpdate: (id: string, input: { name: string; tokens: Record<string, string> }) =>
    json<{ theme: Theme; ignored: string[] }>(`/api/themes/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) }),
  themeDelete: (id: string) => json<{ ok: boolean }>(`/api/themes/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
