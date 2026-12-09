import { displayWidth, relativeTime, stripControlChars, truncate, wrapAnsiLines } from "./format.ts";
import { getGhToken, graphql } from "./github.ts";
import type { ReviewState } from "./types.ts";

export const TIMELINE_QUERY = /* GraphQL */ `
query PRTimeline(
  $owner: String!
  $name: String!
  $number: Int!
  $timelineBefore: String
  $threadsBefore: String
  $withTimeline: Boolean!
  $withThreads: Boolean!
) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(
        last: 100
        before: $timelineBefore
        itemTypes: [PULL_REQUEST_COMMIT, PULL_REQUEST_REVIEW, ISSUE_COMMENT, HEAD_REF_FORCE_PUSHED_EVENT, READY_FOR_REVIEW_EVENT, MERGED_EVENT]
      ) @include(if: $withTimeline) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          __typename
          ... on PullRequestCommit { commit { oid messageHeadline committedDate author { name user { login } } } }
          ... on PullRequestReview { id author { login } state body submittedAt }
          ... on IssueComment { author { __typename login } body createdAt }
          ... on HeadRefForcePushedEvent { actor { login } createdAt beforeCommit { oid } afterCommit { oid } }
          ... on ReadyForReviewEvent { actor { login } createdAt }
          ... on MergedEvent { actor { login } createdAt }
        }
      }
      reviewThreads(last: 100, before: $threadsBefore) @include(if: $withThreads) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 100) {
            nodes { author { login } body createdAt diffHunk pullRequestReview { id state } }
          }
        }
      }
    }
  }
}
`;

interface RawActor {
  login: string;
}

export type RawTimelineNode =
  | {
      __typename: "PullRequestCommit";
      commit: {
        oid: string;
        messageHeadline: string;
        committedDate: string;
        author: { name: string | null; user: RawActor | null } | null;
      };
    }
  | { __typename: "PullRequestReview"; id: string; author: RawActor | null; state: ReviewState; body: string; submittedAt: string | null }
  | { __typename: "IssueComment"; author: (RawActor & { __typename?: string }) | null; body: string; createdAt: string }
  | {
      __typename: "HeadRefForcePushedEvent";
      actor: RawActor | null;
      createdAt: string;
      beforeCommit: { oid: string } | null;
      afterCommit: { oid: string } | null;
    }
  | { __typename: "ReadyForReviewEvent" | "MergedEvent"; actor: RawActor | null; createdAt: string };

export interface RawThreadComment {
  author: RawActor | null;
  body: string;
  createdAt: string;
  diffHunk: string;
  pullRequestReview: { id: string; state?: ReviewState } | null;
}

export interface RawThread {
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  comments: {
    nodes: (RawThreadComment | null)[];
  };
}

interface BackwardConnection<T> {
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
  nodes: (T | null)[];
}

interface RawTimelineResponse {
  repository: {
    pullRequest: {
      timelineItems?: BackwardConnection<RawTimelineNode> | null;
      reviewThreads?: BackwardConnection<RawThread> | null;
    } | null;
  } | null;
}

export interface TimelineComment {
  author: string;
  body: string;
  createdAt: string;
}

export interface TimelineThread {
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  diffHunk: string;
  comments: TimelineComment[];
}

export type TimelineEntry =
  | { kind: "commit"; oid: string; headline: string; author: string; authorIsLogin: boolean; committedAt: string }
  /** Bot comments render as a single line. */
  | { kind: "comment"; comment: TimelineComment; isBot: boolean }
  | { kind: "review"; author: string; state: ReviewState; body: string; submittedAt: string; threads: TimelineThread[] }
  | { kind: "event"; actor: string; text: string; createdAt: string }
  /** Threads whose originating review isn't in the timeline. */
  | { kind: "orphans"; threads: TimelineThread[] }
  | { kind: "truncated"; timeline: boolean; threads: boolean };

const MAX_PAGES = 5;

const login = (actor: RawActor | null) => actor?.login ?? "ghost";

