import { spawnSync } from "node:child_process";
import type { Config } from "../config.ts";
import type { ClassifiedPR } from "../types.ts";
import type { Agent } from "./agents.ts";
import { type Feedback, feedbackCount } from "./feedback.ts";
import { buildFixPrompt } from "./prompt.ts";
import { agentRun, usesClaudeBuiltins } from "./runner.ts";
import { prepareWorkspace } from "./workspace.ts";

/** Runs with inherited stdio so `gh` owns the terminal (it may prompt about local changes). */
export function runCheckout(pr: ClassifiedPR): number {
  const res = spawnSync("gh", ["pr", "checkout", String(pr.number)], { stdio: "inherit" });
  return res.status ?? 1;
}

/** Runs an interactive agent review with inherited stdio. */
export async function runHandoff(pr: ClassifiedPR, agent: Agent, config: Config): Promise<number> {
  process.stderr.write(`Preparing ${pr.repo}#${pr.number} for ${agent.label}…\n`);
  const ws = await prepareWorkspace(pr, undefined, undefined, { writeDiff: agent.needsDiffFile });
  try {
    const res = spawnSync(agent.id, agent.interactive(agentRun(pr, agent, config, ws, true)), {
      cwd: ws.cwd,
      stdio: "inherit",
    });
    if (res.error) throw new Error(`Couldn't start ${agent.id}: ${res.error.message}`);
    return res.status ?? 1;
  } finally {
    ws.cleanup();
  }
}

/** Checks out the branch, then hands the terminal to the agent with write access. */
export function runFix(pr: ClassifiedPR, agent: Agent, feedback: Feedback, config: Config): number {
  const checkedOut = runCheckout(pr);
  if (checkedOut !== 0) return checkedOut;
  const { prompt, appendSystemPrompt } = buildFixPrompt(pr, feedback, {
    codeReview: usesClaudeBuiltins(agent, config),
    reviewEffort: config.agent.reviewEffort,
  });
  const n = feedbackCount(feedback);
  process.stderr.write(`Handing ${n} item${n === 1 ? "" : "s"} of feedback on ${pr.repo}#${pr.number} to ${agent.label}…\n`);
  const res = spawnSync(agent.id, agent.fix({ prompt, systemPrompt: appendSystemPrompt, model: config.agent.models[agent.id] }), {
    stdio: "inherit",
  });
  if (res.error) throw new Error(`Couldn't start ${agent.id}: ${res.error.message}`);
  return res.status ?? 1;
}

/** Checks out the branch, then starts a /steward watch, which pushes and replies as the user. */
export function runSteward(pr: ClassifiedPR, config: Config): number {
  const checkedOut = runCheckout(pr);
  if (checkedOut !== 0) return checkedOut;
  process.stderr.write(`Starting /steward on ${pr.repo}#${pr.number}. Run /ship stop to end the watch.\n`);
  const model = config.agent.models.claude;
  const res = spawnSync("claude", [`/steward ${pr.url}`, ...(model ? ["--model", model] : [])], { stdio: "inherit" });
  if (res.error) throw new Error(`Couldn't start claude: ${res.error.message}`);
  return res.status ?? 1;
}
