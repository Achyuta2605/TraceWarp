import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeCodeTools } from "../src/builtins.js";
import { parseConfig } from "../src/config.js";
import { candidateRequest, replay } from "../src/engine.js";
import { inputSimilarity } from "../src/json.js";
import { LiveTools } from "../src/live.js";
import type { Provider } from "../src/provider.js";
import { ScriptedProvider } from "../src/provider.js";
import { Resolver } from "../src/resolver.js";
import { runReplays } from "../src/run.js";
import { TraceStore } from "../src/trace.js";
import { CLI, fakeApi, ROOT, recordedTrace, run, tempDir, text, toolUse } from "./helpers.js";

/**
 * One test (or more) per finding of the replay-side code review, so each fix stays fixed.
 */

const SLOW_SERVER = join(ROOT, "test", "fixtures", "slow-server.mjs");

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

const weather = (_: string, input: Record<string, unknown>) => `recorded: sunny in ${input.city}`;

function baseline(id?: string) {
  return recordedTrace({
    task: "Weather in Paris?",
    turns: [[toolUse("get_weather", { city: "Paris" })], [text("Sunny.")]],
    tools: weather,
    ...(id ? { id } : {}),
  });
}

describe("fuzzy matching (1, 2)", () => {
  it("never matches prose that differs in a number, id or path", () => {
    expect(inputSimilarity({ q: "status of order 1001" }, { q: "status of order 1002" })).toBe(0);
    expect(inputSimilarity({ q: "read logs/2026-11-01.txt please" }, { q: "read logs/2026-11-02.txt please" })).toBe(0);
    expect(inputSimilarity({ q: "id = 41" }, { q: "id = 42" })).toBe(0);
    // Same ids, a little different wording: still close.
    expect(inputSimilarity({ q: "status of order 1001" }, { q: "status for order 1001" })).toBeGreaterThan(0.85);
    expect(inputSimilarity({ q: "refund failures runbook" }, { q: "refund failure runbook" })).toBeGreaterThan(0.9);
  });

  it("ignores free-text descriptions and lightly penalises an extra key", () => {
    expect(
      inputSimilarity(
        { command: "npm test", description: "Run the test suite" },
        { command: "npm test", description: "Run tests" },
      ),
    ).toBeGreaterThanOrEqual(0.85);
    expect(inputSimilarity({ command: "npm test", description: "x" }, { command: "rm -rf /", description: "x" })).toBe(
      0,
    );
    expect(inputSimilarity({ file_path: "/a/b.ts" }, { file_path: "/a/b.ts", limit: 100 })).toBeGreaterThanOrEqual(
      0.85,
    );
    expect(inputSimilarity({ file_path: "/a/b.ts" }, { file_path: "/a/c.ts", limit: 100 })).toBe(0);
    // A tool whose only argument is a description still compares it.
    expect(inputSimilarity({ description: "alpha" }, { description: "omega zulu" })).toBeLessThan(0.5);
  });
});

describe("fuzzy matching (final review)", () => {
  it("does not match an array that gained or lost an id, or a call with an extra string option", () => {
    expect(inputSimilarity({ ids: [1001, 1002] }, { ids: [1001, 1002, 1003] })).toBe(0);
    expect(inputSimilarity({ pattern: "TODO" }, { pattern: "TODO", output_mode: "content" })).toBe(0);
    // A one-sided number or boolean (a page size, a flag) is still a light penalty.
    expect(inputSimilarity({ file_path: "/a.ts" }, { file_path: "/a.ts", limit: 100 })).toBeGreaterThanOrEqual(0.85);
    expect(inputSimilarity({ q: "x" }, { q: "x", verbose: true })).toBeGreaterThanOrEqual(0.85);
  });

  it("treats a hyphenated word as a word, not an identifier", () => {
    expect(inputSimilarity({ q: "best open-source agents" }, { q: "best open source agents" })).toBeGreaterThan(0);
  });
});

describe("--param (hands-on test)", () => {
  it("refuses a value that looks like JSON but does not parse, before any API call", async () => {
    const tmp2 = tempDir();
    try {
      const r = await run(
        process.execPath,
        [CLI, "--dir", join(tmp2.dir, ".tw"), "replay", "--all", "--param", "output_config={bad"],
        {
          env: { ...process.env, ANTHROPIC_API_KEY: "sk-test" },
        },
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/output_config: not valid JSON/);
    } finally {
      tmp2.cleanup();
    }
  });
});

