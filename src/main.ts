import { resolve } from "node:path";
import index from "./client/index.html";
import { loadConfig, applySettings, type Config } from "./config";
import { openDb, migrate } from "./db";
import { ensureRosterDefaults } from "./repo/roster";
import { createProvider, describeCredentials } from "./ai";
import { McpManager } from "./mcp/manager";
import { createServer } from "./api/server";
import { createAuthRoutes, getValidAccessToken } from "./api/auth";
import { createHandoffRoutes, recoverInterruptedSends } from "./api/handoff";
import { createSettingsRoutes } from "./api/settings";
import { createVault, type Vault } from "./vault/vault";
import { createExtensionRoutes } from "./api/extensions";
import { createRosterRoutes } from "./api/roster";
import { createThemeRoutes } from "./api/themes";
import { discoverExtensions } from "./extensions/discovery";
import { createInProcessRunner, type AgentRunner } from "./agent/runner";
import { createAgentSdkRunner } from "./agent/claudeAgentSdk";
import { withConcurrencyLimit } from "./agent/limit";
import { onTaskIngested, onTaskChanged, type AppDeps } from "./orchestrator";
import { startPoller, type PollHooks } from "./sources/poller";
import { loadEnabledExtensionSources } from "./extensions/runtime";
import { getSettings } from "./repo/settings";
import { purgeExpiredAudit } from "./repo/audit";
import { startWaitTicker } from "./waitTicker";

/** The ingestion hooks shared by the background poller and the extension routes. */
function makePollHooks(deps: AppDeps): PollHooks {
  return {
    async onCreated(task) {
      try {
        await onTaskIngested(deps, task);
      } catch (error) {
        console.error(`[orchestrator] task ${task.id} failed:`, error);
      }
    },
    async onChanged(task, newItems) {
      try {
        await onTaskChanged(deps, task, newItems);
      } catch (error) {
        console.error(`[orchestrator] reopen for task ${task.id} failed:`, error);
      }
    },
  };
}

export interface App {
  deps: AppDeps;
  mcp: McpManager;
  vault: Vault;
  config: Config;
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

export function createApp(baseConfig: Config): App {
  const db = openDb(baseConfig.dbPath);
  migrate(db);
  recoverInterruptedSends(db);
  ensureRosterDefaults(db);
  const config = applySettings(baseConfig, getSettings(db));

  const authDeps = { db, providers: config.oauth };

  const mcp = new McpManager();
  // With no key or token in the environment, fall back to whatever the browser
  // sign-in flow stored for this provider.
  const provider = createProvider(config, {
    getAuthToken: config.oauth[config.ai.provider]
      ? () => getValidAccessToken(authDeps, config.ai.provider)
      : undefined,
  });

  const runAgent: AgentRunner = withConcurrencyLimit(
    config.agent.runner === "agent-sdk"
      ? createAgentSdkRunner({
          mcpServers: Object.fromEntries(
            config.mcpServers.map((s) => [s.name, { command: s.command, args: s.args }]),
          ),
          ...(config.agent.model ? { model: config.agent.model } : {}),
          ...(config.agent.maxBudgetUsd ? { maxBudgetUsd: config.agent.maxBudgetUsd } : {}),
        })
      : createInProcessRunner({
          provider,
          listTools: () => mcp.listTools(),
          callTool: (server, tool, input) => mcp.callTool(server, tool, input),
        }),
    config.agent.concurrency,
  );

  const deps: AppDeps = {
    db,
    runAgent,
    provider,
    modelProvider: config.ai.provider,
    mcp: {
      listTools: () => mcp.listTools(),
      callTool: (server, tool, input) => mcp.callTool(server, tool, input),
    },
  };

  const vault = createVault({ db });

  const extraRoutes = createAuthRoutes(authDeps);
  extraRoutes.route(
    "/",
    createHandoffRoutes({
      db,
      appDeps: deps,
      ...(config.terminalCommand ? { terminalCommand: config.terminalCommand } : {}),
    }),
  );
  extraRoutes.route(
    "/",
    createExtensionRoutes({
      db,
      vault,
      extensionsDir: config.extensionsDir,
      runAgent,
      listTools: () => mcp.listTools(),
      pollHooks: makePollHooks(deps),
    }),
  );
  extraRoutes.route("/", createSettingsRoutes({ db, baseConfig }));
  extraRoutes.route("/", createRosterRoutes({ db }));
  extraRoutes.route("/", createThemeRoutes({ db }));

  const api = createServer(deps, extraRoutes);

  return {
    deps,
    mcp,
    vault,
    config,
    fetch: async (request) => api.fetch(request),
    async close() {
      await mcp.close();
      db.close();
    },
  };
}

/**
 * Route map for Bun.serve. "/api/*" must stay more specific than "/*", or the
 * HTML page swallows every API call.
 */
export function createRoutes(app: App) {
  return {
    "/api/*": (request: Request) => app.fetch(request),
    "/*": index,
  };
}

if (import.meta.main) {
  const config = loadConfig();
  const app = createApp(config);
  console.log(
    `AI provider: ${app.config.ai.provider} (${app.config.ai.model ?? "default model"}), ` +
      `credentials: ${describeCredentials(app.config)}`,
  );
  console.log(
    `Agent steps: ${app.config.agent.runner}` +
      (app.config.agent.runner === "agent-sdk" ? " (Claude Code CLI login)" : " (AiProvider)") +
      `, max ${app.config.agent.concurrency} at a time`,
  );
  // dbPath/extensionsDir resolve relative to the process's cwd at launch, not to
  // where the executable lives — log the resolved path so a wrong-cwd launch of
  // the built binary is loud instead of silently creating an empty DB.
  console.log(`Database: ${resolve(app.config.dbPath)}`);
  console.log(`Extensions: ${resolve(app.config.extensionsDir)}`);
  await app.mcp.connectAll(app.config.mcpServers);

  try {
    const discovered = await discoverExtensions(app.deps.db, app.config.extensionsDir);
    console.log(
      `${discovered.valid.length} extension(s) discovered` +
        (discovered.invalid.length ? ` (${discovered.invalid.length} invalid)` : ""),
    );
  } catch (error) {
    console.warn(
      `Extension discovery failed for "${app.config.extensionsDir}": ` +
        (error instanceof Error ? error.message : String(error)),
    );
  }

  // Every source is an extension, loaded fresh on each tick.
  startPoller(
    app.deps.db,
    [],
    makePollHooks(app.deps),
    app.config.pollIntervalMs,
    () => loadEnabledExtensionSources(app.deps.db, app.config.extensionsDir, app.vault),
  );
  startWaitTicker(app.deps);
  console.warn("No static sources configured — add a task from the board, or install an extension");

  // Retention is read live from settings each run, so changing it in the
  // Settings screen takes effect on the next sweep without a restart.
  const sweepAudit = () => {
    const days = applySettings(config, getSettings(app.deps.db)).auditRetentionDays;
    const removed = purgeExpiredAudit(app.deps.db, days);
    if (removed) console.log(`Audit log: removed ${removed} entries older than ${days} days`);
  };
  sweepAudit();
  setInterval(sweepAudit, 24 * 60 * 60 * 1000);

  Bun.serve({
    port: app.config.port,
    // Model calls keep a request open for a long time with no bytes flowing;
    // the default idle timeout closes such a connection mid-call.
    idleTimeout: 255,
    routes: createRoutes(app),
  });
  console.log(`Jidoka on http://localhost:${app.config.port}`);
}
