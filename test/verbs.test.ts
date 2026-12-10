import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parsePrRef, runVerb, type VerbDeps } from "../src/cli/verbs.ts";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { type DraftStore, fileDraftStore, type SavedDraft } from "../src/core/review/drafts.ts";
import type { Feedback } from "../src/core/review/feedback.ts";
import type { ReviewDraft } from "../src/core/review/schema.ts";
import type { SnoozeStore, Snoozes } from "../src/core/snooze.ts";
import { item, NOW, result } from "./fixtures.ts";

const DRAFT: ReviewDraft = {
  summary: "Looks solid overall.",
  comments: [{ path: "src/app.ts", line: 12, side: "RIGHT", body: "Guard against null." }],
  threadFollowUps: [{ thread: 1, path: "src/old.ts", status: "addressed", note: "Fixed." }],
  suggestedVerdict: "approve",
};

const FEEDBACK: Feedback = {
  since: { oid: "abc1234", at: "2026-01-01T00:00:00Z" },
  threads: [],
  reviews: [],
  comments: [{ author: "bob", body: "Please rename this.", createdAt: "2026-01-01T01:00:00Z" }],
};

function memoryDraftStore(initial: SavedDraft[] = []): DraftStore & { items: SavedDraft[] } {
  const key = (pr: { repo?: string; number?: number }) => `${(pr.repo ?? "").toLowerCase()}#${pr.number ?? 0}`;
  const map = new Map(initial.map((d) => [key(d), d]));
  return {
    get items() {
      return [...map.values()];
    },
    load: () => [...map.values()],
    save: (pr, saved) => {
      const entry = { ...saved, repo: pr.repo, number: pr.number };
      map.set(key(entry), entry);
    },
    remove: (pr) => {
      map.delete(key(pr));
    },
  };
}

function memorySnoozeStore(initial: Snoozes = {}): SnoozeStore & { current: Snoozes } {
  let state: Snoozes = { ...initial };
  return {
    get current() {
      return state;
    },
    load: () => state,
    save: (next) => {
      state = { ...next };
    },
  };
}

function makeHarness(overrides: Partial<VerbDeps> = {}) {
  const pr = item("PR7", "NEEDS_REREVIEW", {
    repo: "acme/api",
    number: 7,
    headOid: "head7",
    lastReviewedCommitOid: "prev7",
    pastReviewers: ["bob"],
  });
  const own = item("PR9", "MY_PR_ACTION_NEEDED", {
    repo: "acme/api",
    number: 9,
    author: "me",
    headOid: "head9",
  });
  const draftStore = memoryDraftStore();
  const snoozeStore = memorySnoozeStore();
  let output = "";

  const deps: VerbDeps = {
    loadConfig: () => DEFAULT_CONFIG,
    loadQueue: vi.fn(async () => result([pr, own], { viewer: "me" })),
    isAgentInstalled: (bin) => bin === "claude" || bin === "codex",
    draftStore,
    snoozeStore,
    runHeadlessReview: vi.fn(async () => DRAFT),
    postDraft: vi.fn(async () => "Approved acme/api#7"),
    approvePR: vi.fn(async () => "Approved acme/api#7"),
    markReady: vi.fn(async () => "acme/api#9 is ready for review"),
    rerequestReviews: vi.fn(async () => "Re-requested @bob on acme/api#7"),
    mergePR: vi.fn(async (_p, method) => `Merge requested on acme/api#9 (${method})`),
    loadFeedback: vi.fn(async () => FEEDBACK),
    checkoutBlocker: vi.fn(() => null),
    runHandoff: vi.fn(async () => 0),
    runFix: vi.fn(() => 0),
    runSteward: vi.fn(() => 0),
    stdout: (text) => {
      output += text;
    },
    now: () => new Date(NOW),
    ...overrides,
  };

  return { deps, pr, own, draftStore, snoozeStore, stdout: () => output };
}

