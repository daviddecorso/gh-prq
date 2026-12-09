import { describe, expect, test, vi } from "vitest";
import { stripControlChars } from "../src/core/format.ts";
import { graphql } from "../src/core/github.ts";
import { fetchTimeline, formatTimeline, normalizeTimeline, type RawThread, type RawTimelineNode, wordWrap } from "../src/core/timeline.ts";
import { NOW } from "./fixtures.ts";

vi.mock("../src/core/github.ts", () => ({
  getGhToken: vi.fn(() => "tok"),
  graphql: vi.fn(),
}));

const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();

const commit = (oid: string, hoursAgo: number): RawTimelineNode => ({
  __typename: "PullRequestCommit",
  commit: { oid, messageHeadline: `commit ${oid}`, committedDate: at(hoursAgo), author: { name: "Alice", user: { login: "alice" } } },
});

const review = (
  id: string,
  author: string,
  state: "COMMENTED" | "APPROVED" | "PENDING",
  body: string,
  hoursAgo: number,
): RawTimelineNode => ({
  __typename: "PullRequestReview",
  id,
  author: { login: author },
  state,
  body,
  submittedAt: state === "PENDING" ? null : at(hoursAgo),
});

const thread = (reviewIds: string[], overrides: Partial<RawThread> = {}): RawThread => ({
  isResolved: false,
  isOutdated: false,
  path: "src/a.ts",
  line: 3,
  originalLine: 3,
  comments: {
    nodes: reviewIds.map((id, i) => ({
      author: { login: i === 0 ? "bob" : "alice" },
      body: i === 0 ? "Why `any` here?" : "Fixed in abc1234.",
      createdAt: at(50 - i * 10),
      diffHunk: "@@ -1,3 +1,3 @@\n const a = 1;\n-let b: number;\n+let b: any;",
      pullRequestReview: { id },
    })),
  },
  ...overrides,
});

const OPTS = { width: 80, now: NOW, prAuthor: "alice", lastReviewedCommitOid: null };
const plain = (s: string) => stripControlChars(s);

describe("normalizeTimeline", () => {
  test("nests threads under their originating review and drops reply-only reviews", () => {
    const entries = normalizeTimeline(
      [
        commit("c1", 60),
        review("R1", "bob", "COMMENTED", "A few things.", 50),
        commit("c2", 45),
        review("R2", "alice", "COMMENTED", "", 40),
      ],
      [thread(["R1", "R2"])],
    );
    expect(entries.map((e) => e.kind)).toEqual(["commit", "review", "commit"]);
    const r = entries[1]!;
    expect(r.kind === "review" && r.threads[0]!.comments.map((c) => c.author)).toEqual(["bob", "alice"]);
  });

  test("drops pending reviews and their threads, keeps orphan threads at the end", () => {
    const entries = normalizeTimeline([review("P", "me", "PENDING", "", 0)], [thread(["P"]), thread(["GONE"])]);
    expect(entries.map((e) => e.kind)).toEqual(["orphans"]);
  });

  test("keeps a bodyless approval", () => {
    const entries = normalizeTimeline([review("R1", "bob", "APPROVED", "", 1)], []);
    expect(entries.map((e) => e.kind)).toEqual(["review"]);
  });

  test("drops pending replies inside submitted threads, pending threads by state, and null comment nodes", () => {
    const t = thread(["R1", "P_REPLY"]);
    t.comments.nodes[1]!.pullRequestReview = { id: "P_REPLY", state: "PENDING" };
    t.comments.nodes.push(null);

    const orphanPending = thread(["P_OFFPAGE"]);
    orphanPending.comments.nodes[0]!.pullRequestReview = { id: "P_OFFPAGE", state: "PENDING" };

    const entries = normalizeTimeline([review("R1", "bob", "COMMENTED", "", 50)], [t, orphanPending]);
    expect(entries).toHaveLength(1);
    const r = entries[0]!;
    expect(r.kind === "review" && r.threads).toHaveLength(1);
    expect(r.kind === "review" && r.threads[0]!.comments.map((c) => c.author)).toEqual(["bob"]);
  });
});

