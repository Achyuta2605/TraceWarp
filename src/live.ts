import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ServerConfig } from "./config.js";
import { PRESETS } from "./presets.js";

/**
 * Real MCP servers for "live" answers: read-only tool calls that a replay had no recording for. One connection per
 * server, opened on first use and closed when the replay ends.
 */
/** How long one live call may take. The SDK's own default is 60 s, per call, and a replay may make many. */
const CALL_TIMEOUT_MS = 30_000;
/**
 * Failed or timed-out calls in a row after which a server is given up on. One LiveTools serves a whole replay batch,
 * so this lasts for the rest of the batch: a server that hung twice is down, and waiting on it in every later
 * trace would cost the timeout each time.
 */
const MAX_FAILURES = 2;

export class LiveTools {
  private readonly clients = new Map<string, Promise<Client>>();
  /** Failures in a row, per server. */
  private readonly failures = new Map<string, number>();
  private readonly timeoutMs: number;

  constructor(
    private readonly servers: Record<string, ServerConfig>,
    opts: { timeoutMs?: number } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  /**
   * Calls a tool on a server. Throws when the server cannot be started, the call fails or times out, or the server
   * has failed twice in a row already: a server that hangs would otherwise cost the timeout on every call. The
   * resolver then falls back to the recording.
   */
  async call(server: string, tool: string, args: unknown): Promise<{ content: unknown; isError: boolean }> {
    const failed = this.failures.get(server) ?? 0;
    if (failed >= MAX_FAILURES) {
      throw new Error(`stopped calling server "${server}" after ${failed} failed calls in a row`);
    }
    try {
      const client = await this.connect(server);
      const result = await client.callTool(
        { name: tool, arguments: (args ?? {}) as Record<string, unknown> },
        undefined,
        { timeout: this.timeoutMs },
      );
      this.failures.set(server, 0);
      return { content: result.content ?? [], isError: result.isError === true };
    } catch (e) {
      this.failures.set(server, failed + 1);
      throw e;
    }
  }

  private connect(name: string): Promise<Client> {
    const existing = this.clients.get(name);
    if (existing) return existing;
    const cfg = this.servers[name];
    if (!cfg?.command?.length) return Promise.reject(new Error(`no server named "${name}"`));
    const [command, ...args] = cfg.command as [string, ...string[]];
    const transport = new StdioClientTransport({
      command,
      args,
      // The SDK's safe default set (PATH, HOME, ...) plus what the config names; not every secret in our env.
      env: { ...getDefaultEnvironment(), ...cfg.env },
      ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
      stderr: "pipe",
    });
    // Keep the end of the server's stderr: when it exits at start-up, that says why (a bad root, a missing package).
    let stderr = "";
    transport.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-600);
    });
    const client = new Client({ name: "tracewarp-live", version: "1" });
    const p = client
      .connect(transport)
      .then(() => client)
      .catch((e: Error) => {
        const launcher = command === "npx" || command === "uvx";
        const hint =
          cfg.preset && launcher && /ENOENT/.test(e.message)
            ? ` (the ${cfg.preset} preset needs ${PRESETS[cfg.preset].install}, or set command)`
            : "";
        const said = stderr.trim() ? `; the server said: ${stderr.trim().split("\n").slice(-3).join(" | ")}` : "";
        throw new Error(`could not start server "${name}": ${e.message}${hint}${said}`);
      });
    this.clients.set(name, p);
    return p;
  }

  async close(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(all.map((p) => p.then((c) => c.close()).catch(() => undefined)));
  }
}

/** Claude Code and similar clients expose MCP tools as `mcp__<server>__<tool>`. */
export function mcpToolName(modelName: string): string {
  const m = /^mcp__.+?__(.+)$/.exec(modelName);
  return m ? (m[1] as string) : modelName;
}
