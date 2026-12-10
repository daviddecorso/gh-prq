import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "../cache.ts";
import type { ClassifiedPR } from "../types.ts";
import type { AgentId } from "./agents.ts";
import type { ReviewDraft } from "./schema.ts";

export interface SavedDraft {
  prId: string;
  /** Absent in drafts saved before CLI verbs were added; backfilled from the filename on load. */
  repo?: string;
  number?: number;
  headOid: string;
  createdAt: string;
  /** Absent in drafts saved before other agents were supported, which were all Claude's. */
  agent?: AgentId;
  draft: ReviewDraft;
}

export interface DraftStore {
  load(): SavedDraft[];
  save(pr: ClassifiedPR, saved: SavedDraft): void;
  remove(pr: Pick<ClassifiedPR, "repo" | "number">): void;
}

const MAX_DRAFT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const draftsDir = () => join(cacheDir(), "drafts");
const draftFile = (pr: Pick<ClassifiedPR, "repo" | "number">) => join(draftsDir(), `${pr.repo.replace("/", "__")}#${pr.number}.json`);

/** GitHub owner names cannot contain `_`, so the first `__` always separates owner from repo. */
function parseDraftFilename(name: string): { repo: string; number: number } | null {
  if (!name.endsWith(".json")) return null;
  const stem = name.slice(0, -5);
  const sep = stem.indexOf("__");
  const hash = stem.lastIndexOf("#");
  if (sep <= 0 || hash <= sep + 2) return null;
  const number = Number(stem.slice(hash + 1));
  if (!Number.isInteger(number) || number <= 0) return null;
  return { repo: `${stem.slice(0, sep)}/${stem.slice(sep + 2, hash)}`, number };
}

export const fileDraftStore: DraftStore = {
  load() {
    let names: string[];
    try {
      names = readdirSync(draftsDir()).filter((n) => n.endsWith(".json"));
    } catch {
      return [];
    }
    const cutoff = Date.now() - MAX_DRAFT_AGE_MS;
    return names.flatMap((name) => {
      const path = join(draftsDir(), name);
      let saved: SavedDraft;
      try {
        saved = JSON.parse(readFileSync(path, "utf8")) as SavedDraft;
      } catch {
        return [];
      }
      // Closed or merged PRs never come back to discard their drafts, so age is the only signal.
      if (Date.parse(saved.createdAt) < cutoff) {
        rmSync(path, { force: true });
        return [];
      }
      if (!saved.repo || saved.number == null) {
        const parsed = parseDraftFilename(name);
        if (parsed) {
          saved.repo ||= parsed.repo;
          saved.number ??= parsed.number;
        }
      }
      return [saved];
    });
  },
  save(pr, saved) {
    mkdirSync(draftsDir(), { recursive: true });
    const target = draftFile(pr);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...saved, repo: pr.repo, number: pr.number }));
    renameSync(tmp, target);
  },
  remove(pr) {
    rmSync(draftFile(pr), { force: true });
  },
};