describe("formatTimeline", () => {
  test("shows replies with author tags and timestamps inside the thread gutter", () => {
    const entries = normalizeTimeline([review("R1", "bob", "COMMENTED", "A few things.", 50)], [thread(["R1", "R2"])]);
    const out = plain(formatTimeline(entries, OPTS));
    expect(out).toContain("● @bob reviewed · 2d");
    expect(out).toContain("┌ src/a.ts:3");
    expect(out).toContain("│ +let b: any;");
    expect(out).toContain("│ @bob · 2d");
    expect(out).toContain("│ ↳ @alice (author) · 40h");
    expect(out).toContain("│   Fixed in abc1234.");
  });

  test("hides resolved threads unless showResolved is set", () => {
    const entries = normalizeTimeline(
      [review("R1", "bob", "COMMENTED", "", 50), review("R3", "bob", "APPROVED", "", 4)],
      [thread(["R1", "R2"], { isResolved: true })],
    );
    const hidden = plain(formatTimeline(entries, { ...OPTS, resolvedToggleKey: "r" }));
    expect(hidden).toContain("1 resolved thread hidden (r to show)");
    expect(hidden).not.toContain("Why");
    expect(hidden).not.toContain("@bob commented");
    expect(hidden).toContain("@bob approved");

    const shown = plain(formatTimeline(entries, { ...OPTS, showResolved: true, resolvedToggleKey: "r" }));
    expect(shown).toContain("r to hide resolved");
    expect(shown).toContain("resolved");
    expect(shown).toContain("Fixed in");

    const onlyResolved = normalizeTimeline([review("R1", "bob", "COMMENTED", "", 50)], [thread(["R1"], { isResolved: true })]);
    expect(plain(formatTimeline(onlyResolved, { ...OPTS, resolvedToggleKey: "r" }))).toContain("All threads resolved.");
  });

  test("highlights commits after the last reviewed one", () => {
    const entries = normalizeTimeline([commit("aaaaaaa1", 60), commit("bbbbbbb2", 50)], []);
    const out = formatTimeline(entries, { ...OPTS, lastReviewedCommitOid: "aaaaaaa1" });
    expect(out).toContain("\x1b[2maaaaaaa\x1b[0m");
    expect(out).toContain("\x1b[33mbbbbbbb\x1b[0m");
  });

  test("keeps the thread gutter on wrapped lines", () => {
    const long = { ...thread(["R1"]) };
    long.comments.nodes[0]!.body = "word ".repeat(40);
    const entries = normalizeTimeline([review("R1", "bob", "COMMENTED", "", 50)], [long]);
    const lines = plain(formatTimeline(entries, { ...OPTS, width: 40 })).split("\n");
    const bodyLines = lines.filter((l) => l.includes("word"));
    expect(bodyLines.length).toBeGreaterThan(3);
    for (const l of bodyLines) {
      expect(l.startsWith("  │   ")).toBe(true);
      expect(l.length).toBeLessThanOrEqual(40);
      expect(l.trimEnd().endsWith("word")).toBe(true);
    }
  });

  test("collapses bot comments to one line and <details> blocks to their summary", () => {
    const entries = normalizeTimeline(
      [
        {
          __typename: "IssueComment",
          author: { __typename: "Bot", login: "linear" },
          body: "<p>Linked</p>\nmore\nlines",
          createdAt: at(5),
        },
        {
          __typename: "IssueComment",
          author: { __typename: "User", login: "bob" },
          body: "<details><summary>Logs</summary>\nlong log\n</details>\nSee <https://x.dev>",
          createdAt: at(4),
        },
      ],
      [],
    );
    const out = plain(formatTimeline(entries, OPTS));
    expect(out).toContain("● @linear commented · 5h\n  Linked\n");
    expect(out).not.toContain("more");
    expect(out).toContain("  ▸ Logs\n  See <https://x.dev>");
    expect(out).not.toContain("long log");
  });

  test("preserves generics and HTML inside code blocks/inline code while collapsing nested details", () => {
    const entries = normalizeTimeline(
      [
        {
          __typename: "IssueComment",
          author: { __typename: "User", login: "bob" },
          body: [
            "Return Promise<string> or `Array<T>` and `<div>keep</div>`.",
            "```tsx",
            "<Button onClick={fn}>Save</Button>",
            "<details><summary>Literal</summary>kept</details>",
            "```",
            "<details><summary>\n  <b>Outer</b>\n</summary>",
            "<details><summary>Inner</summary>hidden</details>",
            "```ts",
            "const hidden = 1;",
            "```",
            "</details>",
          ].join("\n"),
          createdAt: at(2),
        },
      ],
      [],
    );
    const out = plain(formatTimeline(entries, OPTS));
    expect(out).toContain("Return Promise<string> or Array<T> and <div>keep</div>.");
    expect(out).toContain("<Button onClick={fn}>Save</Button>");
    expect(out).toContain("<details><summary>Literal</summary>kept</details>");
    expect(out).toContain("▸ Outer");
    expect(out).not.toContain("hidden");
  });

  test("wraps inline code cleanly without stray backticks and leaves unmatched backticks literal", () => {
    const entries = normalizeTimeline(
      [
        {
          __typename: "IssueComment",
          author: { __typename: "User", login: "bob" },
          body: "Unmatched ` tick\nLong `123456789012` span\nMulti `alpha beta gamma` span",
          createdAt: at(1),
        },
      ],
      [],
    );
    const raw = formatTimeline(entries, { ...OPTS, width: 13 });
    const text = plain(raw);
    expect(text).toContain("Unmatched `");
    expect(raw).not.toContain("\x1b[36m tick");
    expect(text).not.toContain("``");
    expect(raw).toContain("\x1b[36m12345678901\x1b[0m");
    expect(raw).toContain("\x1b[36m2\x1b[39m");
    expect(raw).toContain("Multi \x1b[36malpha\x1b[0m");
    expect(raw).toContain("\x1b[36mbeta gamma\x1b[39m");
  });

  test("sanitizes git author names without adding @ and skips blank gutter for empty diffHunk", () => {
    const gitCommit: RawTimelineNode = {
      __typename: "PullRequestCommit",
      commit: {
        oid: "12345678",
        messageHeadline: "fix thing",
        committedDate: at(3),
        author: { name: "Jane\x1b[31m\nDoe", user: null },
      },
    };
    const fileThread = thread(["R1"], { line: null, originalLine: null });
    fileThread.comments.nodes[0]!.diffHunk = "";

    const entries = normalizeTimeline([gitCommit, review("R1", "bob", "COMMENTED", "", 2)], [fileThread]);
    const raw = formatTimeline(entries, OPTS);
    const out = plain(raw);
    expect(raw).not.toContain("Jane\x1b[31m");
    expect(out).toContain("· Jane Doe · 3h");
    expect(out).not.toContain("@Jane");
    expect(out).toContain("┌ src/a.ts\n  │ @bob · 2d");
  });

  test("renders truncation notice when timeline is truncated", () => {
    const out = plain(formatTimeline([{ kind: "truncated", timeline: true, threads: false }], OPTS));
    expect(out).toContain("older conversation truncated");
  });
});