export async function fetchTimeline(repo: string, number: number, signal?: AbortSignal): Promise<TimelineEntry[]> {
  signal?.throwIfAborted();
  const [owner, name] = repo.split("/");
  const token = getGhToken();
  const timelinePages: RawTimelineNode[][] = [];
  const threadPages: RawThread[][] = [];
  let timelineBefore: string | null = null;
  let threadsBefore: string | null = null;
  let withTimeline = true;
  let withThreads = true;

  for (let page = 0; page < MAX_PAGES && (withTimeline || withThreads); page++) {
    const vars: Record<string, unknown> = { owner, name, number, timelineBefore, threadsBefore, withTimeline, withThreads };
    const { data } = await graphql<RawTimelineResponse>(TIMELINE_QUERY, vars, token, signal);
    const pr = data.repository?.pullRequest;
    if (!pr) throw new Error(`Couldn't find ${repo}#${number}`);
    if (pr.timelineItems) {
      timelinePages.push(pr.timelineItems.nodes.filter((n): n is RawTimelineNode => n !== null));
      withTimeline = pr.timelineItems.pageInfo.hasPreviousPage && pr.timelineItems.pageInfo.startCursor !== null;
      timelineBefore = pr.timelineItems.pageInfo.startCursor;
    } else {
      withTimeline = false;
    }
    if (pr.reviewThreads) {
      threadPages.push(pr.reviewThreads.nodes.filter((t): t is RawThread => t !== null));
      withThreads = pr.reviewThreads.pageInfo.hasPreviousPage && pr.reviewThreads.pageInfo.startCursor !== null;
      threadsBefore = pr.reviewThreads.pageInfo.startCursor;
    } else {
      withThreads = false;
    }
  }
  const entries = normalizeTimeline(timelinePages.reverse().flat(), threadPages.reverse().flat());
  if (withTimeline || withThreads) entries.unshift({ kind: "truncated", timeline: withTimeline, threads: withThreads });
  return entries;
}

/** Nests each thread under the review its first comment belongs to, as GitHub's conversation tab does. */
export function normalizeTimeline(nodes: RawTimelineNode[], rawThreads: RawThread[]): TimelineEntry[] {
  const pendingReviews = new Set<string>();
  for (const n of nodes) if (n.__typename === "PullRequestReview" && n.state === "PENDING") pendingReviews.add(n.id);
  const isPending = (review: { id: string; state?: ReviewState } | null) =>
    review?.state === "PENDING" || (review !== null && pendingReviews.has(review.id));

  const threadsByReview = new Map<string | null, TimelineThread[]>();
  for (const t of rawThreads) {
    const nonNull = t.comments.nodes.filter((c): c is RawThreadComment => c !== null);
    const first = nonNull[0];
    if (!first || isPending(first.pullRequestReview)) continue;
    const reviewId = first.pullRequestReview?.id ?? null;
    const thread: TimelineThread = {
      path: t.path,
      line: t.line ?? t.originalLine,
      isResolved: t.isResolved,
      isOutdated: t.isOutdated,
      diffHunk: first.diffHunk,
      comments: nonNull
        .filter((c) => !isPending(c.pullRequestReview))
        .map((c) => ({ author: login(c.author), body: c.body, createdAt: c.createdAt })),
    };
    const list = threadsByReview.get(reviewId) ?? [];
    list.push(thread);
    threadsByReview.set(reviewId, list);
  }

  const entries: TimelineEntry[] = [];
  for (const n of nodes) {
    switch (n.__typename) {
      case "PullRequestCommit": {
        const userLogin = n.commit.author?.user?.login;
        entries.push({
          kind: "commit",
          oid: n.commit.oid,
          headline: n.commit.messageHeadline,
          author: userLogin ?? n.commit.author?.name ?? "unknown",
          authorIsLogin: Boolean(userLogin),
          committedAt: n.commit.committedDate,
        });
        break;
      }
      case "PullRequestReview": {
        if (n.state === "PENDING" || !n.submittedAt) break;
        const threads = threadsByReview.get(n.id) ?? [];
        threadsByReview.delete(n.id);
        // Every reply to a thread creates its own body-less review; the reply already shows inside its thread.
        if (!n.body.trim() && !threads.length && n.state === "COMMENTED") break;
        entries.push({ kind: "review", author: login(n.author), state: n.state, body: n.body, submittedAt: n.submittedAt, threads });
        break;
      }
      case "IssueComment":
        entries.push({
          kind: "comment",
          comment: { author: login(n.author), body: n.body, createdAt: n.createdAt },
          isBot: n.author?.__typename === "Bot" || /\[bot\]$/.test(n.author?.login ?? ""),
        });
        break;
      case "HeadRefForcePushedEvent": {
        const range = n.beforeCommit && n.afterCommit ? ` ${short(n.beforeCommit.oid)} → ${short(n.afterCommit.oid)}` : "";
        entries.push({ kind: "event", actor: login(n.actor), text: `force-pushed${range}`, createdAt: n.createdAt });
        break;
      }
      case "ReadyForReviewEvent":
        entries.push({ kind: "event", actor: login(n.actor), text: "marked this ready for review", createdAt: n.createdAt });
        break;
      case "MergedEvent":
        entries.push({ kind: "event", actor: login(n.actor), text: "merged this", createdAt: n.createdAt });
        break;
    }
  }

  const orphans = [...threadsByReview.values()].flat();
  if (orphans.length) entries.push({ kind: "orphans", threads: orphans });
  return entries;
}

