#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { Command, InvalidArgumentError } from "commander";
import spawn from "cross-spawn";
import { CLI_NAME, CONFIG_FILE_NAME, DEFAULT_UPSTREAM, PRODUCT_NAME, UPSTREAM_ENV_VAR } from "./brand.js";
import { CLAUDE_CODE_READ_TOOLS } from "./builtins.js";
import { startRecordingProxy } from "./capture.js";
import { ConfigError, denyTool, loadConfig } from "./config.js";
import { diffTraces, failingTraces, summarize, type TraceDiff } from "./diff.js";
import type { Changes } from "./engine.js";
import { formatDiff, formatSummary, formatTrace, formatTraceList } from "./format.js";
import { ClaudeJudge } from "./judge.js";
import { defaultOverwatchDb, enrichFromOverwatch } from "./overwatch.js";
import { AnthropicProvider, MissingApiKeyError } from "./provider.js";
import { Recorder } from "./recorder.js";
import { type ReportInput, renderMarkdown, renderReport } from "./report.js";
import { runReplays } from "./run.js";
import { defaultDir, type Trace, TraceFormatError, TraceStore } from "./trace.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

function positiveInt(value: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0 || String(n) !== value.trim())
    throw new InvalidArgumentError("must be a positive whole number");
  return n;
}

function collect(value: string, all: string[]): string[] {
  return [...all, value];
}

/** Exit code for bad input or setup (no traces, no key, a bad flag or config), kept apart from "a trace changed". */
const BAD_INPUT = 3;

function fail(message: string, code = BAD_INPUT): never {
  process.stderr.write(`${CLI_NAME}: ${message}\n`);
  process.exit(code);
}

const STARTER_CONFIG = `# ${PRODUCT_NAME} replay settings. Every key is optional.
replay:
  fuzzyThreshold: 0.85   # how alike a call must be to a recorded one to reuse its result (0-1)
  onMiss: stop           # stop | continue: what to do when a call has no recorded result
  simulate: false        # let a cheap model invent results for unrecorded calls
  simulateModel: claude-haiku-5-5
  maxTurns: 50

judge:
  enabled: false         # let a Claude judge decide whether final answers changed (or pass --judge)
  model: claude-sonnet-5-5

# Real MCP servers for read-only tools, used only when a call has no recording.
# The key is the server's name as your agent sees it (tools named mcp__<name>__<tool>).
servers: {}
#  fs:  { preset: filesystem, root: . }   # read_text_file, list_directory, search_files, ... go live
#  git: { preset: git, root: . }          # git_log, git_show, git_diff, ...; never commit, add or reset
#  web: { preset: fetch }                 # recorded answers only; openWorld: true lets fetch run for real
#  docs:
#    command: [node, docs-server.js]      # any other server: mark its read-only tools below

tools: {}
#  mcp__docs__search:
#    readOnly: true
#    live: docs

# Claude Code and Agent SDK agents: run Read, Grep, Glob and LS for real (read-only) in the recorded folder
# when a replay makes a call the recording does not have. Same as --claude-code-tools.
# builtins:
#   claudeCode: { enabled: true }
`;

const program = new Command()
  .name(CLI_NAME)
  .description(`${PRODUCT_NAME}: record real agent runs, replay them with a change, and see exactly what broke.`)
  .version(version)
  .enablePositionalOptions()
  .option("-d, --dir <path>", "where traces and runs are kept", defaultDir())
  // Usage errors exit with BAD_INPUT too, so CI can tell them from a regression; help and --version exit 0.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : BAD_INPUT));

function store(): TraceStore {
  return new TraceStore(resolve(program.opts<{ dir: string }>().dir));
}

