import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { type Config, loadConfig } from "../core/config.ts";
import { remoteForRepo } from "../core/git.ts";
import { type MergeMethod, markReady, mergePR, rerequestReviews } from "../core/prActions.ts";
import { type LoadQueueOptions, loadQueue } from "../core/queue.ts";
import { AGENT_IDS, AGENTS, type Agent, type AgentId, availableAgents, onPath } from "../core/review/agents.ts";
import { type DraftStore, fileDraftStore, type SavedDraft } from "../core/review/drafts.ts";
import { type Feedback, feedbackCount, loadFeedback } from "../core/review/feedback.ts";
import { runFix, runHandoff, runSteward } from "../core/review/interactive.ts";
import { approvePR, postDraft, type ReviewEvent } from "../core/review/post.ts";
import { runHeadlessReview } from "../core/review/runner.ts";
import type { ReviewDraft } from "../core/review/schema.ts";
import { fileSnoozeStore, type SnoozeStore, snoozeEntry } from "../core/snooze.ts";
import type { ClassifiedPR, QueueResult } from "../core/types.ts";

export const VERBS = new Set([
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
]);

export type VerbName =
  | "agents"
  | "drafts"
  | "review"
  | "post"
  | "discard"
  | "approve"
  | "ready"
  | "rerequest"
  | "merge"
  | "snooze"
  | "unsnooze"
  | "handoff"
  | "fix"
  | "steward";

export interface DraftJsonEntry {
  repo: string;
  number: number;
  headOid: string;
  createdAt: string;
  agent: AgentId;
  draft: ReviewDraft;
}

export interface VerbDeps {
  loadConfig: () => Config;
  loadQueue: (opts: LoadQueueOptions) => Promise<QueueResult>;
  isAgentInstalled: (bin: string) => boolean;
  draftStore: DraftStore;
  snoozeStore: SnoozeStore;
  runHeadlessReview: (pr: ClassifiedPR, config: Config, agent: Agent, signal: AbortSignal) => Promise<ReviewDraft>;
  postDraft: (pr: ClassifiedPR, draft: ReviewDraft, headOid: string, event: ReviewEvent) => Promise<string>;
  approvePR: (pr: ClassifiedPR) => Promise<string>;
  markReady: (pr: ClassifiedPR) => Promise<string>;
  rerequestReviews: (pr: ClassifiedPR) => Promise<string>;
  mergePR: (pr: ClassifiedPR, method: MergeMethod) => Promise<string>;
  loadFeedback: (pr: ClassifiedPR, viewer: string, filters: Config["filters"]) => Promise<Feedback>;
  checkoutBlocker: (pr: ClassifiedPR) => string | null;
  runHandoff: (pr: ClassifiedPR, agent: Agent, config: Config) => Promise<number>;
  runFix: (pr: ClassifiedPR, agent: Agent, feedback: Feedback, config: Config) => number;
  runSteward: (pr: ClassifiedPR, config: Config) => number;
  stdout: (text: string) => void;
  now: () => Date;
}

const defaultDeps: VerbDeps = {
  loadConfig: () => loadConfig(),
  loadQueue: (opts) => loadQueue(opts),
  isAgentInstalled: onPath,
  draftStore: fileDraftStore,
  snoozeStore: fileSnoozeStore,
  runHeadlessReview: (pr, config, agent, signal) => runHeadlessReview(pr, config, agent, { signal }),
  postDraft: (pr, draft, headOid, event) => postDraft(pr, draft, undefined, headOid, event),
  approvePR: (pr) => approvePR(pr),
  markReady: (pr) => markReady(pr),
  rerequestReviews: (pr) => rerequestReviews(pr),
  mergePR: (pr, method) => mergePR(pr, method),
  loadFeedback: (pr, viewer, filters) => loadFeedback(pr, viewer, filters),
  checkoutBlocker: (pr) => (remoteForRepo(pr.repo) ? null : `cd into ${pr.repo} to check out #${pr.number}`),
  runHandoff: (pr, agent, config) => runHandoff(pr, agent, config),
  runFix: (pr, agent, feedback, config) => runFix(pr, agent, feedback, config),
  runSteward: (pr, config) => runSteward(pr, config),
  stdout: (text) => process.stdout.write(text),
  now: () => new Date(),
};