export interface TimelineFormatOptions {
  width: number;
  now: number;
  prAuthor: string;
  lastReviewedCommitOid: string | null;
  showResolved?: boolean;
  /** Named in the header's hidden-threads note. */
  resolvedToggleKey?: string;
}

interface RenderContext extends TimelineFormatOptions {
  commitOids: string[];
}

const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const UNDERLINE = "\x1b[4m";
const BOLD_OFF = "\x1b[22m";
const UNDERLINE_OFF = "\x1b[24m";
const COLOR_OFF = "\x1b[39m";
const RESET = "\x1b[0m";

const MAX_BODY_LINES = 40;
const HUNK_LINES = 4;
const INDENT = "  ";
const GUTTER = `${INDENT}${DIM}│${RESET} `;
const GUTTER_WIDTH = 4;

const short = (oid: string) => oid.slice(0, 7);

const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Relative time, plus the local date and time once it's a day or more old. */
function stamp(iso: string, now: number): string {
  const rel = relativeTime(iso, now);
  const t = Date.parse(iso);
  if (now - t < DAY_MS) return rel;
  const d = new Date(t);
  const year = d.getFullYear() === new Date(now).getFullYear() ? "" : ` ${d.getFullYear()}`;
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${rel} · ${MONTHS[d.getMonth()]} ${d.getDate()}${year} ${time}`;
}

const REVIEW_BULLET: Partial<Record<ReviewState, string>> = { APPROVED: GREEN, CHANGES_REQUESTED: RED };

const REVIEW_VERB: Record<ReviewState, string> = {
  APPROVED: `${GREEN}approved${RESET}`,
  CHANGES_REQUESTED: `${RED}requested changes${RESET}`,
  COMMENTED: "reviewed",
  DISMISSED: `${DIM}reviewed (dismissed)${RESET}`,
  PENDING: "pending",
};

const SGR_RE = /\x1b\[[0-9;]*m/g;
const SGR_RESET_RE = /^\x1b\[0*m$/;

const plainText = (s: string) => s.replace(SGR_RE, "");
const plainWidth = (s: string) => displayWidth(plainText(s));

function trailingSgr(text: string): string {
  let active = "";
  for (const [seq] of text.matchAll(SGR_RE)) active = SGR_RESET_RE.test(seq) ? "" : active + seq;
  return active;
}

const CODE_SPAN = /(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)/g;

function styleInline(line: string, commitOids: string[]): string {
  const spans: string[] = [];
  const stash = (styled: string) => `\x00${spans.push(styled) - 1}\x00`;
  return line
    .replace(CODE_SPAN, (_, _ticks: string, code: string) => stash(`${CYAN}${code}${COLOR_OFF}`))
    .replace(/\b[0-9a-f]{7,40}\b/g, (ref) => (commitOids.some((oid) => oid.startsWith(ref)) ? stash(`${YELLOW}${ref}${COLOR_OFF}`) : ref))
    .replace(/\[([^\]\n]+)\]\((?:[^()\s]|\([^()\s]*\))+\)/g, `${UNDERLINE}$1${UNDERLINE_OFF}`)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, `${BOLD}$1${BOLD_OFF}`)
    .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, `${BOLD}$1${BOLD_OFF}`)
    .replace(/\x00(\d+)\x00/g, (_, idx: string) => spans[Number(idx)] ?? "");
}

/** Matches known HTML tags without eating TypeScript/JSX generics or `<https://…>` autolinks. */
const HTML_TAG =
  /<\/?(?:a|abbr|aside|audio|b|bdi|bdo|big|blockquote|br|caption|center|cite|code|col|colgroup|dd|del|details|dfn|div|dl|dt|em|figcaption|figure|font|footer|h[1-6]|header|hr|i|img|input|ins|kbd|li|mark|nav|ol|p|picture|pre|q|rp|rt|ruby|s|samp|section|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|time|tr|tt|u|ul|var|video|wbr)(?:\s[^>]*)?\/?>/gi;
const INNERMOST_DETAILS =
  /<details[^>]*>(?:\s*<summary[^>]*>((?:(?!<\/?details\b)[\s\S])*?)<\/summary>)?(?:(?!<\/?details\b)[\s\S])*?<\/details>/gi;
const INLINE_CODE_OR_COMMENT = /(`+)(?!`)[^\n]+?(?<!`)\1(?!`)|<!--[\s\S]*?-->/g;
const MAX_DETAILS_DEPTH = 10;

function extractFencedBlocks(text: string, saved: string[]): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fence: { char: string; len: number; lines: string[] } | null = null;

  for (const line of lines) {
    if (!fence) {
      const open = line.match(/^\s*(`{3,}|~{3,})/);
      if (open) {
        fence = { char: open[1]![0]!, len: open[1]!.length, lines: [line] };
        continue;
      }
      out.push(line);
      continue;
    }
    fence.lines.push(line);
    if (new RegExp(`^\\s*${fence.char}{${fence.len},}\\s*$`).test(line)) {
      out.push(`\x00${saved.push(fence.lines.join("\n")) - 1}\x00`);
      fence = null;
    }
  }
  if (fence) out.push(`\x00${saved.push(fence.lines.join("\n")) - 1}\x00`);
  return out.join("\n");
}

function cleanBody(body: string): string {
  // stripControlChars removes \x00, so \x00N\x00 is unambiguous as a temporary code placeholder.
  const saved: string[] = [];
  let text = extractFencedBlocks(stripControlChars(body), saved);
  text = text.replace(INLINE_CODE_OR_COMMENT, (match) => (match.startsWith("<!--") ? "" : `\x00${saved.push(match) - 1}\x00`));
  for (let i = 0; i < MAX_DETAILS_DEPTH; i++) {
    const next = text.replace(INNERMOST_DETAILS, (_, summary?: string) => {
      const label = summary ? summary.replace(HTML_TAG, "").replace(/\s+/g, " ").trim() : "Details";
      return `▸ ${label || "Details"}`;
    });
    if (next === text) break;
    text = next;
  }
  text = text
    .replace(HTML_TAG, "")
    .replace(/\x00(\d+)\x00/g, (_, idx: string) => saved[Number(idx)] ?? "")
    .replace(/\t/g, "    ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

/** Greedy word wrap preserving SGR escapes; words wider than `width` are split. */
export function wordWrap(line: string, width: number): string[] {
  if (plainWidth(line) <= width) return [line];
  const out: string[] = [];
  let current = "";
  for (const word of line.split(/(?<=\s)(?=\S)/)) {
    const bare = word.trimEnd();
    const hasContent = plainText(current).trimEnd().length > 0;
    if (hasContent && plainWidth(current + bare) > width) {
      const sgr = trailingSgr(current);
      out.push(sgr ? `${current.trimEnd()}${RESET}` : current.trimEnd());
      current = sgr;
    } else if (!hasContent && plainWidth(current + bare) > width && (plainWidth(bare) <= width || plainWidth(current) >= width)) {
      current = trailingSgr(current);
    }
    if (plainWidth(current + bare) > width) {
      const sgrAfterBare = trailingSgr(current + bare);
      const pieces = wrapAnsiLines(current + bare, width);
      out.push(...pieces.slice(0, -1));
      const last = pieces.at(-1)!;
      const tail = sgrAfterBare && last.endsWith(RESET) ? last.slice(0, -RESET.length) : last;
      current = tail + word.slice(bare.length);
      continue;
    }
    current += word;
  }
  if (plainText(current).trimEnd().length > 0) {
    const sgr = trailingSgr(current);
    out.push(sgr ? `${current.trimEnd()}${RESET}` : current.trimEnd());
  } else if (!out.length) {
    out.push("");
  }
  return out;
}

const LIST_ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(?:\[([ xX])\]\s+)?/;
const HEADING = /^\s{0,3}#{1,6}\s+/;
const QUOTE = /^\s*>\s?/;

/** Wraps `text` so continuation lines align under the text after `marker`. */
function hang(marker: string, text: string, inner: number, style = ""): string[] {
  const markerWidth = plainWidth(marker);
  const pad = " ".repeat(markerWidth);
  return wordWrap(text, Math.max(10, inner - markerWidth)).map((piece, i) => `${i === 0 ? marker : pad}${style}${piece}${style && RESET}`);
}

function markdownLine(line: string, inner: number, commitOids: string[]): string[] {
  const quote = line.match(QUOTE);
  if (quote) return hang(`${DIM}${quote[0]}${RESET}`, line.slice(quote[0].length), inner, DIM);
  if (HEADING.test(line)) {
    const text = styleInline(line.replace(HEADING, ""), commitOids);
    return wordWrap(`${BOLD}${text}${RESET}`, inner);
  }
  const item = line.match(LIST_ITEM);
  if (!item) return wordWrap(styleInline(line, commitOids), inner);
  const [, indent = "", bullet = "", check] = item;
  const symbol = check === undefined ? (/\d/.test(bullet) ? bullet : "•") : check === " " ? `${DIM}○${RESET}` : `${GREEN}✓${RESET}`;
  return hang(`${indent}${symbol} `, styleInline(line.slice(item[0].length), commitOids), inner);
}

function bodyLines(body: string, prefix: string, prefixWidth: number, ctx: RenderContext): string[] {
  const clean = cleanBody(body);
  if (!clean) return [];
  const inner = Math.max(10, ctx.width - prefixWidth);
  const lines = clean.split("\n");
  const shown = lines.slice(0, MAX_BODY_LINES);
  let fence: { char: string; len: number } | null = null;
  const out = shown.flatMap((line) => {
    const open = !fence ? line.match(/^\s*(`{3,}|~{3,})/) : null;
    const close = fence ? new RegExp(`^\\s*${fence.char}{${fence.len},}\\s*$`).test(line) : false;
    const isFence = Boolean(open || close);
    if (open) fence = { char: open[1]![0]!, len: open[1]!.length };
    else if (close) fence = null;
    if (isFence || fence !== null) return wordWrap(line, inner).map((piece) => `${DIM}${piece}${RESET}`);
    return markdownLine(line, inner, ctx.commitOids);
  });
  if (lines.length > shown.length) out.push(`${DIM}… ${lines.length - shown.length} more lines${RESET}`);
  return out.map((line) => `${prefix}${line}`.trimEnd());
}