describe("fatal errors (final review)", () => {
  it("stops the batch only on auth errors and on errors about the model", async () => {
    const { fatalReason } = await import("../src/run.js");
    expect(fatalReason(401, "invalid x-api-key")).toBeDefined();
    expect(fatalReason(404, "model: claude-hiaku not found")).toBeDefined();
    expect(fatalReason(400, "model: invalid model name")).toBeDefined();
    expect(fatalReason(404, "Not Found")).toBeUndefined();
    expect(fatalReason(400, "messages.3: tool_use ids must be unique")).toBeUndefined();
    expect(fatalReason(500, "model overloaded")).toBeUndefined();
  });
});

describe("request changes (3, 7)", () => {
  const rec = {
    model: "claude-opus-5-5",
    max_tokens: 1000,
    messages: [],
    thinking: { type: "adaptive", display: "omitted" },
    output_config: { effort: "high", format: { type: "json_schema" } },
  };

  it("an object --param replaces the recorded setting, and null removes it", () => {
    const { body } = candidateRequest(rec, { params: { thinking: { type: "disabled" }, output_config: null } });
    expect(body.thinking).toEqual({ type: "disabled" });
    expect("output_config" in body).toBe(false);
  });

  it("warns when an object --param drops recorded keys", () => {
    const { body, warnings } = candidateRequest(rec, { params: { output_config: { effort: "low" } } });
    expect(body.output_config).toEqual({ effort: "low" });
    expect(warnings.join("\n")).toMatch(
      /--param output_config replaces the recorded output_config, which also had format/,
    );
    expect(
      candidateRequest(rec, { params: { output_config: { effort: "low", format: { type: "json_schema" } } } }).warnings,
    ).toEqual([]);
  });

  it("moving to Claude Haiku 4.5 drops adaptive thinking and effort", () => {
    const { body, warnings } = candidateRequest(rec, { model: "claude-haiku-4-5" });
    expect("thinking" in body).toBe(false);
    expect(body.output_config).toEqual({ format: { type: "json_schema" } });
    expect(warnings.join("\n")).toMatch(/adaptive/);
    expect(warnings.join("\n")).toMatch(/effort/);
    const only = candidateRequest({ ...rec, output_config: { effort: "low" } }, { model: "claude-haiku-4-5-20251001" });
    expect("output_config" in only.body).toBe(false);
    // Manual thinking with a budget is what Haiku 4.5 takes; it is kept.
    const manual = candidateRequest(
      { ...rec, model: "claude-sonnet-4-6", thinking: { type: "enabled", budget_tokens: 500 } },
      { model: "claude-haiku-4-5" },
    );
    expect(manual.body.thinking).toEqual({ type: "enabled", budget_tokens: 500 });
  });

  it("a tool_choice naming a removed tool becomes auto", () => {
    const { body } = candidateRequest(
      {
        model: "m",
        messages: [],
        tools: [{ name: "a" }, { name: "b" }],
        tool_choice: { type: "tool", name: "b", disable_parallel_tool_use: true },
      },
      { removeTools: ["b"] },
    );
    expect(body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
    const kept = candidateRequest(
      { model: "m", messages: [], tools: [{ name: "a" }, { name: "b" }], tool_choice: { type: "tool", name: "a" } },
      { removeTools: ["b"] },
    );
    expect(kept.body.tool_choice).toEqual({ type: "tool", name: "a" });
  });
});

describe("built-in tools (4, 5, 6, 13)", () => {
  let root: string;
  beforeEach(() => {
    root = join(tmp.dir, "repo");
    mkdirSync(join(root, "store", "traces"), { recursive: true });
    mkdirSync(join(root, ".github"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "store", "traces", "tw_1.json"), '{"answer": "RECORDED-SECRET"}\n');
    writeFileSync(join(root, ".env"), "TOKEN=HIDDEN-VALUE\n");
    writeFileSync(join(root, ".github", "ci.yml"), "run: HIDDEN-VALUE\n");
    writeFileSync(join(root, "src", "a.ts"), "export const x = 1;\n");
  });

  it("never shows the trace store, but searches hidden files like Claude Code's Grep (--hidden)", async () => {
    const t = new ClaudeCodeTools(root, undefined, { exclude: [join(root, "store")] });
    expect((await t.call("Grep", { pattern: "RECORDED-SECRET" })).content).toBe("No files found");
    expect((await t.call("Read", { file_path: "store/traces/tw_1.json" })).isError).toBe(true);
    expect((await t.call("Glob", { pattern: "store/**" })).content).toBe("No files found");
    const hidden = (await t.call("Grep", { pattern: "HIDDEN-VALUE" })).content;
    expect(hidden).toContain(".env");
    expect(hidden).toContain(".github/ci.yml");
    const glob = (await t.call("Glob", { pattern: "**/*" })).content;
    expect(glob).toContain("src/a.ts");
    expect(glob).not.toContain("store/");
    expect((await t.call("Glob", { pattern: ".github/*.yml" })).content).toBe(".github/ci.yml");
  });

  it("a replay excludes its own store folder from the built-ins", async () => {
    const store = new TraceStore(join(root, "store"));
    const base = { ...baseline(), cwd: root };
    const p = new ScriptedProvider([
      { content: [toolUse("Grep", { pattern: "RECORDED-SECRET", output_mode: "content" })] },
      { content: [text("Nothing.")] },
    ]);
    await runReplays({
      store,
      baselines: [base],
      changes: {},
      provider: p,
      config: parseConfig("builtins: { claudeCode: { enabled: true } }"),
    });
    const messages = p.requests[1]?.messages as { content: unknown }[];
    const result = JSON.stringify(messages.at(-1)?.content);
    expect(result).toContain("No matches found");
    expect(result).not.toContain("RECORDED-SECRET");
  });

  it("caps Read and any result at about 256 KB", async () => {
    writeFileSync(join(root, "big.txt"), `${"y".repeat(1999)}\n`.repeat(2500));
    const t = new ClaudeCodeTools(root);
    const r = await t.call("Read", { file_path: "big.txt" });
    expect(r.content.length).toBeLessThan(270 * 1024);
    expect(r.content).toContain("truncated");
    const g = await t.call("Grep", { pattern: "y", output_mode: "content", path: "big.txt" });
    expect(g.content.length).toBeLessThan(270 * 1024);
    expect(g.content).toContain("truncated");
  });

  it("refuses to Read a binary file", async () => {
    writeFileSync(join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 0xff, 0xfe]));
    const r = await new ClaudeCodeTools(root).call("Read", { file_path: "logo.png" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/binary/i);
  });

  it("will not open a recorded folder that contains the home folder", async () => {
    const home = process.env.HOME;
    process.env.HOME = join(tmp.dir, "home", "me");
    mkdirSync(process.env.HOME, { recursive: true });
    try {
      const p = new ScriptedProvider([{ content: [text("ok")] }]);
      const cand = await replay(
        { ...baseline(), cwd: join(tmp.dir, "home") },
        {},
        { provider: p, config: parseConfig("builtins: { claudeCode: { enabled: true } }") },
      );
      expect(cand.replay?.warnings.join()).toContain("built-in Claude Code tools are off");
      // Naming the folder on purpose is allowed.
      const p2 = new ScriptedProvider([{ content: [text("ok")] }]);
      const named = await replay(
        { ...baseline(), cwd: join(tmp.dir, "home") },
        {},
        {
          provider: p2,
          config: parseConfig(`builtins: { claudeCode: { enabled: true, root: ${JSON.stringify(join(tmp.dir))} } }`),
        },
      );
      expect(named.replay?.warnings.join()).not.toContain("built-in Claude Code tools are off");
    } finally {
      process.env.HOME = home;
    }
  });
});