program
  .command("record")
  .description("Record every Claude API call an agent makes. Starts a local proxy and runs the agent through it.")
  .usage("[options] -- <command> [args...]")
  .argument("[command]", "the agent to run; without one, the proxy runs until you stop it")
  .argument("[args...]", "arguments for the agent")
  .option("-p, --port <port>", "proxy port (default: any free port)", positiveInt)
  .option("-l, --label <label>", "a name to tag these traces with, e.g. the agent or test suite")
  .option(
    "--upstream <url>",
    `where to forward calls (default: $${UPSTREAM_ENV_VAR}, then $ANTHROPIC_BASE_URL, then ${DEFAULT_UPSTREAM})`,
  )
  .passThroughOptions()
  .addHelpText(
    "after",
    `
The agent must read ANTHROPIC_BASE_URL, as the Anthropic SDKs, the Claude Agent SDK and Claude Code do.
Examples:
  ${CLI_NAME} record -- node my-agent.js
  ${CLI_NAME} record --label support-bot -- python agent.py
  ${CLI_NAME} record --port 4320        # then set ANTHROPIC_BASE_URL=http://127.0.0.1:4320 yourself`,
  )
  .action(
    async (command: string | undefined, args: string[], o: { port?: number; label?: string; upstream?: string }) => {
      const recorder = new Recorder({
        store: store(),
        source: "proxy",
        ...(o.label ? { label: o.label } : {}),
        // The agent runs in this folder (or, for a bare proxy, most likely does).
        cwd: process.cwd(),
        onTrace: (t, path) =>
          process.stderr.write(`[${CLI_NAME}] saved ${t.id} (${t.steps.length} tool calls, ${t.status}) → ${path}\n`),
      });
      const proxy = await startRecordingProxy(recorder, {
        ...(o.port ? { port: o.port } : {}),
        ...(o.upstream ? { upstream: o.upstream } : {}),
        onError: (e) => process.stderr.write(`[${CLI_NAME}] could not record a call: ${e.message}\n`),
      });
      const stop = async (code: number) => {
        await proxy.close();
        recorder.flush();
        process.stderr.write(
          `[${CLI_NAME}] ${plural(recorder.tracesWritten, "trace")} recorded from ${plural(proxy.calls(), "API call")}\n`,
        );
        process.exit(code);
      };
      if (!command) {
        process.stderr.write(
          `[${CLI_NAME}] recording proxy on ${proxy.url}. Set ANTHROPIC_BASE_URL=${proxy.url} and run your agent. Ctrl+C to stop.\n`,
        );
        let stopping = false;
        for (const sig of ["SIGINT", "SIGTERM"] as const) {
          process.on(sig, () => {
            // A second Ctrl+C exits at once, even if a call in flight is stuck.
            if (stopping) process.exit(130);
            stopping = true;
            void stop(0);
          });
        }
        return;
      }
      const child = spawn(command, args, {
        stdio: "inherit",
        env: { ...process.env, ANTHROPIC_BASE_URL: proxy.url, ...noProxyFor(process.env) },
      });
      // Ctrl+C in a terminal already reaches the agent (it is in the same process group). Forwarding it again would
      // be a second Ctrl+C, which Node and Python agents treat as "quit now", so in a terminal only stay alive until
      // it exits. Without a terminal (CI cancelling a job, `kill -INT`), the signal came to TraceWarp alone: pass it on.
      process.on("SIGINT", () => {
        if (!process.stdin.isTTY) child.kill("SIGINT");
      });
      for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
      child.on("error", (e) => {
        process.stderr.write(`[${CLI_NAME}] could not start ${command}: ${e.message}\n`);
        void stop(127);
      });
      // Like a shell: an agent killed by a signal exits with 128 + the signal number (130 for SIGINT).
      child.on("exit", (code, signal) => void stop(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 0)));
    },
  );

/**
 * NO_PROXY values that keep the agent's calls to the local proxy off any HTTP_PROXY it inherited (a corporate
 * proxy cannot reach 127.0.0.1 on this machine). Values already set are kept.
 */
function noProxyFor(env: NodeJS.ProcessEnv): Record<string, string> {
  const add = (v: string | undefined) => (v ? `${v},127.0.0.1,localhost` : "127.0.0.1,localhost");
  return { NO_PROXY: add(env.NO_PROXY ?? env.no_proxy), no_proxy: add(env.no_proxy ?? env.NO_PROXY) };
}

