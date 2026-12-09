import { spawn, spawnSync } from "node:child_process";
import { firstErrorLine, run } from "../core/exec.ts";
import { stripControlChars } from "../core/format.ts";
import { remoteForRepo } from "../core/git.ts";
import { type MergeMethod, markReady, mergePR, rerequestReviews } from "../core/prActions.ts";
import type { Agent } from "../core/review/agents.ts";
import type { Feedback } from "../core/review/feedback.ts";
import { approvePR } from "../core/review/post.ts";
import type { ReviewDraft } from "../core/review/schema.ts";
import { fetchTimeline, formatTimeline } from "../core/timeline.ts";
import type { ClassifiedPR } from "../core/types.ts";

export interface LoadDetailsOptions {
  width?: number;
  signal?: AbortSignal;
}

export type RenderDetails = (opts: { showResolved: boolean; width: number }) => string;

export const RESOLVED_TOGGLE_KEY = "r";

export interface Actions {
  /** Each returns a footer status message. */
  open(pr: ClassifiedPR): string;
  /** Opens the PR's Files tab, where a pending review is submitted. */
  openFiles(pr: ClassifiedPR): void;
  copy(pr: ClassifiedPR): string;
  approve(pr: ClassifiedPR): Promise<string>;
  merge(pr: ClassifiedPR, method: MergeMethod): Promise<string>;
  markReady(pr: ClassifiedPR): Promise<string>;
  rerequestReviews(pr: ClassifiedPR): Promise<string>;
  /** Loads `gh pr view` and the threaded conversation timeline for the in-TUI reader. */
  loadDetails(pr: ClassifiedPR, opts?: LoadDetailsOptions): Promise<RenderDetails>;
  /** `null` means the PR can be checked out from the current directory. */
  checkoutBlocker(pr: ClassifiedPR): string | null;
  /** Comments posted since the PR's head commit, for `f`. */
  loadFeedback(pr: ClassifiedPR, viewer: string, signal?: AbortSignal): Promise<Feedback>;
  bell(): void;
}

const RULE = "─".repeat(40);

export interface DraftReview {
  draft: ReviewDraft;
  agent: Agent;
}

export function formatDraft({ draft, agent }: DraftReview): string {
  const lines = [
    `\x1b[1;35m${agent.label.toUpperCase()} DRAFT\x1b[0m  \x1b[2mSuggests: ${draft.suggestedVerdict.replace("_", " ")}\x1b[0m`,
    "",
    stripControlChars(draft.summary).trim(),
    "",
  ];
  if (draft.threadFollowUps.length) {
    lines.push("\x1b[1mYour open threads:\x1b[0m");
    for (const f of draft.threadFollowUps) {
      const color = f.status === "addressed" ? "32" : f.status === "partial" ? "33" : "31";
      lines.push(`  \x1b[${color}m[${f.status.replace("_", " ")}]\x1b[0m ${stripControlChars(f.path)}: ${stripControlChars(f.note)}`);
    }
    lines.push("");
  }
  for (const c of draft.comments) {
    lines.push(`\x1b[2m${RULE}\x1b[0m`, `\x1b[36m${stripControlChars(c.path)}:${c.line}\x1b[0m`, "", stripControlChars(c.body).trim(), "");
  }
  return lines.join("\n");
}

const ref = (pr: ClassifiedPR) => `${pr.repo}#${pr.number}`;

const CLIPBOARD_COMMANDS: [string, string[]][] =
  process.platform === "darwin"
    ? [["pbcopy", []]]
    : [
        ["wl-copy", []],
        ["xclip", ["-selection", "clipboard"]],
        ["xsel", ["--clipboard", "--input"]],
      ];

async function ghText(args: string[], { width, signal }: LoadDetailsOptions = {}) {
  try {
    const res = await run("gh", args, {
      signal,
      // A numeric GH_FORCE_TTY keeps gh's colors and markdown rendering at this width while piped.
      env: { ...process.env, GH_FORCE_TTY: String(width || process.stdout.columns || 100), GH_PAGER: "cat" },
    });
    if (res.code !== 0) return { ok: false, text: firstErrorLine(res) };
    return { ok: true, text: res.stdout };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, text: (err as Error).message };
  }
}

function spawnDetached(cmd: string, args: string[]) {
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

/** `loadFeedback` needs the config's bot filters, so `runTui` supplies it. */
export const defaultActions: Omit<Actions, "loadFeedback"> = {
  open(pr) {
    spawnDetached("gh", ["pr", "view", pr.url, "--web"]);
    return `Opened ${ref(pr)}`;
  },

  openFiles(pr) {
    spawnDetached(process.platform === "darwin" ? "open" : "xdg-open", [`${pr.url}/files`]);
  },

  copy(pr) {
    for (const [cmd, args] of CLIPBOARD_COMMANDS) {
      const res = spawnSync(cmd, args, { input: pr.url, stdio: ["pipe", "ignore", "ignore"] });
      if (!res.error && res.status === 0) return `Copied ${pr.url}`;
    }
    // OSC 52 lets the terminal (including over SSH/tmux) set the clipboard when no clipboard binary exists.
    process.stdout.write(`\x1b]52;c;${Buffer.from(pr.url).toString("base64")}\x07`);
    return `Copied ${pr.url} (via terminal)`;
  },

  approve: (pr) => approvePR(pr),
  merge: (pr, method) => mergePR(pr, method),
  markReady: (pr) => markReady(pr),
  rerequestReviews: (pr) => rerequestReviews(pr),

  async loadDetails(pr, opts) {
    const signal = opts?.signal;
    const [view, timeline] = await Promise.all([
      ghText(["pr", "view", pr.url], opts),
      fetchTimeline(pr.repo, pr.number, signal).then(
        (entries) => ({ ok: true as const, entries }),
        (err: Error) => {
          if (signal?.aborted) throw err;
          return { ok: false as const, error: err.message };
        },
      ),
    ]);
    if (!view.ok) throw new Error(view.text);
    const head = view.text.trimEnd();
    const fallbackWidth = opts?.width || process.stdout.columns || 100;
    const now = Date.now();
    return ({ showResolved, width }) => {
      const conversation = timeline.ok
        ? formatTimeline(timeline.entries, {
            width: width || fallbackWidth,
            now,
            prAuthor: pr.author,
            lastReviewedCommitOid: pr.lastReviewedCommitOid,
            showResolved,
            resolvedToggleKey: RESOLVED_TOGGLE_KEY,
          })
        : `\x1b[31mCouldn't load conversation: ${timeline.error}\x1b[0m\n`;
      return `${head}\n\n${conversation}`;
    };
  },

  checkoutBlocker(pr) {
    if (remoteForRepo(pr.repo)) return null;
    return `cd into ${pr.repo} to check out #${pr.number}`;
  },

  bell() {
    process.stdout.write("\x07");
  },
};

/** Runs after Ink unmounts so `gh` owns the terminal (it may prompt about local changes). */
export function runCheckout(pr: ClassifiedPR): number {
  const res = spawnSync("gh", ["pr", "checkout", String(pr.number)], { stdio: "inherit" });
  return res.status ?? 1;
}
