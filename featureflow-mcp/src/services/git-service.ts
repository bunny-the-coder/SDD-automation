import path from "node:path";
import { promises as fsp, existsSync, realpathSync } from "node:fs";
import { runCommand, excerpt, type RunResult } from "./command-runner.js";
import { FeatureflowError } from "../persistence/state-store.js";

const GIT_TIMEOUT_MS = 60_000;
const BRANCH_RE = /^(feature|task)\/[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

export interface WorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
}

export function slugify(text: string, max = 40): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max)
      .replace(/-+$/g, "") || "work"
  );
}

/** Git operations confined to one repository root; worktrees live under <root>/.featureflow/worktrees. */
export class GitService {
  readonly worktreesDir: string;

  constructor(readonly root: string) {
    this.worktreesDir = path.join(root, ".featureflow", "worktrees");
  }

  async git(args: string[], cwd = this.root, timeoutMs = GIT_TIMEOUT_MS): Promise<RunResult> {
    return runCommand(["git", ...args], { cwd, timeoutMs });
  }

  async gitOk(args: string[], cwd = this.root): Promise<string> {
    const r = await this.git(args, cwd);
    if (r.exit_code !== 0)
      throw new FeatureflowError("git_failed", `git ${args.join(" ")} failed (exit ${r.exit_code}${r.timed_out ? ", timed out" : ""}): ${excerpt(r.stderr || r.stdout, 800)}`);
    return r.stdout.trim();
  }