function firstBodyLine(body: string): string {
  return cleanBody(body).split("\n", 1)[0] ?? "";
}

function formatThread(thread: TimelineThread, opts: RenderContext): string[] {
  const loc = `${CYAN}${stripControlChars(thread.path)}${thread.line != null ? `:${thread.line}` : ""}${RESET}`;
  const tags = [thread.isOutdated && `${YELLOW}outdated${RESET}`, thread.isResolved && `${DIM}resolved${RESET}`].filter(Boolean);
  const header = `${INDENT}${DIM}┌${RESET} ${loc}${tags.length ? `  ${tags.join(" ")}` : ""}`;
  const inner = Math.max(10, opts.width - GUTTER_WIDTH);

  const out = [header];
  const rawHunk = stripControlChars(thread.diffHunk);
  if (rawHunk) {
    const hunk = rawHunk.split("\n").filter((l) => !l.startsWith("@@"));
    for (const raw of hunk.slice(-HUNK_LINES)) {
      const line = truncate(raw.replace(/\t/g, "  "), inner);
      const color = raw.startsWith("+") ? GREEN : raw.startsWith("-") ? RED : DIM;
      out.push(`${GUTTER}${color}${line}${RESET}`);
    }
  }

  thread.comments.forEach((c, i) => {
    const authorTag = c.author === opts.prAuthor ? ` ${DIM}(author)${RESET}` : "";
    const arrow = i === 0 ? "" : `${DIM}↳${RESET} `;
    if (out.length > 1) out.push(GUTTER.trimEnd());
    out.push(`${GUTTER}${arrow}${BOLD}@${c.author}${RESET}${authorTag} ${DIM}· ${stamp(c.createdAt, opts.now)}${RESET}`);
    out.push(...bodyLines(c.body, `${GUTTER}  `, GUTTER_WIDTH + 2, opts));
  });
  out.push(`${INDENT}${DIM}└${RESET}`);
  return out;
}