const PR_SHORTHAND_RE = /^([^/\s]+\/[^/\s]+)#(\d+)$/;
const PR_URL_RE = /^https?:\/\/[^/]+\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/;

export function parsePrRef(raw: string): { repo: string; number: number } {
  const match = PR_SHORTHAND_RE.exec(raw) ?? PR_URL_RE.exec(raw);
  if (!match) throw new Error(`Invalid PR reference "${raw}". Expected owner/repo#n or a PR URL.`);
  const number = Number(match[2]);
  if (!Number.isInteger(number) || number <= 0) throw new Error(`Invalid PR number in "${raw}".`);
  return { repo: match[1]!, number };
}

const matchesRef = (pr: ClassifiedPR, ref: { repo: string; number: number }) =>
  pr.repo.toLowerCase() === ref.repo.toLowerCase() && pr.number === ref.number;

async function resolvePR(raw: string, config: Config, deps: VerbDeps): Promise<{ pr: ClassifiedPR; viewer: string }> {
  const ref = parsePrRef(raw);
  const initial = await deps.loadQueue({ config, includeApproved: true });
  const fromInitial = initial.items.find((pr) => matchesRef(pr, ref));
  if (fromInitial) return { pr: fromInitial, viewer: initial.viewer };

  if (initial.fromCache) {
    const fresh = await deps.loadQueue({ config, refresh: true, includeApproved: true });
    const fromFresh = fresh.items.find((pr) => matchesRef(pr, ref));
    if (fromFresh) return { pr: fromFresh, viewer: fresh.viewer };
  }

  throw new Error(`PR ${ref.repo}#${ref.number} not found in your queue`);
}

function resolveAgent(requested: string | undefined, config: Config, deps: VerbDeps): Agent {
  if (requested !== undefined) {
    if (!(AGENT_IDS as readonly string[]).includes(requested)) {
      throw new Error(`Unknown agent "${requested}". Expected one of: ${AGENT_IDS.join(", ")}.`);
    }
    const id = requested as AgentId;
    if (!deps.isAgentInstalled(id)) throw new Error(`${AGENTS[id].label} isn't installed (not found on PATH).`);
    return AGENTS[id];
  }
  const installed = availableAgents(config.agent.default, deps.isAgentInstalled);
  if (installed.length === 0) throw new Error(`No review agent found on PATH (tried ${AGENT_IDS.join(", ")}).`);
  return installed[0]!;
}

const findDraft = (drafts: SavedDraft[], pr: ClassifiedPR): SavedDraft | undefined =>
  drafts.find(
    (d) =>
      d.prId === pr.id || (d.repo != null && d.number != null && d.repo.toLowerCase() === pr.repo.toLowerCase() && d.number === pr.number),
  );

const toDraftJson = (saved: SavedDraft): DraftJsonEntry => ({
  repo: saved.repo ?? "",
  number: saved.number ?? 0,
  headOid: saved.headOid,
  createdAt: saved.createdAt,
  agent: saved.agent ?? "claude",
  draft: saved.draft,
});

const EVENT_MAP: Record<string, ReviewEvent> = {
  pending: "PENDING",
  comment: "COMMENT",
  approve: "APPROVE",
  request_changes: "REQUEST_CHANGES",
};

const MERGE_METHODS = new Set<MergeMethod>(["squash", "merge", "rebase"]);

function parseVerbArgs<const T extends ParseArgsOptionsConfig>(argv: string[], options: T, allowPositionals: boolean) {
  try {
    return parseArgs({ args: argv, options, strict: true, allowPositionals });
  } catch (err) {
    throw new Error((err as Error).message);
  }
}

function requirePrArg(positionals: string[], verb: string): string {
  if (positionals.length !== 1) throw new Error(`Usage: gh prq ${verb} <owner/repo#n|url>`);
  return positionals[0]!;
}