  /**
   * Root of the *main* working tree, even when `dir` is inside a linked worktree
   * (agents run inside .featureflow/worktrees/*, but state lives in the main checkout).
   */
  static async toplevel(dir: string): Promise<string | undefined> {
    const r = await runCommand(["git", "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { cwd: dir, timeoutMs: GIT_TIMEOUT_MS });
    if (r.exit_code !== 0) return undefined;
    const [common, top] = r.stdout.trim().split("\n");
    if (path.basename(common) === ".git") return realpathSync(path.dirname(common));
    return realpathSync(top);
  }

  /** Ensure a path is inside the managed worktrees directory. */
  assertManagedPath(p: string): string {
    const resolved = path.resolve(p);
    const base = path.resolve(this.worktreesDir) + path.sep;
    if (!resolved.startsWith(base)) throw new FeatureflowError("path_outside_root", `refusing to use path outside ${base}: ${p}`);
    return resolved;
  }

  assertBranchName(b: string): void {
    if (!BRANCH_RE.test(b) || b.includes("..") || b.endsWith(".lock") || b.endsWith("/"))
      throw new FeatureflowError("bad_branch", `invalid managed branch name: ${b}`);
  }

  async revParse(ref: string, cwd = this.root): Promise<string | undefined> {
    const r = await this.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
    return r.exit_code === 0 ? r.stdout.trim() : undefined;
  }

  async branchExists(name: string): Promise<boolean> {
    const r = await this.git(["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
    return r.exit_code === 0;
  }

  async commitExists(sha: string): Promise<boolean> {
    const r = await this.git(["cat-file", "-e", `${sha}^{commit}`]);
    return r.exit_code === 0;
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const r = await this.git(["merge-base", "--is-ancestor", ancestor, descendant]);
    return r.exit_code === 0;
  }

  async statusPorcelain(cwd: string): Promise<string[]> {
    const out = await this.gitOk(["status", "--porcelain", "--untracked-files=all"], cwd);
    return out ? out.split("\n") : [];
  }

  async worktrees(): Promise<WorktreeInfo[]> {
    const out = await this.gitOk(["worktree", "list", "--porcelain"]);
    const list: WorktreeInfo[] = [];
    let cur: WorktreeInfo | undefined;
    for (const line of out.split("\n")) {
      if (line.startsWith("worktree ")) {
        cur = { path: line.slice(9) };
        list.push(cur);
      } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5);
      else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    }
    return list;
  }

  async worktreeForBranch(branch: string): Promise<WorktreeInfo | undefined> {
    return (await this.worktrees()).find((w) => w.branch === branch);
  }

  /** Keep managed worktrees and the lock file out of `git status` without touching tracked files. */
  async ensureLocalExcludes(): Promise<void> {
    const commonDir = path.resolve(this.root, await this.gitOk(["rev-parse", "--git-common-dir"]));
    const excludeFile = path.join(commonDir, "info", "exclude");
    await fsp.mkdir(path.dirname(excludeFile), { recursive: true });
    const existing = existsSync(excludeFile) ? await fsp.readFile(excludeFile, "utf8") : "";
    const wanted = [".featureflow/worktrees/", ".featureflow/state.lock", ".featureflow/*.tmp", ".featureflow/ai.env", ".claude/settings.local.json"];
    const missing = wanted.filter((w) => !existing.split("\n").includes(w));
    if (missing.length)
      await fsp.appendFile(excludeFile, `${existing.endsWith("\n") || !existing ? "" : "\n"}# FeatureFlow MCP\n${missing.join("\n")}\n`);
  }

  async createBranch(name: string, from: string): Promise<void> {
    await this.gitOk(["branch", "--", name, from]);
  }

  /** Create a new branch + worktree from a start point. Refuses to reuse existing branches/paths. */
  async addWorktree(branch: string, wtPath: string, startPoint: string): Promise<{ path: string; sha: string }> {
    this.assertBranchName(branch);
    const p = this.assertManagedPath(wtPath);
    if (await this.branchExists(branch)) throw new FeatureflowError("branch_exists", `branch ${branch} already exists`);
    if (existsSync(p)) throw new FeatureflowError("path_exists", `worktree path already exists: ${p}`);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await this.gitOk(["worktree", "add", "-b", branch, p, startPoint]);
    const sha = (await this.revParse("HEAD", p))!;
    return { path: p, sha };
  }

  async diffStat(base: string, head: string): Promise<{ files: { path: string; added: number; deleted: number }[]; summary: string }> {
    const num = await this.gitOk(["diff", "--numstat", `${base}...${head}`]);
    const files = num
      ? num.split("\n").map((l) => {
          const [a, d, ...rest] = l.split("\t");
          return { path: rest.join("\t"), added: Number(a) || 0, deleted: Number(d) || 0 };
        })
      : [];
    const summary = await this.gitOk(["diff", "--shortstat", `${base}...${head}`]);
    return { files, summary };
  }

  /**
   * Merge `source` into `target` with a merge commit (--no-ff semantics).
   * - If `target` is checked out in a worktree, that worktree must be clean and the merge runs there.
   * - Otherwise merge in-memory (git merge-tree) and advance the ref with a compare-and-swap update-ref.
   * Conflicts abort the merge and are reported; nothing is overwritten.
   */
  async mergeNoFF(target: string, source: string, message: string): Promise<{ merge_sha: string; method: string; target_before: string }> {
    const targetBefore = await this.revParse(target);
    const sourceSha = await this.revParse(source);
    if (!targetBefore || !sourceSha) throw new FeatureflowError("ref_missing", `cannot resolve ${target} or ${source}`);
    const wt = await this.worktreeForBranch(target);
    if (wt) {
      const dirty = await this.statusPorcelain(wt.path);
      if (dirty.length)
        throw new FeatureflowError("target_dirty", `branch ${target} is checked out at ${wt.path} with uncommitted changes; refusing to merge`, dirty.slice(0, 20));
      const r = await this.git(["merge", "--no-ff", "--no-edit", "-m", message, sourceSha], wt.path);
      if (r.exit_code !== 0) {
        const conflicts = await this.git(["diff", "--name-only", "--diff-filter=U"], wt.path);
        await this.git(["merge", "--abort"], wt.path);
        throw new FeatureflowError("merge_conflict", `merge of ${source} into ${target} failed and was aborted: ${excerpt(r.stdout + r.stderr, 800)}`, {
          conflicted_files: conflicts.stdout.trim().split("\n").filter(Boolean),
        });
      }
      return { merge_sha: (await this.revParse("HEAD", wt.path))!, method: `git merge --no-ff in worktree ${wt.path}`, target_before: targetBefore };
    }
    const mt = await this.git(["merge-tree", "--write-tree", "--name-only", targetBefore, sourceSha]);
    if (mt.exit_code !== 0) {
      const lines = mt.stdout.trim().split("\n");
      throw new FeatureflowError("merge_conflict", `merge of ${source} into ${target} has conflicts; nothing was changed`, {
        conflicted_files: lines.slice(1).filter((l) => l && !l.startsWith("Auto-merging") && !l.startsWith("CONFLICT")),
        detail: excerpt(mt.stdout, 1500),
      });
    }
    const tree = mt.stdout.trim().split("\n")[0];
    const commit = await this.gitOk(["commit-tree", tree, "-p", targetBefore, "-p", sourceSha, "-m", message]);
    // compare-and-swap: fails if target moved concurrently
    await this.gitOk(["update-ref", "-m", `featureflow: ${message}`, `refs/heads/${target}`, commit, targetBefore]);
    return { merge_sha: commit, method: "git merge-tree + commit-tree + update-ref (target not checked out)", target_before: targetBefore };
  }

  async commitParents(sha: string): Promise<string[]> {
    const out = await this.gitOk(["rev-list", "--parents", "-n", "1", sha]);
    return out.split(" ").slice(1);
  }
}
