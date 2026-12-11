import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffTraces, failingTraces, summarize, type TraceDiff } from "../src/diff.js";
import { describeDivergence } from "../src/format.js";
import { keyFacts } from "../src/json.js";
import { parseJudgement } from "../src/judge.js";
import { costUsd } from "../src/pricing.js";
import { fakeMessage } from "../src/provider.js";
import { buildTrace, type Exchange, type Trace } from "../src/trace.js";
import { CLI, ROOT, recordedTrace, run, tempDir, text, toolUse } from "./helpers.js";

/** A finished trace whose exchanges answered with the given model and usage, one exchange per entry. */
function usageTrace(requestModel: string, replies: Array<{ model?: string; usage: Partial<Anthropic.Usage> }>): Trace {
  const exchanges: Exchange[] = replies.map((r, i) => ({
    startedAt: 1_000 + i,
    latencyMs: 10,
    appended: [],
    response: fakeMessage({
      model: r.model ?? requestModel,
      content: [text("done")],
      usage: { input_tokens: 0, output_tokens: 0, ...r.usage } as Anthropic.Usage,
    }),
  }));
  return buildTrace({
    id: `tw_usage${Math.random().toString(36).slice(2, 8)}`,
    createdAt: 1_000,
    source: "sdk",
    status: "complete",
    request: { model: requestModel, max_tokens: 100, messages: [{ role: "user", content: "hi" }] },
    exchanges,
  });
}

const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
});

describe("pricing: long-context tiers", () => {
  it("prices Claude Haiku 5.5 at $0.10/$0.50 up to 100K prompt tokens and $0.50/$2.50 above", () => {
    expect(costUsd("claude-haiku-5-5", usage(50_000, 1_000))).toBeCloseTo((50_000 * 0.1 + 1_000 * 0.5) / 1e6, 10);
    expect(costUsd("claude-haiku-5-5", usage(100_000, 1_000))).toBeCloseTo((100_000 * 0.1 + 1_000 * 0.5) / 1e6, 10);
    expect(costUsd("claude-haiku-5-5", usage(150_000, 1_000))).toBeCloseTo((150_000 * 0.5 + 1_000 * 2.5) / 1e6, 10);
  });

  it("counts cached prompt tokens toward the threshold and prices the cache from the tier's input rate", () => {
    // 20K uncached + 100K read from the cache = a 120K prompt: the higher card, cache reads at 0.1x of $0.50.
    expect(costUsd("claude-haiku-5-5", usage(20_000, 0, 100_000))).toBeCloseTo(
      (20_000 * 0.5 + 100_000 * 0.05) / 1e6,
      10,
    );
  });

  it("applies the tier per request, not to the whole run", () => {
    // Two 60K-token requests: each is under 100K, though together they are over it.
    const t = usageTrace("claude-haiku-5-5", [
      { usage: { input_tokens: 60_000, output_tokens: 20 } },
      { usage: { input_tokens: 60_000, output_tokens: 20 } },
    ]);
    const expected = (2 * 60_000 * 0.1 + 2 * 20 * 0.5) / 1e6;
    expect(t.usage.costUsd).toBeCloseTo(expected, 10);
    const d = diffTraces(t, t);
    expect(d.costUsd.baseline).toBeCloseTo(expected, 10);
  });

  it("prices the cache-neutral cost by the model that answered", () => {
    const t = usageTrace("claude-opus-5-5", [
      { model: "claude-haiku-5-5", usage: { input_tokens: 10_000, output_tokens: 100 } },
    ]);
    expect(diffTraces(t, t).costUsd.baseline).toBeCloseTo((10_000 * 0.1 + 100 * 0.5) / 1e6, 10);
  });
});

describe("pricing: 1-hour cache writes", () => {
  it("prices 1-hour cache writes at 2x input and 5-minute writes at 1.25x", () => {
    const t = usageTrace("claude-sonnet-5-5", [
      {
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 3_000,
          cache_creation: { ephemeral_1h_input_tokens: 1_000, ephemeral_5m_input_tokens: 2_000 },
        } as Partial<Anthropic.Usage>,
      },
    ]);
    expect(t.usage.costUsd).toBeCloseTo((1_000 * 2 * 2 + 2_000 * 2 * 1.25) / 1e6, 10);
  });

  it("keeps 1.25x for every write when the breakdown is missing", () => {
    const t = usageTrace("claude-sonnet-5-5", [{ usage: { cache_creation_input_tokens: 1_000 } }]);
    expect(t.usage.costUsd).toBeCloseTo((1_000 * 2 * 1.25) / 1e6, 10);
  });
});