function writeStatus(deps: VerbDeps, status: string, json?: boolean) {
  deps.stdout(json ? `${JSON.stringify({ status })}\n` : `${status}\n`);
}

export async function runVerb(verb: VerbName, argv: string[], overrides: Partial<VerbDeps> = {}): Promise<number> {
  const deps: VerbDeps = { ...defaultDeps, ...overrides };

  switch (verb) {
    case "agents": {
      parseVerbArgs(argv, { json: { type: "boolean" } }, false);
      const config = deps.loadConfig();
      const installed = availableAgents(config.agent.default, deps.isAgentInstalled).map(({ id, label }) => ({ id, label }));
      const payload = {
        default: config.agent.default,
        installed,
        maxConcurrent: config.agent.maxConcurrent,
        confirmBeforePosting: config.agent.confirmBeforePosting,
      };
      deps.stdout(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }

    case "drafts": {
      parseVerbArgs(argv, { json: { type: "boolean" } }, false);
      const entries = deps.draftStore.load().map(toDraftJson);
      deps.stdout(`${JSON.stringify(entries, null, 2)}\n`);
      return 0;
    }

    case "review": {
      const { values, positionals } = parseVerbArgs(
        argv,
        { json: { type: "boolean" }, agent: { type: "string" }, replace: { type: "boolean" } },
        true,
      );
      const prArg = requirePrArg(positionals, "review");
      const config = deps.loadConfig();
      const agent = resolveAgent(values.agent, config, deps);
      const { pr } = await resolvePR(prArg, config, deps);

      if (!values.replace && findDraft(deps.draftStore.load(), pr)) {
        throw new Error(`A draft already exists for ${pr.repo}#${pr.number}. Pass --replace to overwrite it.`);
      }

      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
      try {
        const draft = await deps.runHeadlessReview(pr, config, agent, controller.signal);
        if (controller.signal.aborted) throw new Error("Review cancelled");
        const saved: SavedDraft = {
          prId: pr.id,
          repo: pr.repo,
          number: pr.number,
          headOid: pr.headOid,
          createdAt: deps.now().toISOString(),
          agent: agent.id,
          draft,
        };
        deps.draftStore.save(pr, saved);
        deps.stdout(`${JSON.stringify(toDraftJson(saved), null, 2)}\n`);
        return 0;
      } catch (err) {
        if (controller.signal.aborted) throw new Error("Review cancelled");
        throw err;
      } finally {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      }
    }

    case "post": {
      const { values, positionals } = parseVerbArgs(argv, { event: { type: "string" }, json: { type: "boolean" } }, true);
      const prArg = requirePrArg(positionals, "post");
      const eventKey = values.event?.toLowerCase();
      const event = eventKey ? EVENT_MAP[eventKey] : undefined;
      if (!event) throw new Error("Missing or invalid --event. Expected one of: pending, comment, approve, request_changes.");

      const config = deps.loadConfig();
      const { pr } = await resolvePR(prArg, config, deps);
      const saved = findDraft(deps.draftStore.load(), pr);
      if (!saved) throw new Error(`No saved draft for ${pr.repo}#${pr.number}`);

      const status = await deps.postDraft(pr, saved.draft, saved.headOid, event);
      deps.draftStore.remove(pr);
      writeStatus(deps, status, values.json);
      return 0;
    }

    case "discard": {
      const { positionals } = parseVerbArgs(argv, {}, true);
      const ref = parsePrRef(requirePrArg(positionals, "discard"));
      const existing = deps.draftStore
        .load()
        .find((d) => d.repo != null && d.number != null && d.repo.toLowerCase() === ref.repo.toLowerCase() && d.number === ref.number);
      if (existing?.repo && existing.number != null) {
        deps.draftStore.remove({ repo: existing.repo, number: existing.number });
      }
      return 0;
    }

    case "approve": {
      const { values, positionals } = parseVerbArgs(argv, { json: { type: "boolean" } }, true);
      const prArg = requirePrArg(positionals, "approve");
      const config = deps.loadConfig();
      const { pr } = await resolvePR(prArg, config, deps);
      const status = await deps.approvePR(pr);
      writeStatus(deps, status, values.json);
      return 0;
    }

    case "ready": {
      const { values, positionals } = parseVerbArgs(argv, { json: { type: "boolean" } }, true);
      const prArg = requirePrArg(positionals, "ready");
      const config = deps.loadConfig();
      const { pr } = await resolvePR(prArg, config, deps);
      const status = await deps.markReady(pr);
      writeStatus(deps, status, values.json);
      return 0;
    }

    case "rerequest": {
      const { values, positionals } = parseVerbArgs(argv, { json: { type: "boolean" } }, true);
      const prArg = requirePrArg(positionals, "rerequest");
      const config = deps.loadConfig();
      const { pr } = await resolvePR(prArg, config, deps);
      const status = await deps.rerequestReviews(pr);
      writeStatus(deps, status, values.json);
      return 0;
    }

    case "merge": {
      const { values, positionals } = parseVerbArgs(argv, { method: { type: "string" }, json: { type: "boolean" } }, true);
      const prArg = requirePrArg(positionals, "merge");
      const method = values.method as MergeMethod | undefined;
      if (!method || !MERGE_METHODS.has(method)) {
        throw new Error("Missing or invalid --method. Expected one of: squash, merge, rebase.");
      }
      const config = deps.loadConfig();
      const { pr } = await resolvePR(prArg, config, deps);
      const status = await deps.mergePR(pr, method);
      writeStatus(deps, status, values.json);
      return 0;
    }

    case "snooze": {
      const { positionals } = parseVerbArgs(argv, {}, true);
      const prArg = requirePrArg(positionals, "snooze");
      const config = deps.loadConfig();
      const { pr } = await resolvePR(prArg, config, deps);
      const snoozes = deps.snoozeStore.load();
      deps.snoozeStore.save({ ...snoozes, [pr.id]: snoozeEntry(pr, deps.now().getTime()) });
      return 0;
    }

    case "unsnooze": {
      const { positionals } = parseVerbArgs(argv, {}, true);
      const prArg = requirePrArg(positionals, "unsnooze");
      const config = deps.loadConfig();
      const { pr } = await resolvePR(prArg, config, deps);
      const { [pr.id]: _, ...rest } = deps.snoozeStore.load();
      deps.snoozeStore.save(rest);
      return 0;
    }

    case "handoff": {
      const { values, positionals } = parseVerbArgs(argv, { agent: { type: "string" } }, true);
      const prArg = requirePrArg(positionals, "handoff");
      const config = deps.loadConfig();
      const agent = resolveAgent(values.agent, config, deps);
      const { pr } = await resolvePR(prArg, config, deps);
      return deps.runHandoff(pr, agent, config);
    }

    case "fix": {
      const { values, positionals } = parseVerbArgs(argv, { agent: { type: "string" } }, true);
      const prArg = requirePrArg(positionals, "fix");
      const config = deps.loadConfig();
      const agent = resolveAgent(values.agent, config, deps);
      const { pr, viewer } = await resolvePR(prArg, config, deps);
      const blocker = deps.checkoutBlocker(pr);
      if (blocker) throw new Error(blocker);
      const feedback = await deps.loadFeedback(pr, viewer, config.filters);
      if (feedbackCount(feedback) === 0) {
        throw new Error(`No new comments on ${pr.repo}#${pr.number} since ${feedback.since.oid.slice(0, 7)}`);
      }
      return deps.runFix(pr, agent, feedback, config);
    }

    case "steward": {
      const { positionals } = parseVerbArgs(argv, {}, true);
      const prArg = requirePrArg(positionals, "steward");
      const config = deps.loadConfig();
      if (!config.agent.claudeBuiltins || !deps.isAgentInstalled("claude")) {
        throw new Error("Steward needs Claude with claudeBuiltins on");
      }
      const { pr, viewer } = await resolvePR(prArg, config, deps);
      if (pr.author !== viewer) throw new Error("Steward only works on your own PRs");
      const blocker = deps.checkoutBlocker(pr);
      if (blocker) throw new Error(blocker);
      return deps.runSteward(pr, config);
    }
  }
}
