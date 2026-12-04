import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

// scripts/import-repo-docs.sh must key, label and scan a git worktree as its
// repo (the main checkout's name), not as its own directory: on griffin every
// worktree-as-project re-imported the full doc set under its own name.

const run = promisify(execFile);
const SCRIPT = resolve(__dirname, "../scripts/import-repo-docs.sh");

let server: Server;
let url = "";
let posts: Array<{ path: string; body: any }> = [];
let tmp = "";

const git = (cwd: string, ...args: string[]) =>
  run("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd });

// Claude Code's project slug: "/" and "." become "-".
const slug = (p: string) => p.replace(/[/.]/g, "-");

async function importDocs(projects: string[], extra: string[] = [], hashes = join(tmp, `h-${Math.random()}.json`)) {
  const pdir = mkdtempSync(join(tmp, "proj"));
  for (const p of projects) mkdirSync(join(pdir, slug(p)));
  posts = [];
  const { stdout } = await run("bash", [SCRIPT, "--changed-only", ...extra], {
    env: { ...process.env, AGENTMEMORY_URL: url, CLAUDE_PROJECTS_DIR: pdir, AGENTMEMORY_DOC_HASHES: hashes },
  });
  return { stdout, keys: Object.keys(JSON.parse(readFileSync(hashes, "utf8"))).sort(), posts: [...posts] };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/agentmemory/livez") return res.end('{"status":"ok"}');
      if (req.method === "POST") posts.push({ path: req.url || "", body: JSON.parse(data) });
      res.end(JSON.stringify({ success: true, memory: { id: `m${posts.length}` } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  // Dash-free names: slug_to_path has to rebuild these paths from slugs.
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "amird")));
  const main = join(tmp, "mainrepo");
  mkdirSync(join(main, "docs"), { recursive: true });
  writeFileSync(join(main, ".agentmemory-ingest"), "docs/*.md\n");
  writeFileSync(join(main, "docs", "a.md"), "# A\n\nsome design notes\n");
  await git(main, "init", "-q");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "init");
  await git(main, "worktree", "add", "-q", "-b", "wtone", join(tmp, "wtone"));
  await git(main, "worktree", "add", "-q", "-b", "wttwo", join(tmp, "wttwo"));
  // Two separate clones with one basename (griffin: ~/ga-tick/gitops-assistant
  // and ~/src/gitops-assistant), whose docs differ.
  for (const [dir, body] of [["clonea", "# C\n\nversion one\n"], ["cloneb", "# C\n\nversion two\n"]]) {
    const c = join(tmp, dir, "samename");
    mkdirSync(join(c, "docs"), { recursive: true });
    writeFileSync(join(c, ".agentmemory-ingest"), "docs/*.md\n");
    writeFileSync(join(c, "docs", "c.md"), body);
    await git(c, "init", "-q");
  }
  // A same-named checkout without a manifest, sorting before one with it.
  mkdirSync(join(tmp, "aaempty", "samename"), { recursive: true });
  await git(join(tmp, "aaempty", "samename"), "init", "-q");
  mkdirSync(join(tmp, "plaindir", "docs"), { recursive: true });
  writeFileSync(join(tmp, "plaindir", ".agentmemory-ingest"), "docs/*.md\n");
  writeFileSync(join(tmp, "plaindir", "docs", "b.md"), "# B\n");
}, 60_000);

afterAll(() => {
  server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe("import-repo-docs.sh worktree identity", () => {
  it("imports a repo once when the main checkout and two worktrees are projects", async () => {
    const r = await importDocs([join(tmp, "mainrepo"), join(tmp, "wtone"), join(tmp, "wttwo")]);
    expect(r.keys).toEqual(["mainrepo:docs/a.md"]);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0].path).toBe("/agentmemory/remember");
    expect(r.posts[0].body.content.startsWith("[Repo doc] mainrepo: docs/a.md")).toBe(true);
    expect(r.stdout.match(/^\[mainrepo\] scanning/gm)).toHaveLength(1);
    expect(r.stdout).not.toMatch(/\[wt(one|two)\]/);
  }, 60_000);

  it("keys worktree-only projects by the repo name, scanning the main checkout", async () => {
    const r = await importDocs([join(tmp, "wtone"), join(tmp, "wttwo")]);
    expect(r.keys).toEqual(["mainrepo:docs/a.md"]);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0].body.concepts).toContain(
      // chunk group = sha256("<project>:<rel>")[:8]: same for every worktree
      "chunk-group-" + createHash("sha256").update("mainrepo:docs/a.md").digest("hex").slice(0, 8),
    );
  }, 60_000);

  it("a second run from another worktree is a no-op (shared sidecar key)", async () => {
    const hashes = join(tmp, "shared.json");
    await importDocs([join(tmp, "wtone")], [], hashes);
    const r = await importDocs([join(tmp, "wttwo")], [], hashes);
    expect(r.posts).toHaveLength(0);
    expect(r.keys).toEqual(["mainrepo:docs/a.md"]);
  }, 60_000);

  it("--repo <worktree> scans that worktree but keys it by the repo name", async () => {
    const r = await importDocs([], ["--repo", join(tmp, "wtone")]);
    expect(r.keys).toEqual(["mainrepo:docs/a.md"]);
    expect(r.posts[0].body.content.startsWith("[Repo doc] mainrepo: docs/a.md")).toBe(true);
  }, 60_000);

  it("two clones with one basename: only the first in project order imports, every run", async () => {
    const hashes = join(tmp, "clones.json");
    const projects = [join(tmp, "clonea", "samename"), join(tmp, "cloneb", "samename")];
    const first = await importDocs(projects, [], hashes);
    expect(first.posts).toHaveLength(1);
    expect(first.posts[0].body.content).toContain("version one");
    expect(first.stdout.match(/^\[samename\] scanning/gm)).toHaveLength(1);
    // Before the fix the second clone re-imported its differing copy on every run.
    const again = await importDocs(projects, [], hashes);
    expect(again.posts).toHaveLength(0);
  }, 60_000);

  it("a same-named checkout without a manifest does not shadow one with it", async () => {
    const r = await importDocs([join(tmp, "aaempty", "samename"), join(tmp, "clonea", "samename")]);
    expect(r.keys).toEqual(["samename:docs/c.md"]);
    expect(r.posts).toHaveLength(1);
    expect(r.stdout).toMatch(/skipped_no_manifest=1/);
  }, 60_000);

  it("a directory outside git keeps its basename", async () => {
    const r = await importDocs([join(tmp, "plaindir")]);
    expect(r.keys).toEqual(["plaindir:docs/b.md"]);
  }, 60_000);
});