describe("keyFacts", () => {
  it("reads thousands separators as one number", () => {
    expect(keyFacts("about 1,000,000 rows")).toEqual(keyFacts("about 1000000 rows"));
    expect([...keyFacts("costs $1,500.50")]).toEqual(["1500.50"]);
  });

  it("does not merge a comma-separated list of numbers", () => {
    expect([...keyFacts("Pick 1,2 or 3")].sort()).toEqual(["1", "2", "3"]);
  });

  it("keeps names with accented letters", () => {
    expect(keyFacts("deploy café-api in naïve-mode")).toEqual(new Set(["café-api", "naïve-mode"]));
  });
});

describe("first divergence follows the alignment", () => {
  const files = (_: string, input: Record<string, unknown>) => `contents of ${input.path}`;
  const read = (path: string) => toolUse("search", { path });

  it("reports an extra call when the replay added one before the recorded calls", () => {
    const base = recordedTrace({
      task: "Read a and b",
      turns: [[read("a")], [read("b")], [text("done")]],
      tools: files,
    });
    const cand = recordedTrace({
      task: "Read a and b",
      turns: [[read("z")], [read("a")], [read("b")], [text("done")]],
      tools: files,
    });
    const d = diffTraces(base, cand);
    expect(d.tools.added).toEqual(["search"]);
    expect(d.firstDivergence).toMatchObject({ step: 0, kind: "extra_call", candidate: "search" });
    expect(describeDivergence(d)).toBe("step 1: made an extra call to search");
  });

  it("reports a missing call when the replay skipped a recorded one", () => {
    const base = recordedTrace({
      task: "t",
      turns: [[read("z")], [read("a")], [read("b")], [text("done")]],
      tools: files,
    });
    const cand = recordedTrace({ task: "t", turns: [[read("a")], [read("b")], [text("done")]], tools: files });
    expect(diffTraces(base, cand).firstDivergence).toMatchObject({ step: 0, kind: "missing_call", baseline: "search" });
  });

  it("still reports a different tool and different arguments at the right step", () => {
    const weather = (_: string, input: Record<string, unknown>) => `sunny in ${input.city}`;
    const base = recordedTrace({
      task: "t",
      turns: [[toolUse("get_weather", { city: "Paris" })], [toolUse("get_weather", { city: "Rome" })], [text("ok")]],
      tools: weather,
    });
    const args = recordedTrace({
      task: "t",
      turns: [[toolUse("get_weather", { city: "Paris" })], [toolUse("get_weather", { city: "Milan" })], [text("ok")]],
      tools: weather,
    });
    expect(diffTraces(base, args).firstDivergence).toMatchObject({ step: 1, kind: "arguments" });
    const other = recordedTrace({
      task: "t",
      turns: [[toolUse("get_weather", { city: "Paris" })], [toolUse("search", { q: "Rome" })], [text("ok")]],
      tools: weather,
    });
    expect(diffTraces(base, other).firstDivergence).toMatchObject({
      step: 1,
      kind: "tool",
      baseline: "get_weather",
      candidate: "search",
    });
  });
});

describe("parseJudgement", () => {
  it("ignores stray braces around the JSON", () => {
    expect(
      parseJudgement('Comparing {the two} answers:\n{"verdict":"changed","reason":"lost {x}","lost":["x"]}\nDone }'),
    ).toEqual({ verdict: "changed", reason: "lost {x}", lost: ["x"] });
  });

  it("takes the last object with a valid verdict", () => {
    expect(
      parseJudgement('Format: {"verdict": "same|changed"}. Answer: {"verdict":"same","reason":"a \\"}\\" b"}'),
    ).toMatchObject({ verdict: "same", reason: 'a "}" b' });
  });
});

describe("batch summary", () => {
  it("counts traces that were unreplayable in most of their replays", () => {
    const base = recordedTrace({ task: "t", turns: [[text("ok")]], tools: () => "", id: "tw_unrep" });
    const other = recordedTrace({ task: "t", turns: [[text("ok")]], tools: () => "", id: "tw_fine" });
    const unrep = { ...base, id: "tw_unrep_replay", status: "unreplayable" as const };
    const diffs = [diffTraces(base, unrep), diffTraces(base, unrep), diffTraces(base, base), diffTraces(other, other)];
    const s = summarize(diffs);
    expect(s.unreplayableTraces).toBe(1);
    expect(s.changedTraces).toBe(0);
  });
});