describe("legibility", () => {
  const comment = (body: string, hoursAgo = 1): RawTimelineNode => ({
    __typename: "IssueComment",
    author: { __typename: "User", login: "bob" },
    body,
    createdAt: at(hoursAgo),
  });

  test("adds the date to timestamps a day or more old", () => {
    const out = plain(formatTimeline(normalizeTimeline([comment("old", 50), comment("new", 5)], []), OPTS));
    expect(out).toMatch(/@bob commented · 2d · \w{3} \d+( \d{4})? \d\d:\d\d\n/);
    expect(out).toContain("@bob commented · 5h\n");
  });

  test("separates thread comments with a blank gutter line", () => {
    const entries = normalizeTimeline([review("R1", "bob", "COMMENTED", "", 50)], [thread(["R1", "R2"])]);
    const out = plain(formatTimeline(entries, OPTS));
    expect(out).toContain("  │   Why any here?\n  │\n  │ ↳ @alice");
    expect(out).toContain("+let b: any;\n  │\n  │ @bob");
  });

  test("drops @@ headers from the hunk window", () => {
    const t = thread(["R1"]);
    t.comments.nodes[0]!.diffHunk = "@@ -0,0 +1,2 @@\n+a\n+b";
    const out = plain(formatTimeline(normalizeTimeline([review("R1", "bob", "COMMENTED", "", 50)], [t]), OPTS));
    expect(out).not.toContain("@@");
    expect(out).toContain("│ +a\n  │ +b");
  });

  test("renders lists with hanging indents, task checkboxes and light markdown", () => {
    const body = `## Notes\n- [x] ${"done ".repeat(12)}\n- [ ] todo\n* **bold** and [link](https://x.dev) and \`**raw**\``;
    const lines = plain(formatTimeline(normalizeTimeline([comment(body)], []), { ...OPTS, width: 40 })).split("\n");
    expect(lines).toContain("  Notes");
    const done = lines.findIndex((l) => l.startsWith("  ✓ done"));
    expect(done).toBeGreaterThan(-1);
    expect(lines[done + 1]).toMatch(/^ {4}done/);
    expect(lines).toContain("  ○ todo");
    expect(lines.join("\n")).toContain("• bold and link and **raw**");
  });

  test("highlights references to PR commits without resetting surrounding bold or underline", () => {
    const raw = formatTimeline(
      normalizeTimeline(
        [commit("abc1234ff", 3), comment("Fixed in **abc1234 and `code` rest**, [see `x`](https://x.dev), not def5678.")],
        [],
      ),
      OPTS,
    );
    expect(raw).toContain("\x1b[1m\x1b[33mabc1234\x1b[39m and \x1b[36mcode\x1b[39m rest\x1b[22m");
    expect(raw).toContain("\x1b[4msee \x1b[36mx\x1b[39m\x1b[24m");
    expect(raw).not.toContain("\x1b[33mdef5678");
  });

  test("groups consecutive commits by the same author", () => {
    const entries = normalizeTimeline([commit("aaaaaaa1", 60), commit("bbbbbbb2", 50), comment("hi")], []);
    const out = plain(formatTimeline(entries, OPTS));
    expect(out).toMatch(/─o─ @alice pushed 2 commits · 2d · .+\n {4}bbbbbbb commit bbbbbbb2\n {4}aaaaaaa commit aaaaaaa1\n/);
  });

  test("lists newest first with orphans and the truncation notice at the bottom", () => {
    const entries = [
      { kind: "truncated", timeline: true, threads: false } as const,
      ...normalizeTimeline([comment("older body", 50), comment("newer body", 5)], [thread(["R9"])]),
    ];
    const out = plain(formatTimeline(entries, OPTS));
    const order = ["newer body", "older body", "Other review threads", "older conversation truncated"].map((s) => out.indexOf(s));
    expect(order.every((i) => i > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("wordWrap", () => {
  test("breaks at spaces and splits words wider than the line", () => {
    expect(wordWrap("aa bb cc", 5)).toEqual(["aa bb", "cc"]);
    expect(wordWrap("abcdefgh ij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });

  test("does not insert a blank line before an indented long word", () => {
    expect(wordWrap("    https://example.com/very/long/path", 20)).toEqual(["    https://example.", "com/very/long/path"]);
    expect(wordWrap("    1234567890", 12)).toEqual(["1234567890"]);
  });
});

describe("fetchTimeline", () => {
  const mockGraphql = vi.mocked(graphql);

  test("paginates backwards in chronological order and flags truncation past MAX_PAGES", async () => {
    mockGraphql.mockReset();
    let call = 0;
    mockGraphql.mockImplementation(async () => {
      call++;
      return {
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                pageInfo: { hasPreviousPage: true, startCursor: `c${call}` },
                nodes: [commit(`000000${6 - call}`, call)],
              },
              reviewThreads: {
                pageInfo: { hasPreviousPage: false, startCursor: null },
                nodes: [],
              },
            },
          },
        },
        warnings: [],
      };
    });

    const entries = await fetchTimeline("acme/web", 1);
    expect(mockGraphql).toHaveBeenCalledTimes(5);
    expect(entries[0]).toEqual({ kind: "truncated", timeline: true, threads: false });
    const oids = entries.flatMap((e) => (e.kind === "commit" ? [e.oid] : []));
    expect(oids).toEqual(["0000001", "0000002", "0000003", "0000004", "0000005"]);
  });

  test("stops paging when a connection is omitted on partial errors", async () => {
    mockGraphql.mockReset();
    mockGraphql.mockResolvedValue({
      data: { repository: { pullRequest: { timelineItems: null, reviewThreads: null } } },
      warnings: [],
    });

    const entries = await fetchTimeline("acme/web", 1);
    expect(mockGraphql).toHaveBeenCalledTimes(1);
    expect(entries).toEqual([]);
  });

  test("rejects immediately when signal is already aborted", async () => {
    mockGraphql.mockReset();
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await expect(fetchTimeline("acme/web", 1, ac.signal)).rejects.toThrow("cancelled");
    expect(mockGraphql).not.toHaveBeenCalled();
  });
});
