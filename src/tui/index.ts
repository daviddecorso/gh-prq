import { spawn } from "node:child_process";
import { render } from "ink";
import React from "react";
import type { FilterFlags } from "../cli/filter.ts";
import { filterItems } from "../cli/filter.ts";
import type { Config } from "../core/config.ts";
import { firstErrorLine, type Runner, run } from "../core/exec.ts";
import type { Scope } from "../core/github.ts";
import { loadCachedQueue, loadQueue } from "../core/queue.ts";
import { type Agent, availableAgents } from "../core/review/agents.ts";
import { fileDraftStore } from "../core/review/drafts.ts";
import { type Feedback, loadFeedback } from "../core/review/feedback.ts";
import { runCheckout, runFix, runHandoff, runSteward } from "../core/review/interactive.ts";
import { postDraft } from "../core/review/post.ts";
import { runHeadlessReview } from "../core/review/runner.ts";
import { fileSnoozeStore } from "../core/snooze.ts";
import type { ClassifiedPR, QueueResult } from "../core/types.ts";
import { App, type DelegateAction } from "./App.ts";
import { defaultActions } from "./actions.ts";
import { runInAltScreen } from "./altScreen.ts";
import type { Reviewer } from "./useReviews.ts";

export interface RunTuiOptions {
  config: Config;
  scope: Scope;
  flags: FilterFlags & { refresh?: boolean };
}

function makeReviewer(config: Config): Reviewer {
  return {
    run: (pr, agent, signal) => runHeadlessReview(pr, config, agent, { signal }),
    post: (pr, draft, headOid, event) => postDraft(pr, draft, undefined, headOid, event),
    loadDrafts: () => fileDraftStore.load(),
    saveDraft: (pr, saved) => fileDraftStore.save(pr, saved),
    removeDraft: (pr) => fileDraftStore.remove(pr),
  };
}

export function makeDelegateAction(actionCommand: string, exec: Runner = run): DelegateAction {
  return async (kind, pr, agent) => {
    const args = [
      "-c",
      `${actionCommand} "$@"`,
      "--",
      kind,
      `${pr.repo}#${pr.number}`,
      ...(pr.headRefName ? ["--branch", pr.headRefName] : []),
      ...(pr.isCrossRepository ? ["--fork"] : []),
      ...(agent ? ["--agent", agent.id] : []),
    ];
    const res = await exec("sh", args);
    return res.code === 0 ? { ok: true } : { ok: false, error: firstErrorLine(res) };
  };
}

/** Resolves with the process exit code. */
export async function runTui({ config, scope, flags }: RunTuiOptions): Promise<number> {
  const filtered = (result: QueueResult) => ({ ...result, items: filterItems(result, flags, config) });
  const cached = loadCachedQueue({ config, ...scope, includeApproved: flags.all });

  let isFirstLoad = true;
  const load = async (bypassCache: boolean) => {
    const result = await loadQueue({
      config,
      ...scope,
      refresh: bypassCache || (isFirstLoad && flags.refresh),
      includeApproved: flags.all,
    });
    isFirstLoad = false;
    return filtered(result);
  };

  // Assigned from callbacks, which TS's control-flow narrowing can't see.
  let after = null as
    | { kind: "checkout"; pr: ClassifiedPR }
    | { kind: "handoff"; pr: ClassifiedPR; agent: Agent }
    | { kind: "fix"; pr: ClassifiedPR; agent: Agent; feedback: Feedback }
    | { kind: "steward"; pr: ClassifiedPR }
    | null;

  const agents = availableAgents(config.agent.default);
  /** Set by hq, whose `hq swap` brings hq's float back over this one. */
  const swapCommand = process.env.PRQ_SWAP_CMD;
  /** Set by hq (`hq pr`) to delegate checkout/fix/steward/handoff without exiting. */
  const actionCommand = process.env.PRQ_ACTION_CMD;

  await runInAltScreen(() =>
    render(
      React.createElement(App, {
        load,
        initial: cached && filtered(cached),
        actions: {
          ...defaultActions,
          ...(actionCommand ? { checkoutBlocker: () => null } : {}),
          loadFeedback: (pr, viewer, signal) => loadFeedback(pr, viewer, config.filters, undefined, signal),
        },
        reviewer: makeReviewer(config),
        review: config.agent,
        agents,
        collapseWaitingByDefault: config.ui.collapseWaitingByDefault,
        showDetailByDefault: config.ui.showDetailByDefault,
        autoRefreshSeconds: config.ui.autoRefreshSeconds,
        snoozeStore: fileSnoozeStore,
        initialShowSnoozed: Boolean(flags.all),
        onCheckout: (pr) => {
          after = { kind: "checkout", pr };
        },
        onHandoff: (pr, agent) => {
          after = { kind: "handoff", pr, agent };
        },
        onFix: (pr, agent, feedback) => {
          after = { kind: "fix", pr, agent, feedback };
        },
        onSteward:
          config.agent.claudeBuiltins && agents.some((a) => a.id === "claude")
            ? (pr) => {
                after = { kind: "steward", pr };
              }
            : undefined,
        onSwap: swapCommand ? () => spawn(swapCommand, { shell: true, stdio: "ignore", detached: true }).unref() : undefined,
        onDelegateAction: actionCommand ? makeDelegateAction(actionCommand) : undefined,
      }),
    ),
  );

  if (after?.kind === "checkout") return runCheckout(after.pr);
  if (after?.kind === "handoff") return runHandoff(after.pr, after.agent, config);
  if (after?.kind === "fix") return runFix(after.pr, after.agent, after.feedback, config);
  if (after?.kind === "steward") return runSteward(after.pr, config);
  return 0;
}
