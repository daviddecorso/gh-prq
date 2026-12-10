#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadConfig } from "../core/config.ts";
import { resolveCurrentRepo } from "../core/github.ts";
import { loadQueue } from "../core/queue.ts";
import { fileSnoozeStore } from "../core/snooze.ts";
import { ACTIONABLE_BUCKETS } from "../core/types.ts";
import { filterItems } from "./filter.ts";
import { renderJson } from "./json.ts";
import { renderPlain } from "./plain.ts";
import { runVerb, VERBS, type VerbName } from "./verbs.ts";

const HELP = `gh prq — turn-based pull request queue

Usage: gh prq [flags]
       gh prq <verb> [args]

Queue flags:
  --plain            Grouped table on stdout (default when not a TTY)
  --json             ClassifiedPR[] as JSON
  --envelope         With --json, wrap the items as { viewer, fetchedAt, staleReason, warnings, items }
  --count            Print how many PRs need you (for status bars; respects the other filters)
  --repo <o/r|.>     Scope to one repo ("." = current git repo)
  --org <org>        Scope to an organization
  --exclude <glob>   Hide repos matching a name or glob, repeatable ("legacy-*", "acme/*")
  --reviews          Only reviewer buckets
  --hide-comment-only  Skip PRs you only commented on (never reviewed or requested)
  --mine             Only your own PRs (add --all for your drafts)
  --all              Include PRs you've approved, drafts and snoozed PRs
  --refresh          Bypass the local cache
  -h, --help         Show this help

Verbs (<pr> is owner/repo#n or a PR URL):
  agents [--json]                                  List installed agents and review config
  drafts [--json]                                  List saved review drafts
  review <pr> [--json] [--agent <id>] [--replace]  Run a headless review and save the draft
  post <pr> --event <e> [--json]                   Post saved draft (pending|comment|approve|request_changes)
  discard <pr>                                     Remove the saved draft
  approve <pr> [--json]                            Approve a PR at its last-seen head
  ready <pr> [--json]                              Mark a draft PR ready for review
  rerequest <pr> [--json]                          Re-request past reviewers
  merge <pr> --method <m> [--json]                 Merge a PR (squash|merge|rebase)
  snooze <pr>                                      Snooze a PR until it changes
  unsnooze <pr>                                    Unsnooze a PR
  handoff <pr> [--agent <id>]                      Run an interactive agent review
  fix <pr> [--agent <id>]                          Check out and address review feedback interactively
  steward <pr>                                     Check out and start /steward interactively
`;

function parseFlags() {
  try {
    return parseArgs({
      options: {
        plain: { type: "boolean" },
        json: { type: "boolean" },
        envelope: { type: "boolean" },
        count: { type: "boolean" },
        repo: { type: "string" },
        org: { type: "string" },
        exclude: { type: "string", multiple: true },
        reviews: { type: "boolean" },
        "hide-comment-only": { type: "boolean" },
        mine: { type: "boolean" },
        all: { type: "boolean" },
        refresh: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }).values;
  } catch (err) {
    throw new Error(`${(err as Error).message} (run \`gh prq --help\` for usage)`);
  }
}

async function main(): Promise<number> {
  const first = process.argv[2];
  if (first && VERBS.has(first)) {
    const rest = process.argv.slice(3);
    if (rest.includes("-h") || rest.includes("--help")) {
      process.stdout.write(HELP);
      return 0;
    }
    return runVerb(first as VerbName, rest);
  }

  const args = parseFlags();

  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.reviews && args.mine) throw new Error("--reviews and --mine can't be combined.");
  if (args.envelope && !args.json) throw new Error("--envelope only applies to --json.");
  if (args.count && (args.json || args.plain)) throw new Error("--count can't be combined with --json or --plain.");

  const baseConfig = loadConfig();
  const config = {
    ...baseConfig,
    filters: {
      ...baseConfig.filters,
      excludeRepos: [...baseConfig.filters.excludeRepos, ...(args.exclude ?? [])],
      ...(args["hide-comment-only"] && { includeCommentOnly: false }),
    },
  };
  const scope = { repo: args.repo === "." ? resolveCurrentRepo() : args.repo, org: args.org };

  if (!args.json && !args.plain && !args.count && process.stdout.isTTY && process.stdin.isTTY) {
    const { runTui } = await import("../tui/index.ts");
    return runTui({ config, scope, flags: args });
  }

  const result = await loadQueue({ config, ...scope, refresh: args.refresh, includeApproved: args.all });
  // --envelope reports cached warnings; repeating them on stderr every cached run is noise.
  if (!result.fromCache) for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`);
  const items = filterItems(result, args, config, fileSnoozeStore.load());

  if (args.count) {
    if (result.staleReason) process.stderr.write(`warning: stale cache (${result.staleReason})\n`);
    process.stdout.write(`${items.filter((pr) => ACTIONABLE_BUCKETS.has(pr.bucket)).length}\n`);
    return 0;
  }

  if (args.json) {
    if (result.staleReason) process.stderr.write(`warning: stale cache (${result.staleReason})\n`);
    process.stdout.write(`${renderJson(result, items, { envelope: args.envelope })}\n`);
    return 0;
  }

  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  process.stdout.write(`${renderPlain({ ...result, items }, { color })}\n`);
  return 0;
}

// A closed downstream pipe (`gh prq | head`) isn't an error worth a stack trace.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: Error) => {
    const line = err.message.split(/\r?\n/, 1)[0] || "Unexpected error";
    process.stderr.write(`gh-prq: ${line}\n`);
    process.exit(1);
  });