describe("resolver and agent loop (8, 9, 10, 15)", () => {
  it("reuses the last recorded result once they run out, so a poll ends", async () => {
    const answers = ["pending", "pending", "done"];
    let n = 0;
    const base = recordedTrace({
      task: "Wait for the job",
      turns: [
        [toolUse("search", { q: "job 7" })],
        [toolUse("search", { q: "job 7" })],
        [toolUse("search", { q: "job 7" })],
        [text("Done.")],
      ],
      tools: () => answers[n++] as string,
    });
    const r = new Resolver(base.steps, { config: parseConfig("") });
    const got: unknown[] = [];
    for (let i = 0; i < 4; i++) got.push((await r.resolve({ name: "search", input: { q: "job 7" } })).content);
    expect(got).toEqual(["pending", "pending", "done", "done"]);
  });

  it("a forced tool_choice is lifted after the first turn that is not pause_turn", async () => {
    const base = baseline();
    base.request.tool_choice = { type: "any" };
    const p = new ScriptedProvider([
      { content: [text("searching")], stop_reason: "pause_turn" },
      { content: [toolUse("get_weather", { city: "Paris" })] },
      { content: [text("Sunny.")] },
    ]);
    await replay(base, {}, { provider: p });
    expect(p.requests[1]?.tool_choice).toEqual({ type: "any" });
    expect(p.requests[2]?.tool_choice).toEqual({ type: "auto" });
  });

  it("the simulator sees tools offered later in the replay", async () => {
    const owner = { name: "mcp__owners__owner", description: "OWNER-LOOKUP-TOOL", input_schema: { type: "object" } };
    const base = recordedTrace({
      task: "Who owns refunds?",
      turns: [[toolUse("ToolSearch", { query: "select:owner" })], [text("Unknown.")]],
      tools: () => "unused",
    });
    (base.steps[0] as { result: unknown }).result = [{ type: "tool_reference", tool_name: owner.name }];
    base.laterTools = [{ turn: 1, tool: owner }];
    const p = new ScriptedProvider([
      { content: [toolUse("ToolSearch", { query: "select:owner" })] },
      { content: [toolUse(owner.name, { service: "refunds" })] },
      { content: [text("Ledger.")] },
    ]);
    const sim = new ScriptedProvider([{ content: [text("Ledger team")] }]);
    const cand = await replay(
      base,
      {},
      { provider: p, simulator: sim, config: parseConfig("replay: { simulate: true }") },
    );
    expect(cand.steps[1]?.replay?.tier).toBe("simulated");
    expect(JSON.stringify(sim.requests[0])).toContain("OWNER-LOOKUP-TOOL");
  });

  it("a replay cut off by max_tokens mid tool call is incomplete, and refusals and cut-offs are noted", async () => {
    const cut = new ScriptedProvider([
      { content: [text("Let me check"), toolUse("get_weather", { city: "Pa" })], stop_reason: "max_tokens" },
    ]);
    const a = await replay(baseline(), {}, { provider: cut });
    expect(a.status).toBe("incomplete");
    expect(a.final.stopReason).toBe("max_tokens");
    expect(a.replay?.warnings.join()).toContain("max_tokens");
    const refused = new ScriptedProvider([{ content: [text("")], stop_reason: "refusal" }]);
    const b = await replay(baseline(), {}, { provider: refused });
    expect(b.final.stopReason).toBe("refusal");
    expect(b.replay?.warnings.join()).toContain("refus");
  });
});

