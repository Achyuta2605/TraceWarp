import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startRecordingProxy } from "../src/capture.js";
import { enrichFromOverwatch } from "../src/overwatch.js";
import { fakeMessage } from "../src/provider.js";
import { Recorder } from "../src/recorder.js";
import { messageFromSse } from "../src/sse.js";
import { TraceStore } from "../src/trace.js";
import { CLI, fakeApi, recordedTrace, run, sseFor, tempDir, text, toolUse } from "./helpers.js";

/** The assistant message a client resends for a reply. */
function asSent(m: Anthropic.Message): Anthropic.MessageParam {
  return { role: "assistant", content: m.content as Anthropic.MessageParam["content"] };
}

function toolResult(id: string, content: string): Anthropic.MessageParam {
  return { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] };
}

describe("Recorder (review fixes)", () => {
  let tmp: ReturnType<typeof tempDir>;
  let store: TraceStore;
  let rec: Recorder;
  beforeEach(() => {
    tmp = tempDir();
    store = new TraceStore(tmp.dir);
    rec = new Recorder({ store, source: "proxy" });
  });
  afterEach(() => tmp.cleanup());

  it("continues the same trace after a pause_turn, when the client resends the paused reply last", () => {
    const first: Anthropic.MessageParam[] = [{ role: "user", content: "Search the web for X" }];
    const paused = fakeMessage({ content: [text("Searching...")], stop_reason: "pause_turn" });
    rec.record({ body: { model: "m", system: "s", messages: first }, response: paused, startedAt: 1, latencyMs: 1 });
    rec.record({
      body: { model: "m", system: "s", messages: [...first, asSent(paused)] },
      response: fakeMessage({ content: [text("Found it.")] }),
      startedAt: 2,
      latencyMs: 1,
    });
    const traces = store.list();
    expect(traces).toHaveLength(1);
    expect(traces[0]?.status).toBe("complete");
    expect(traces[0]?.exchanges).toHaveLength(2);
  });

  it("a side call on another model that carries the same tool_result does not join the main trace", () => {
    const use = toolUse("get_weather", { city: "Paris" });
    const first: Anthropic.MessageParam[] = [{ role: "user", content: "Weather?" }];
    const r1 = fakeMessage({ content: [use] });
    const tools = [{ name: "get_weather", input_schema: { type: "object" } }];
    rec.record({
      body: { model: "big", system: "agent", tools, messages: first },
      response: r1,
      startedAt: 1,
      latencyMs: 1,
    });
    const history = [...first, asSent(r1), toolResult(use.id, "sunny")];
    // A summariser on another model with another system prompt and no tools, sent the same history.
    rec.record({
      body: { model: "small", system: "Summarise this conversation.", messages: history },
      response: fakeMessage({ content: [text("User asked about weather.")] }),
      startedAt: 2,
      latencyMs: 1,
    });
    expect(rec.openTraces).toBe(1);
    rec.record({
      body: { model: "big", system: "agent", tools, messages: history },
      response: fakeMessage({ content: [text("Sunny.")] }),
      startedAt: 3,
      latencyMs: 1,
    });
    expect(rec.openTraces).toBe(0);
    const main = store.list().find((t) => t.request.model === "big");
    expect(main?.exchanges).toHaveLength(2);
    expect(main?.steps[0]).toMatchObject({ name: "get_weather", result: "sunny" });
  });

  it("a stream that ends without message_stop is saved as incomplete", () => {
    const full = sseFor(fakeMessage({ content: [text("Half an ans")] }));
    const cut = full.slice(0, full.indexOf("event: message_delta"));
    const response = messageFromSse(cut);
    expect(response.stop_reason).toBeNull();
    rec.record({
      body: { model: "m", messages: [{ role: "user", content: "hi" }] },
      response,
      startedAt: 1,
      latencyMs: 1,
    });
    expect(store.list()[0]?.status).toBe("incomplete");
  });

  it("strips metadata.user_id from the recorded request", () => {
    rec.record({
      body: {
        model: "m",
        metadata: { user_id: "user_abc_account_123_session_x" },
        messages: [{ role: "user", content: "hi" }],
      },
      response: fakeMessage({ content: [text("hello")] }),
      startedAt: 1,
      latencyMs: 1,
    });
    rec.record({
      body: { model: "m", metadata: { user_id: "u", other: 1 }, messages: [{ role: "user", content: "yo" }] },
      response: fakeMessage({ content: [text("hello")] }),
      startedAt: 2,
      latencyMs: 1,
    });
    const [a, b] = store.list().sort((x, y) => x.createdAt - y.createdAt);
    expect(a?.request).not.toHaveProperty("metadata");
    expect(b?.request.metadata).toEqual({ other: 1 });
    expect(JSON.stringify(store.list())).not.toContain("account_123");
  });

  it("keeps anthropic-beta values that only a later call of the trace sent", () => {
    const use = toolUse("get_weather", { city: "Paris" });
    const first: Anthropic.MessageParam[] = [{ role: "user", content: "Weather?" }];
    const r1 = fakeMessage({ content: [use] });
    rec.record({
      body: { model: "m", messages: first },
      headers: { "anthropic-beta": "a-1,b-2", "anthropic-version": "2023-06-01" },
      response: r1,
      startedAt: 1,
      latencyMs: 1,
    });
    rec.record({
      body: { model: "m", messages: [...first, asSent(r1), toolResult(use.id, "sunny")] },
      headers: { "anthropic-beta": "b-2, c-3" },
      response: fakeMessage({ content: [text("Sunny.")] }),
      startedAt: 2,
      latencyMs: 1,
    });
    expect(store.list()[0]?.headers).toEqual({ "anthropic-beta": "a-1,b-2,c-3", "anthropic-version": "2023-06-01" });
  });
});