program
  .command("list")
  .alias("traces")
  .description("List recorded traces.")
  .option("--json", "print JSON")
  .action((o: { json?: boolean }) => {
    const traces = store().list((file, e) => process.stderr.write(`skipped ${file}: ${e.message}\n`));
    console.log(
      o.json
        ? JSON.stringify(
            traces.map((t) => ({ id: t.id, model: t.request.model, status: t.status, steps: t.steps.length })),
            null,
            2,
          )
        : formatTraceList(traces),
    );
  });

program
  .command("show")
  .description("Show one trace: the task, every tool call and the final answer.")
  .argument("<trace>", "trace id, unique id prefix, or file path")
  .option("--json", "print the raw trace")
  .action((ref: string, o: { json?: boolean }) => {
    const t = loadOrFail(ref);
    console.log(o.json ? JSON.stringify(t, null, 2) : formatTrace(t));
  });

function loadOrFail(ref: string): Trace {
  try {
    return store().load(ref);
  } catch (e) {
    if (e instanceof TraceFormatError) fail(e.message);
    throw e;
  }
}

/** What a first-time user can do about the tool calls that stopped replays. */
function missHints(diffs: TraceDiff[], builtinsOn: boolean, configured: string[]): string[] {
  const missed = new Set(diffs.flatMap((d) => (d.unanswered ? [d.unanswered.name] : [])));
  const hints: string[] = [];
  const builtins = [...missed].filter((n) => (CLAUDE_CODE_READ_TOOLS as readonly string[]).includes(n));
  if (builtins.length && !builtinsOn) {
    hints.push(
      `tip: ${builtins.join(", ")} had no recorded answer. Add --claude-code-tools to run them for real (read-only) in the recorded folder.`,
    );
  }
  const servers = new Set([...missed].flatMap((n) => (n.startsWith("mcp__") ? [n.split("__")[1] ?? ""] : [])));
  for (const c of configured) servers.delete(c);
  if (servers.size) {
    hints.push(
      `tip: tools from MCP server ${[...servers].join(", ")} had no recorded answer. A read-only server can answer them live: see "servers" in ${CONFIG_FILE_NAME}.`,
    );
  }
  return hints;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function parseParam(value: string, all: Record<string, unknown>): Record<string, unknown> {
  const eq = value.indexOf("=");
  if (eq <= 0) throw new InvalidArgumentError('use key=value, e.g. max_tokens=8000 or output_config={"effort":"high"}');
  const k = value.slice(0, eq);
  const raw = value.slice(eq + 1);
  let v: unknown = raw;
  try {
    v = JSON.parse(raw);
  } catch (e) {
    // A plain string, unless it was meant to be JSON: a typo there would only fail later, on every API call.
    if (/^\s*[[{"]/.test(raw)) throw new InvalidArgumentError(`${k}: not valid JSON (${(e as Error).message})`);
  }
  return { ...all, [k]: v };
}

function readFileArg(path: string, what: string): string {
  if (!existsSync(path)) fail(`${what} file not found: ${path}`);
  return readFileSync(path, "utf8");
}

function hasTools(t: Trace): boolean {
  return Array.isArray(t.request.tools) && t.request.tools.length > 0;
}

program
  .command("replay")
  .description("Replay recorded traces with a change and report what behaved differently.")
  .argument("[traces...]", "trace ids or prefixes (default: --all)")
  .option("-a, --all", "replay every recorded trace")
  .option("-l, --label <label>", "only traces with this label")
  .option("-m, --model <model>", "model to replay on, e.g. claude-sonnet-5-5")
  .option("--system <file>", "replace the system prompt with this file's text")
  .option(
    "--tool-desc <name=file>",
    "replace a tool's description with a file's text (repeatable)",
    collect,
    [] as string[],
  )
  .option("--remove-tool <name>", "hide a tool from the model (repeatable)", collect, [] as string[])
  .option(
    "--deny-tool <name>",
    "answer unrecorded calls to this tool with a permission error, as an agent not allowed to use it would get (repeatable)",
    collect,
    [] as string[],
  )
  .option(
    "--param <key=json>",
    "set a request setting, replacing the recorded one; null removes it, e.g. max_tokens=8000 (repeatable)",
    parseParam,
    {},
  )
  .option("-c, --config <path>", `replay settings (default: ./${CONFIG_FILE_NAME})`)
  .option("-j, --concurrency <n>", "replays to run at once", positiveInt, 2)
  .option("-r, --repeat <n>", "replay each trace n times, to tell real changes from run-to-run noise", positiveInt, 1)
  .option("--judge", "let a Claude judge decide whether final answers changed")
  .option("--no-judge", "use only the key-facts check, even if the config enables the judge")
  .option("--judge-model <model>", "model for the judge (default from config: claude-sonnet-5-5)")
  .option("--write-run-dir <file>", "write the run's folder path to this file (for CI scripts)")
  .option("--include-incomplete", "with --all or --label, also replay traces that did not finish when recorded")
  .option(
    "--agents-only",
    "with --all or --label, skip single calls that offer no tools (such as Claude Code's side calls for titles and memory)",
  )
  .option(
    "--claude-code-tools [root]",
    "run Claude Code's read-only tools (Read, Grep, Glob, LS) for real inside root when the recording has no answer (default root: the recorded folder)",
  )
  .option("--fail-on-change", "exit with code 1 when a trace changed in most of its replays (for CI)")
  .option(
    "--fail-on <what>",
    "with --fail-on-change: any (tool path or answer, default) or answer (only a changed final answer)",
    (v: string) => {
      if (v !== "any" && v !== "answer") throw new InvalidArgumentError("use any or answer");
      return v;
    },
    "any",
  )
  .option("--json", "print the run summary and diffs as JSON")
  .addHelpText(
    "after",
    `
Exit codes: 0 done; 1 a trace changed or could not be replayed (only with --fail-on-change; with --repeat, in
more than half of its replays); 2 a replay failed with an error, or every judge call failed; 3 bad input or setup.`,
  )
  .action(
    async (
      refs: string[],
      o: {
        all?: boolean;
        label?: string;
        model?: string;
        system?: string;
        toolDesc: string[];
        removeTool: string[];
        denyTool: string[];
        param: Record<string, unknown>;
        config?: string;
        concurrency: number;
        includeIncomplete?: boolean;
        agentsOnly?: boolean;
        claudeCodeTools?: boolean | string;
        repeat: number;
        judge?: boolean;
        judgeModel?: string;
        writeRunDir?: string;
        failOnChange?: boolean;
        failOn: "any" | "answer";
        json?: boolean;
      },
    ) => {
      const s = store();
      let config: ReturnType<typeof loadConfig>;
      try {
        config = loadConfig(o.config);
      } catch (e) {
        if (e instanceof ConfigError) fail(e.message);
        throw e;
      }
      let baselines = refs.length
        ? refs.map(loadOrFail)
        : o.all || o.label
          ? s.list()
          : fail("name traces to replay, or pass --all");
      if (o.label) baselines = baselines.filter((t) => t.label === o.label);
      baselines = baselines.filter((t) => t.source !== "replay");
      if (!refs.length && !o.includeIncomplete) {
        const skipped = baselines.filter((t) => t.status !== "complete").length;
        if (skipped) {
          process.stderr.write(
            `[${CLI_NAME}] skipped ${skipped} traces that did not finish when recorded (--include-incomplete to replay them)\n`,
          );
        }
        baselines = baselines.filter((t) => t.status === "complete");
      }
      if (!refs.length && o.agentsOnly) {
        const before = baselines.length;
        baselines = baselines.filter((t) => t.steps.length > 0 || hasTools(t));
        if (before > baselines.length) {
          process.stderr.write(`[${CLI_NAME}] skipped ${before - baselines.length} single calls with no tools\n`);
        }
      }
      if (!baselines.length) fail("no traces to replay");
      for (const name of o.denyTool) {
        try {
          denyTool(config, name);
        } catch (e) {
          fail(`--deny-tool ${name}: ${(e as Error).message}`);
        }
      }
      if (o.claudeCodeTools) {
        config.builtins.claudeCode = {
          enabled: true,
          ...(typeof o.claudeCodeTools === "string" ? { root: o.claudeCodeTools } : {}),
        };
      }
      for (const [name, server] of Object.entries(config.servers)) {
        if (server.root && !existsSync(server.root)) fail(`servers.${name}.root not found: ${server.root}`);
      }
      if (config.builtins.claudeCode.root && !existsSync(config.builtins.claudeCode.root)) {
        fail(`--claude-code-tools folder not found: ${config.builtins.claudeCode.root}`);
      }

      const changes: Changes = {};
      if (o.model) changes.model = o.model;
      if (o.system) changes.system = readFileArg(o.system, "system prompt");
      if (o.toolDesc.length) {
        changes.toolDescriptions = {};
        for (const pair of o.toolDesc) {
          const eq = pair.indexOf("=");
          if (eq <= 0) fail(`--tool-desc expects name=file, got "${pair}"`);
          changes.toolDescriptions[pair.slice(0, eq)] = readFileArg(pair.slice(eq + 1), "tool description");
        }
      }
      if (o.removeTool.length) changes.removeTools = o.removeTool;
      if (Object.keys(o.param).length) changes.params = o.param;
      if (!Object.keys(changes).length) {
        process.stderr.write(
          `[${CLI_NAME}] no change given: replaying as recorded (useful to measure run-to-run noise)\n`,
        );
      }

      let provider: AnthropicProvider;
      try {
        provider = new AnthropicProvider();
      } catch (e) {
        if (e instanceof MissingApiKeyError) fail(e.message);
        throw e;
      }
      const judgeOn = o.judge === undefined ? config.judge.enabled || Boolean(o.judgeModel) : o.judge;
      const judge = judgeOn
        ? new ClaudeJudge(provider, {
            model: o.judgeModel ?? config.judge.model,
            cachePath: join(s.dir, "judge-cache.json"),
          })
        : undefined;
      const result = await runReplays({
        store: s,
        baselines,
        changes,
        provider,
        config,
        ...(judge ? { judge } : {}),
        concurrency: o.concurrency,
        repeat: o.repeat,
        onDone: (d, c) => {
          // Always on stderr, --json or not: the run ended for a reason other than the agent finishing.
          const stop = c.final.stopReason;
          if (stop === "max_tokens" || stop === "refusal") {
            process.stderr.write(
              `[${CLI_NAME}] warning: the replay of ${d.baselineId} ended with stop_reason ${stop}${stop === "refusal" ? " (the model refused)" : " (cut off: raise it with --param max_tokens=...)"}\n`,
            );
          }
          if (o.json) return;
          console.log(formatDiff(d));
          for (const w of c.replay?.warnings ?? []) console.log(`  note    ${w}`);
          if (c.replay?.error) console.log(`  error   ${c.replay.error}`);
          console.log("");
        },
      });
      if (o.json)
        console.log(JSON.stringify({ run: result.id, summary: result.summary, diffs: result.diffs }, null, 2));
      else {
        console.log(formatSummary(result.summary, `Run ${result.id}`));
        console.log(`  saved to ${result.dir}`);
        console.log(`  report  ${join(result.dir, "report.html")}`);
      }
      if (o.writeRunDir) writeFileSync(o.writeRunDir, `${result.dir}\n`);
      for (const h of missHints(result.diffs, config.builtins.claudeCode.enabled, Object.keys(config.servers)))
        process.stderr.write(`[${CLI_NAME}] ${h}\n`);
      const j = result.summary.judge;
      if (judge && j.failed) {
        process.stderr.write(
          `[${CLI_NAME}] the judge failed on ${j.failed} of ${j.failed + j.judged} answers; those kept the key-facts result\n`,
        );
      }
      if (result.aborted) {
        process.stderr.write(`${CLI_NAME}: stopped early: ${result.aborted}\n`);
        process.exitCode = 2;
      } else if (result.summary.verdicts.error || (judge && j.failed && !j.judged)) process.exitCode = 2;
      else if (o.failOnChange) {
        // A trace that could not be replayed in most of its runs is not "the same": a model switch that calls tools
        // the recording never saw must fail CI, not pass it with nothing compared.
        const failing = failingTraces(result.diffs, o.failOn === "answer" ? "answer" : "any");
        const unreplayable = failing.filter((id) =>
          result.diffs.some((d) => d.baselineId === id && d.verdict === "unreplayable"),
        );
        if (unreplayable.length) {
          process.stderr.write(
            `[${CLI_NAME}] ${unreplayable.length} failing trace${unreplayable.length === 1 ? "" : "s"} could not be replayed in some runs: ${unreplayable.join(", ")}\n`,
          );
        }
        if (failing.length) {
          process.exitCode = 1;
        }
      }
    },
  );

program
  .command("report")
  .description("Rebuild the HTML report and Markdown summary of a replay run (default: the latest run).")
  .argument("[run]", "run id or unique prefix, e.g. run_mwu...")
  .option("--md", "print the Markdown summary instead of the report's path")
  .action((ref: string | undefined, o: { md?: boolean }) => {
    const s = store();
    const runs = existsSync(s.runsDir) ? readdirSync(s.runsDir).filter((r) => r.startsWith("run_")) : [];
    const matches = ref ? runs.filter((r) => r.startsWith(ref)) : runs.sort().slice(-1);
    if (matches.length !== 1) fail(ref ? `${matches.length} runs match "${ref}"` : "no replay runs yet");
    const dir = join(s.runsDir, matches[0] as string);
    let input: ReportInput;
    try {
      const meta = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
      const diffs = JSON.parse(readFileSync(join(dir, "diffs.json"), "utf8")) as TraceDiff[];
      input = {
        runId: meta.id,
        createdAt: meta.createdAt,
        changes: meta.changes ?? {},
        summary: summarize(diffs),
        diffs,
        ...(typeof meta.aborted === "string" ? { aborted: meta.aborted } : {}),
      };
    } catch (e) {
      fail(`could not read run ${matches[0]}: ${(e as Error).message}`);
    }
    writeFileSync(join(dir, "report.html"), renderReport(input));
    const md = renderMarkdown(input);
    writeFileSync(join(dir, "summary.md"), md);
    console.log(o.md ? md : join(dir, "report.html"));
  });

program
  .command("diff")
  .description("Compare two traces, e.g. a recording and one of its replays.")
  .argument("<baseline>", "trace id, prefix or file")
  .argument("<candidate>", "trace id, prefix or file")
  .option("--json", "print JSON")
  .action((a: string, b: string, o: { json?: boolean }) => {
    const d = diffTraces(loadOrFail(a), loadOrFail(b));
    console.log(o.json ? JSON.stringify(d, null, 2) : formatDiff(d));
  });

program
  .command("import-overwatch")
  .description("Attach MCP server names and timings from an AgentOverwatch log to recorded tool calls.")
  .option("--db <path>", "AgentOverwatch log", defaultOverwatchDb())
  .action((o: { db: string }) => {
    const s = store();
    const traces = s.list().filter((t) => t.source !== "replay");
    let result: ReturnType<typeof enrichFromOverwatch>;
    try {
      result = enrichFromOverwatch(traces, o.db);
    } catch (e) {
      fail((e as Error).message);
    }
    for (const t of result.changed) s.save(t);
    console.log(
      `Matched ${result.matched} tool calls to AgentOverwatch (${result.unmatched} not found) across ${result.changed.length} traces.` +
        (result.approximate
          ? ` ${result.approximate} matched by tool name and time only (the log had cut their arguments short).`
          : ""),
    );
  });

program
  .command("init")
  .description(`Write a starter ${CONFIG_FILE_NAME} in this folder.`)
  .action(() => {
    if (existsSync(CONFIG_FILE_NAME)) fail(`${CONFIG_FILE_NAME} already exists`);
    writeFileSync(CONFIG_FILE_NAME, STARTER_CONFIG);
    console.log(`Wrote ${CONFIG_FILE_NAME}`);
  });

program.parseAsync().catch((e: Error) => fail(e.message));