describe("why a replay failed (hands-on test)", () => {
  it("names the API error, not a missing tool call", () => {
    const base = recordedTrace({ task: "t", turns: [[toolUse("search", { q: "x" })], [text("ok")]], tools: () => "r" });
    const failed = recordedTrace({ task: "t", turns: [[text("")]], tools: () => "", id: "tw_err" });
    const err = {
      ...failed,
      status: "error" as const,
      replay: { baselineId: base.id, changes: {}, warnings: [], error: "404 model: claude-hiaku-5-5" },
    };
    const d = diffTraces(base, err);
    expect(d.verdict).toBe("error");
    expect(describeDivergence(d)).toBe("replay failed: 404 model: claude-hiaku-5-5");
  });

  it("names the tool call nothing could answer", () => {
    const base = recordedTrace({ task: "t", turns: [[toolUse("search", { q: "x" })], [text("ok")]], tools: () => "r" });
    const cand = recordedTrace({
      task: "t",
      turns: [[toolUse("search", { q: "y" })], [text("ok")]],
      tools: () => "r",
      id: "tw_u",
    });
    const step = cand.steps[0];
    if (step) step.replay = { tier: "unreplayable" } as never;
    const d = diffTraces(base, { ...cand, status: "unreplayable" as const });
    expect(describeDivergence(d)).toBe("step 1: nothing could answer search, so the replay stopped");
  });
});

describe("--fail-on-change", () => {
  it("fails a trace whose replays were changed or unreplayable, not only one or the other", () => {
    const base = recordedTrace({ task: "t", turns: [[text("The answer is 42.")]], tools: () => "", id: "tw_a" });
    const changed = recordedTrace({ task: "t", turns: [[text("The answer is 17.")]], tools: () => "", id: "tw_c" });
    const unrep = { ...base, id: "tw_u", status: "unreplayable" as const };
    const mixed = [diffTraces(base, changed), diffTraces(base, unrep)];
    expect(mixed[0]?.verdict).toBe("changed");
    expect(failingTraces(mixed, "any")).toEqual(["tw_a"]);
    expect(failingTraces(mixed, "answer")).toEqual(["tw_a"]);
    expect(failingTraces([diffTraces(base, base), diffTraces(base, unrep)], "any")).toEqual([]);
    expect(failingTraces([diffTraces(base, base)], "answer")).toEqual([]);
  });
});

describe("package", () => {
  it("does not ship source maps that point at unshipped sources", () => {
    const build = JSON.parse(readFileSync(join(ROOT, "tsconfig.build.json"), "utf8"));
    expect(build.compilerOptions.sourceMap).toBe(false);
    expect(build.compilerOptions.declarationMap ?? false).toBe(false);
  });

  it("exports the report renderers and answerChanged", async () => {
    const api = await import("../src/index.js");
    expect(typeof api.renderReport).toBe("function");
    expect(typeof api.renderMarkdown).toBe("function");
    expect(typeof api.answerChanged).toBe("function");
  });
});

describe("tracewarp report (CLI)", () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  it("keeps the reason a run stopped early", async () => {
    const base = recordedTrace({ task: "t", turns: [[text("ok")]], tools: () => "" });
    const diffs: TraceDiff[] = [diffTraces(base, base)];
    const dir = join(tmp.dir, ".tw");
    const runDir = join(dir, "runs", "run_test1");
    mkdirSync(runDir, { recursive: true });
    const reason = "the API refused the request (401): invalid x-api-key";
    writeFileSync(
      join(runDir, "summary.json"),
      JSON.stringify({ id: "run_test1", createdAt: 1_000, changes: {}, summary: summarize(diffs), aborted: reason }),
    );
    writeFileSync(join(runDir, "diffs.json"), JSON.stringify(diffs));
    const md = await run(process.execPath, [CLI, "--dir", dir, "report", "--md"], { cwd: tmp.dir });
    expect(md.status).toBe(0);
    expect(md.stdout).toContain("invalid x-api-key");
    expect(readFileSync(join(runDir, "report.html"), "utf8")).toContain("invalid x-api-key");
  });
});