describe("live servers (11)", () => {
  it("times out a slow call and stops calling a server after two failures", async () => {
    const live = new LiveTools(
      { slow: { command: [process.execPath, SLOW_SERVER], openWorld: false } },
      { timeoutMs: 300 },
    );
    try {
      await expect(live.call("slow", "hang", { q: "a" })).rejects.toThrow(/timed out/i);
      await expect(live.call("slow", "hang", { q: "b" })).rejects.toThrow(/timed out/i);
      const t0 = Date.now();
      await expect(live.call("slow", "get_weather", { city: "Paris" })).rejects.toThrow(/stopped calling/);
      expect(Date.now() - t0).toBeLessThan(200);
    } finally {
      await live.close();
    }
  }, 20_000);

  it("a success resets the failure count", async () => {
    const live = new LiveTools(
      { slow: { command: [process.execPath, SLOW_SERVER], openWorld: false } },
      { timeoutMs: 300 },
    );
    try {
      await expect(live.call("slow", "hang", { q: "a" })).rejects.toThrow(/timed out/i);
      expect((await live.call("slow", "get_weather", { city: "Paris" })).isError).toBe(false);
      await expect(live.call("slow", "hang", { q: "b" })).rejects.toThrow(/timed out/i);
      expect((await live.call("slow", "get_weather", { city: "Rome" })).isError).toBe(false);
    } finally {
      await live.close();
    }
  }, 20_000);
});