function header(author: string, verb: string, at: string, opts: RenderContext, bulletColor = ""): string {
  const authorTag = author === opts.prAuthor ? ` ${DIM}(author)${RESET}` : "";
  return `${BOLD}${bulletColor}●${COLOR_OFF} @${author}${RESET}${authorTag} ${verb} ${DIM}· ${stamp(at, opts.now)}${RESET}`;
}

type CommitEntry = Extract<TimelineEntry, { kind: "commit" }>;

const oneLine = (s: string) => stripControlChars(s).replace(/\s+/g, " ").trim();

const commitAuthor = (c: CommitEntry) => {
  const label = oneLine(c.author) || "unknown";
  return c.authorIsLogin ? `@${label}` : label;
};

/** Consecutive commits by one author share a header, as on GitHub. */
function formatCommits(commits: CommitEntry[], newCommits: Set<string>, opts: RenderContext): string[] {
  const oid = (c: CommitEntry) => `${newCommits.has(c.oid) ? YELLOW : DIM}${short(c.oid)}${RESET}`;
  const last = commits.at(-1)!;
  if (commits.length === 1) {
    const suffix = ` · ${commitAuthor(last)} · ${stamp(last.committedAt, opts.now)}`;
    const headline = truncate(oneLine(last.headline), Math.max(10, opts.width - 12 - displayWidth(suffix)));
    return [`${DIM}─o─${RESET} ${oid(last)} ${headline}${DIM}${suffix}${RESET}`];
  }
  const newTag = commits.some((c) => newCommits.has(c.oid)) ? ` ${YELLOW}new${RESET}` : "";
  return [
    `${DIM}─o─ ${commitAuthor(last)} pushed ${commits.length} commits · ${stamp(last.committedAt, opts.now)}${RESET}${newTag}`,
    ...commits.toReversed().map((c) => `    ${oid(c)} ${truncate(oneLine(c.headline), Math.max(10, opts.width - 12))}`),
  ];
}

