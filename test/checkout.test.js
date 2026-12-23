import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
process.env.AUTOSOLVE_HOME = mkdtempSync(join(tmpdir(), "autosolve-test-"));
const { checkoutBranch } = await import("@autosolve/agents/solve");

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

test("checkout survives case-colliding paths and they never get committed", async () => {
  const src = mkdtempSync(join(tmpdir(), "collide-src-"));
  git(src, "init", "-q", "-b", "main");
  writeFileSync(join(src, "README.md"), "x\n");
  git(src, "add", "README.md");
  // Two tracked paths differing only in case, built in the index (can't coexist on APFS).
  const blobA = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: src, input: "upper\n", encoding: "utf8" }).trim();
  const blobB = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: src, input: "lower\n", encoding: "utf8" }).trim();
  git(src, "update-index", "--add", "--cacheinfo", `100644,${blobA},docs/IDEM.md`);
  git(src, "update-index", "--add", "--cacheinfo", `100644,${blobB},docs/idem.md`);
  git(src, "commit", "-qm", "init");

  const clone = mkdtempSync(join(tmpdir(), "collide-clone-"));
  execFileSync("git", ["clone", "-q", src, clone], { stdio: "ignore" });
  const log = { write() {} };
  await checkoutBranch(clone, "autosolve/issue-1", null, log);

  writeFileSync(join(clone, "fix.txt"), "the real fix\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-qm", "fix");
  const changed = git(clone, "show", "--name-only", "--format=", "HEAD").trim().split("\n");
  assert.deepEqual(changed, ["fix.txt"]);
});