describe("batch runs (12)", () => {
  it("stops the batch when the model does not exist", async () => {
    for (const [status, message] of [
      [404, '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-sonet-5-5"}}'],
      [400, '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid model: claude-x"}}'],
    ] as const) {
      let calls = 0;
      const provider: Provider = {
        create: async () => {
          calls++;
          throw Object.assign(new Error(message), { status });
        },
      };
      const result = await runReplays({
        store: new TraceStore(tmp.dir),
        baselines: [baseline("tw_a"), baseline("tw_b"), baseline("tw_c")],
        changes: { model: "claude-sonet-5-5" },
        provider,
        config: parseConfig(""),
        concurrency: 1,
        repeat: 2,
      });
      expect(calls).toBe(1);
      expect(result.aborted).toMatch(/model/);
    }
  });

  it("other 400s do not stop the batch", async () => {
    let calls = 0;
    const provider: Provider = {
      create: async () => {
        calls++;
        throw Object.assign(new Error("400 messages: text content blocks must be non-empty"), { status: 400 });
      },
    };
    const result = await runReplays({
      store: new TraceStore(tmp.dir),
      baselines: [baseline("tw_a"), baseline("tw_b")],
      changes: {},
      provider,
      config: parseConfig(""),
      concurrency: 1,
    });
    expect(calls).toBe(2);
    expect(result.aborted).toBeUndefined();
  });
});

describe("replay command exit codes (14, 15)", () => {
  it("--fail-on-change exits 1 when every run is unreplayable, naming the traces", async () => {
    const api = await fakeApi(() => ({ content: [toolUse("search", { q: "weather" })] as Anthropic.ContentBlock[] }));
    try {
      const dir = join(tmp.dir, ".tw");
      new TraceStore(dir).save(baseline("tw_unrep"));
      const env = { ...process.env, TRACEWARP_ANTHROPIC_API_KEY: "test", TRACEWARP_UPSTREAM: api.url };
      const r = await run(process.execPath, [CLI, "--dir", dir, "replay", "--all", "--fail-on-change"], {
        env,
        cwd: tmp.dir,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("tw_unrep");
      const plain = await run(process.execPath, [CLI, "--dir", dir, "replay", "--all"], { env, cwd: tmp.dir });
      expect(plain.status).toBe(0);
    } finally {
      await api.close();
    }
  });

  it("tells a first-time user how to answer the Claude Code and MCP calls that stopped a replay", async () => {
    let n = 0;
    const api = await fakeApi(() => ({
      content: [
        n++ % 2 === 0 ? toolUse("Grep", { pattern: "zzz-not-recorded" }) : toolUse("mcp__docs__search", { q: "nope" }),
      ] as Anthropic.ContentBlock[],
    }));
    try {
      const dir = join(tmp.dir, ".tw");
      new TraceStore(dir).save(baseline("tw_hint"));
      const env = { ...process.env, TRACEWARP_ANTHROPIC_API_KEY: "test", TRACEWARP_UPSTREAM: api.url };
      const r = await run(process.execPath, [CLI, "--dir", dir, "replay", "--all", "--repeat", "2", "-j", "1"], {
        env,
        cwd: tmp.dir,
      });
      expect(r.stderr).toMatch(/tip: Grep had no recorded answer\. Add --claude-code-tools/);
      expect(r.stderr).toMatch(/tip: tools from MCP server docs had no recorded answer/);
    } finally {
      await api.close();
    }
  });

  it("warns on stderr when a replay ends in a refusal", async () => {
    const api = await fakeApi(() => ({ content: [], stop_reason: "refusal" }));
    try {
      const dir = join(tmp.dir, ".tw");
      new TraceStore(dir).save(baseline("tw_ref"));
      const env = { ...process.env, TRACEWARP_ANTHROPIC_API_KEY: "test", TRACEWARP_UPSTREAM: api.url };
      const r = await run(process.execPath, [CLI, "--dir", dir, "replay", "--all", "--json"], { env, cwd: tmp.dir });
      expect(r.stderr).toMatch(/refus/);
    } finally {
      await api.close();
    }
  });
});