describe("parsePrRef", () => {
  test("accepts owner/repo#n and PR URLs", () => {
    expect(parsePrRef("acme/api#42")).toEqual({ repo: "acme/api", number: 42 });
    expect(parsePrRef("https://github.com/acme/api/pull/42")).toEqual({ repo: "acme/api", number: 42 });
    expect(parsePrRef("https://github.com/acme/api/pull/42/files")).toEqual({ repo: "acme/api", number: 42 });
  });

  test("rejects malformed references", () => {
    expect(() => parsePrRef("not-a-pr")).toThrow(/Invalid PR reference/);
    expect(() => parsePrRef("acme/api#0")).toThrow(/Invalid PR number/);
  });
});

describe("PR resolution", () => {
  test("refetches once when missing from cache, skips second fetch when already fresh", async () => {
    const freshPr = item("PR55", "NEEDS_INITIAL_REVIEW", { repo: "acme/web", number: 55 });
    const loadQueue = vi
      .fn()
      .mockResolvedValueOnce(result([], { fromCache: true }))
      .mockResolvedValueOnce(result([freshPr], { fromCache: false }));
    const h = makeHarness({ loadQueue });

    const code = await runVerb("approve", ["https://github.com/acme/web/pull/55", "--json"], h.deps);
    expect(code).toBe(0);
    expect(loadQueue).toHaveBeenNthCalledWith(1, { config: DEFAULT_CONFIG, includeApproved: true });
    expect(loadQueue).toHaveBeenNthCalledWith(2, { config: DEFAULT_CONFIG, refresh: true, includeApproved: true });
    expect(h.deps.approvePR).toHaveBeenCalledWith(freshPr);

    const freshMiss = vi.fn(async () => result([], { fromCache: false }));
    const h2 = makeHarness({ loadQueue: freshMiss });
    await expect(runVerb("approve", ["acme/web#999", "--json"], h2.deps)).rejects.toThrow("PR acme/web#999 not found in your queue");
    expect(freshMiss).toHaveBeenCalledTimes(1);
  });
});