describe("recording proxy (review fixes)", () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  it("forwards a request sent with Expect: 100-continue (as curl does for large bodies)", async () => {
    const api = await fakeApi(() => ({ content: [text("ok")] }));
    const rec = new Recorder({ store: new TraceStore(tmp.dir), source: "proxy" });
    const proxy = await startRecordingProxy(rec, { upstream: api.url });
    try {
      const body = JSON.stringify({ model: "m", max_tokens: 5, messages: [{ role: "user", content: "hi" }] });
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          `${proxy.url}/v1/messages`,
          { method: "POST", headers: { "content-type": "application/json", expect: "100-continue" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.on("continue", () => req.end(body));
      });
      expect(status).toBe(200);
    } finally {
      await proxy.close();
      await api.close();
    }
  });

  it("says why the upstream could not be reached", async () => {
    // A port that was just freed, so nothing listens on it.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    const rec = new Recorder({ store: new TraceStore(tmp.dir), source: "proxy" });
    const proxy = await startRecordingProxy(rec, { upstream: `http://127.0.0.1:${port}` });
    try {
      const res = await fetch(`${proxy.url}/v1/messages`, { method: "POST", body: "{}" });
      expect(res.status).toBe(502);
      expect(JSON.stringify(await res.json())).toContain("ECONNREFUSED");
    } finally {
      await proxy.close();
    }
  });

  it("passes every set-cookie header through", async () => {
    const server: Server = createServer((_req, res) => {
      res.setHeader("set-cookie", ["a=1; Path=/", "b=2; Path=/"]);
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as AddressInfo;
    const rec = new Recorder({ store: new TraceStore(tmp.dir), source: "proxy" });
    const proxy = await startRecordingProxy(rec, { upstream: `http://127.0.0.1:${port}` });
    try {
      const res = await fetch(`${proxy.url}/v1/models`);
      expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    } finally {
      await proxy.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("tracewarp record (review fixes)", () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  const record = (script: string, env: NodeJS.ProcessEnv = {}) =>
    run(
      process.execPath,
      [
        CLI,
        "--dir",
        join(tmp.dir, ".tw"),
        "record",
        "--upstream",
        "http://127.0.0.1:9",
        "--",
        process.execPath,
        "-e",
        script,
      ],
      { env: { ...process.env, ...env } },
    );

  it("exits with 128 + the signal number when the agent is killed by a signal", async () => {
    const r = await record("process.kill(process.pid, 'SIGTERM')");
    expect(r.status).toBe(143);
  });

  it("tells the agent not to send the local proxy through HTTP_PROXY", async () => {
    const r = await record("console.log(process.env.NO_PROXY + '|' + process.env.no_proxy)", {
      NO_PROXY: "corp.example",
      no_proxy: undefined,
      HTTP_PROXY: "http://proxy.invalid:3128",
    });
    expect(r.stdout.trim()).toBe("corp.example,127.0.0.1,localhost|corp.example,127.0.0.1,localhost");
  });

  it("forwards Ctrl+C to the agent when tracewarp has no terminal (CI, scripts)", async () => {
    const { spawn } = await import("node:child_process");
    const script =
      "let n = 0; process.on('SIGINT', () => { n++; }); console.log('ready'); setTimeout(() => { console.log('sigints=' + n); process.exit(0); }, 600);";
    const child = spawn(
      process.execPath,
      [
        CLI,
        "--dir",
        join(tmp.dir, ".tw"),
        "record",
        "--upstream",
        "http://127.0.0.1:9",
        "--",
        process.execPath,
        "-e",
        script,
      ],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      // No TTY: only tracewarp gets the signal, as when a script or CI runner stops it.
      if (out.includes("ready") && !out.includes("sent")) {
        out += "sent";
        child.kill("SIGINT");
      }
    });
    const status = await new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    expect(out).toContain("sigints=1");
    expect(status).toBe(0);
  });
});

describe("AgentOverwatch import (review fixes)", () => {
  it("matches a call whose stored params were truncated, by tool name and nearest time", () => {
    const tmp = tempDir();
    try {
      const dbPath = join(tmp.dir, "ao.db");
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, server_name TEXT NOT NULL, started_at INTEGER NOT NULL);
        CREATE TABLE calls (id INTEGER PRIMARY KEY, session_id TEXT, method TEXT, tool_name TEXT, request_json TEXT, status TEXT, started_at INTEGER, duration_ms REAL);`);
      db.prepare("INSERT INTO sessions VALUES ('s1', 'docs-api', 0)").run();
      const big = "x".repeat(40_000);
      const stored = `${JSON.stringify({ name: "search", arguments: { query: big } }).slice(0, 32_768)}…[truncated, 40050 bytes total]`;
      db.prepare(
        "INSERT INTO calls (session_id, method, tool_name, request_json, status, started_at, duration_ms) VALUES ('s1', 'tools/call', 'search', ?, 'ok', 1100, 7)",
      ).run(stored);
      db.close();
      const trace = recordedTrace({
        task: "Search",
        turns: [[toolUse("search", { query: big })], [text("Done.")]],
        tools: () => "found",
      });
      const r = enrichFromOverwatch([trace], dbPath);
      expect(r).toMatchObject({ matched: 1, unmatched: 0, approximate: 1 });
      expect(trace.steps[0]).toMatchObject({ server: "docs-api", mcpLatencyMs: 7, mcpMatch: "approximate" });
    } finally {
      tmp.cleanup();
    }
  });

  it("does not match a truncated call by name when it is far off in time (another session)", () => {
    const tmp = tempDir();
    try {
      const dbPath = join(tmp.dir, "ao.db");
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, server_name TEXT NOT NULL, started_at INTEGER NOT NULL);
        CREATE TABLE calls (id INTEGER PRIMARY KEY, session_id TEXT, method TEXT, tool_name TEXT, request_json TEXT, status TEXT, started_at INTEGER, duration_ms REAL);`);
      db.prepare("INSERT INTO sessions VALUES ('s1', 'docs-api', 0)").run();
      const big = "x".repeat(40_000);
      const stored = `${JSON.stringify({ name: "search", arguments: { query: big } }).slice(0, 32_768)}…[truncated, 40050 bytes total]`;
      db.prepare(
        "INSERT INTO calls (session_id, method, tool_name, request_json, status, started_at, duration_ms) VALUES ('s1', 'tools/call', 'search', ?, 'ok', 1100 + 120_000, 7)",
      ).run(stored);
      db.close();
      const trace = recordedTrace({
        task: "Search",
        turns: [[toolUse("search", { query: big })], [text("Done.")]],
        tools: () => "found",
      });
      const r = enrichFromOverwatch([trace], dbPath);
      expect(r).toMatchObject({ matched: 0, unmatched: 1, approximate: 0 });
      expect(trace.steps[0]?.server).toBeUndefined();
    } finally {
      tmp.cleanup();
    }
  });
});