/** Renders the conversation newest first as pre-wrapped ANSI lines so the thread gutters survive wrapping. */
export function formatTimeline(entries: TimelineEntry[], formatOpts: TimelineFormatOptions): string {
  const commitOids = entries.flatMap((e) => (e.kind === "commit" ? [e.oid] : []));
  const opts: RenderContext = { ...formatOpts, commitOids };
  const reviewedIdx = opts.lastReviewedCommitOid ? commitOids.indexOf(opts.lastReviewedCommitOid) : -1;
  const newCommits = new Set(reviewedIdx >= 0 ? commitOids.slice(reviewedIdx + 1) : []);

  const blocks: { compact: boolean; lines: string[] }[] = [];
  /** Older than anything in `blocks`, so they stay at the bottom once `blocks` is reversed. */
  const tail: { compact: boolean; lines: string[] }[] = [];
  let hiddenResolved = 0;
  const visibleThreads = (threads: TimelineThread[]) => {
    if (opts.showResolved) return threads;
    const open = threads.filter((t) => !t.isResolved);
    hiddenResolved += threads.length - open.length;
    return open;
  };
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    switch (e.kind) {
      case "commit": {
        const group = [e];
        for (let next = entries[i + 1]; next?.kind === "commit" && next.author === e.author; next = entries[++i + 1]) {
          group.push(next);
        }
        blocks.push({ compact: true, lines: formatCommits(group, newCommits, opts) });
        break;
      }
      case "truncated":
        tail.push({
          compact: false,
          lines: [`${DIM}… older conversation truncated — open on GitHub for full history${RESET}`],
        });
        break;
      case "event":
        blocks.push({
          compact: true,
          lines: [`${DIM}─o─ @${e.actor} ${stripControlChars(e.text)} · ${stamp(e.createdAt, opts.now)}${RESET}`],
        });
        break;
      case "comment": {
        const head = header(e.comment.author, "commented", e.comment.createdAt, opts);
        const body = e.isBot
          ? [`${INDENT}${DIM}${truncate(firstBodyLine(e.comment.body), Math.max(10, opts.width - INDENT.length))}${RESET}`]
          : bodyLines(e.comment.body, INDENT, INDENT.length, opts);
        blocks.push({ compact: false, lines: [head, ...body] });
        break;
      }
      case "review": {
        const threads = visibleThreads(e.threads);
        // A bare "commented" review whose threads are all hidden has nothing left to show.
        if (e.state === "COMMENTED" && !threads.length && !cleanBody(e.body).trim()) break;
        blocks.push({
          compact: false,
          lines: [
            header(e.author, REVIEW_VERB[e.state], e.submittedAt, opts, REVIEW_BULLET[e.state]),
            ...bodyLines(e.body, INDENT, INDENT.length, opts),
            ...threads.flatMap((t) => formatThread(t, opts)),
          ],
        });
        break;
      }
      case "orphans": {
        const threads = visibleThreads(e.threads);
        if (!threads.length) break;
        tail.unshift({
          compact: false,
          lines: [`${BOLD}● Other review threads${RESET}`, ...threads.flatMap((t) => formatThread(t, opts))],
        });
        break;
      }
    }
  }

  blocks.reverse().push(...tail);
  const key = opts.resolvedToggleKey;
  const resolvedNote = hiddenResolved
    ? ` · ${hiddenResolved} resolved thread${hiddenResolved === 1 ? "" : "s"} hidden${key ? ` (${key} to show)` : ""}`
    : opts.showResolved && key && entries.some((e) => (e.kind === "review" || e.kind === "orphans") && e.threads.some((t) => t.isResolved))
      ? ` · ${key} to hide resolved`
      : "";
  const out = [`${BOLD}CONVERSATION${RESET} ${DIM}· newest first${resolvedNote}${RESET}`, ""];
  if (!blocks.length) out.push(`${DIM}${hiddenResolved ? "All threads resolved." : "No conversation yet."}${RESET}`);
  blocks.forEach((b, i) => {
    const prev = blocks[i - 1];
    if (prev && !(prev.compact && b.compact)) out.push("");
    out.push(...b.lines);
  });
  return `${out.join("\n")}\n`;
}