describe("non-interactive CLI verbs", () => {
  test("agents --json returns installed agents and config", async () => {
    const h = makeHarness({
      loadConfig: () => ({
        ...DEFAULT_CONFIG,
        agent: { ...DEFAULT_CONFIG.agent, default: "codex", maxConcurrent: 3, confirmBeforePosting: false },
      }),
      isAgentInstalled: (bin) => bin === "claude" || bin === "codex",
    });
    expect(await runVerb("agents", ["--json"], h.deps)).toBe(0);
    expect(JSON.parse(h.stdout())).toEqual({
      default: "codex",
      installed: [
        { id: "codex", label: "Codex" },
        { id: "claude", label: "Claude" },
      ],
      maxConcurrent: 3,
      confirmBeforePosting: false,
    });
  });

  test("drafts --json prints [] when empty and full entries when populated", async () => {
    const h = makeHarness();
    expect(await runVerb("drafts", ["--json"], h.deps)).toBe(0);
    expect(JSON.parse(h.stdout())).toEqual([]);

    const h2 = makeHarness({
      draftStore: memoryDraftStore([
        {
          prId: "PR7",
          repo: "acme/api",
          number: 7,
          headOid: "head7",
          createdAt: "2026-01-02T00:00:00.000Z",
          draft: DRAFT,
        },
      ]),
    });
    expect(await runVerb("drafts", ["--json"], h2.deps)).toBe(0);
    expect(JSON.parse(h2.stdout())).toEqual([
      {
        repo: "acme/api",
        number: 7,
        headOid: "head7",
        createdAt: "2026-01-02T00:00:00.000Z",
        agent: "claude",
        draft: DRAFT,
      },
    ]);
  });

  test("review saves draft, refuses without --replace, and overwrites with --replace", async () => {
    const h = makeHarness();
    expect(await runVerb("review", ["acme/api#7", "--json", "--agent", "codex"], h.deps)).toBe(0);
    const saved = JSON.parse(h.stdout());
    expect(saved).toEqual({
      repo: "acme/api",
      number: 7,
      headOid: "head7",
      createdAt: new Date(NOW).toISOString(),
      agent: "codex",
      draft: DRAFT,
    });
    expect(h.draftStore.items).toHaveLength(1);

    await expect(runVerb("review", ["acme/api#7", "--json"], h.deps)).rejects.toThrow(/already exists/);

    const updatedDraft: ReviewDraft = { ...DRAFT, summary: "Updated summary." };
    (h.deps.runHeadlessReview as ReturnType<typeof vi.fn>).mockResolvedValueOnce(updatedDraft);
    expect(await runVerb("review", ["acme/api#7", "--json", "--replace"], h.deps)).toBe(0);
    expect(h.draftStore.items[0]?.draft.summary).toBe("Updated summary.");
  });

  test("review does not save a draft if cancelled via SIGTERM", async () => {
    const h = makeHarness({
      runHeadlessReview: (_pr, _cfg, _agent, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          process.emit("SIGTERM", "SIGTERM");
        }),
    });
    await expect(runVerb("review", ["acme/api#7", "--json"], h.deps)).rejects.toThrow("Review cancelled");
    expect(h.draftStore.items).toHaveLength(0);
  });

  test("post submits draft with stored headOid, removes it, and fails when missing", async () => {
    const h = makeHarness();
    await expect(runVerb("post", ["acme/api#7", "--event", "approve", "--json"], h.deps)).rejects.toThrow("No saved draft for acme/api#7");

    h.draftStore.save(h.pr, {
      prId: h.pr.id,
      repo: h.pr.repo,
      number: h.pr.number,
      headOid: "stored-oid",
      createdAt: new Date(NOW).toISOString(),
      agent: "claude",
      draft: DRAFT,
    });

    expect(await runVerb("post", ["acme/api#7", "--event", "approve", "--json"], h.deps)).toBe(0);
    expect(h.deps.postDraft).toHaveBeenCalledWith(h.pr, DRAFT, "stored-oid", "APPROVE");
    expect(h.draftStore.items).toHaveLength(0);
    expect(JSON.parse(h.stdout())).toEqual({ status: "Approved acme/api#7" });
  });

  test("post keeps draft if posting fails", async () => {
    const h = makeHarness({
      postDraft: vi.fn(async () => {
        throw new Error("You already have a pending review on acme/api#7. Submit or discard it first.");
      }),
    });
    h.draftStore.save(h.pr, {
      prId: h.pr.id,
      headOid: "stored-oid",
      createdAt: new Date(NOW).toISOString(),
      draft: DRAFT,
    });
    await expect(runVerb("post", ["acme/api#7", "--event", "pending", "--json"], h.deps)).rejects.toThrow(
      /You already have a pending review/,
    );
    expect(h.draftStore.items).toHaveLength(1);
  });

  test("discard removes the saved draft without querying the queue and prints nothing", async () => {
    const h = makeHarness({ loadQueue: vi.fn(async () => result([])) });
    h.draftStore.save(h.pr, { prId: h.pr.id, headOid: "head7", createdAt: new Date(NOW).toISOString(), draft: DRAFT });
    expect(await runVerb("discard", ["ACME/API#7"], h.deps)).toBe(0);
    expect(h.draftStore.items).toHaveLength(0);
    expect(h.deps.loadQueue).not.toHaveBeenCalled();
    expect(h.stdout()).toBe("");
  });

  test("approve, ready, rerequest, merge wrap core actions and print { status }", async () => {
    for (const [verb, args, expected] of [
      ["approve", ["acme/api#7", "--json"], "Approved acme/api#7"],
      ["ready", ["acme/api#9", "--json"], "acme/api#9 is ready for review"],
      ["rerequest", ["acme/api#7", "--json"], "Re-requested @bob on acme/api#7"],
      ["merge", ["acme/api#9", "--method", "squash", "--json"], "Merge requested on acme/api#9 (squash)"],
    ] as const) {
      const h = makeHarness();
      expect(await runVerb(verb, [...args], h.deps)).toBe(0);
      expect(JSON.parse(h.stdout())).toEqual({ status: expected });
    }

    const h = makeHarness();
    await expect(runVerb("merge", ["acme/api#9", "--method", "fast-forward", "--json"], h.deps)).rejects.toThrow(/--method/);
  });

  test("snooze and unsnooze update snoozeStore and print nothing", async () => {
    const h = makeHarness();
    expect(await runVerb("snooze", ["acme/api#7"], h.deps)).toBe(0);
    expect(h.snoozeStore.current.PR7).toMatchObject({ bucket: "NEEDS_REREVIEW", headOid: "head7", at: NOW });
    expect(h.stdout()).toBe("");

    expect(await runVerb("unsnooze", ["acme/api#7"], h.deps)).toBe(0);
    expect(h.snoozeStore.current.PR7).toBeUndefined();
    expect(h.stdout()).toBe("");
  });

  test("handoff, fix, and steward delegate to interactive runners", async () => {
    const h = makeHarness();
    expect(await runVerb("handoff", ["acme/api#7", "--agent", "codex"], h.deps)).toBe(0);
    expect(h.deps.runHandoff).toHaveBeenCalledWith(h.pr, expect.objectContaining({ id: "codex" }), DEFAULT_CONFIG);

    expect(await runVerb("fix", ["acme/api#9", "--agent", "claude"], h.deps)).toBe(0);
    expect(h.deps.loadFeedback).toHaveBeenCalledWith(h.own, "me", DEFAULT_CONFIG.filters);
    expect(h.deps.runFix).toHaveBeenCalledWith(h.own, expect.objectContaining({ id: "claude" }), FEEDBACK, DEFAULT_CONFIG);

    expect(await runVerb("steward", ["acme/api#9"], h.deps)).toBe(0);
    expect(h.deps.runSteward).toHaveBeenCalledWith(h.own, DEFAULT_CONFIG);

    await expect(runVerb("steward", ["acme/api#7"], h.deps)).rejects.toThrow("Steward only works on your own PRs");
  });

  test("fix fails when there is no new feedback", async () => {
    const h = makeHarness({
      loadFeedback: vi.fn(async () => ({ ...FEEDBACK, comments: [] })),
    });
    await expect(runVerb("fix", ["acme/api#9"], h.deps)).rejects.toThrow("No new comments on acme/api#9 since abc1234");
  });
});

describe("shared fileDraftStore between CLI and TUI", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("a draft created via review shows up in fileDraftStore.load() and post removes it", async () => {
    const cache = mkdtempSync(join(tmpdir(), "gh-prq-verbs-"));
    dirs.push(cache);
    vi.stubEnv("XDG_CACHE_HOME", cache);

    const h = makeHarness({ draftStore: fileDraftStore, now: () => new Date() });
    expect(await runVerb("review", ["acme/api#7", "--json"], h.deps)).toBe(0);

    const loaded = fileDraftStore.load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ prId: "PR7", repo: "acme/api", number: 7, headOid: "head7", agent: "claude", draft: DRAFT });

    expect(await runVerb("post", ["acme/api#7", "--event", "comment", "--json"], h.deps)).toBe(0);
    expect(fileDraftStore.load()).toEqual([]);
  });
});

describe("CLI entrypoint", () => {
  const cli = join(process.cwd(), "src/cli/index.ts");

  test("--help lists all new verbs", () => {
    const out = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
    for (const verb of [
      "agents",
      "drafts",
      "review",
      "post",
      "discard",
      "approve",
      "ready",
      "rerequest",
      "merge",
      "snooze",
      "unsnooze",
      "handoff",
      "fix",
      "steward",
    ]) {
      expect(out).toContain(verb);
    }
  });

  test("errors exit 1 with a one-line stderr message", () => {
    try {
      execFileSync(process.execPath, [cli, "post", "acme/api#1", "--event", "bogus", "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect.unreachable("should have failed");
    } catch (err) {
      const e = err as { status: number; stdout: string; stderr: string };
      expect(e.status).toBe(1);
      expect(e.stdout).toBe("");
      const lines = e.stderr.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^gh-prq: Missing or invalid --event/);
    }
  });
});
