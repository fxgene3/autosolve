// The three packages talk only downward: cli -> agents -> core. core must not know about the
// others, agents must not know about the cli, and nobody reaches into another package's files
// by relative path (only through its package name).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("../packages/", import.meta.url).pathname;
const ALLOWED = { core: [], agents: ["core"], cli: ["core", "agents"] };

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".js") ? [join(dir, e.name)] : []));
}

test("package imports only go downward (cli -> agents -> core), by package name", () => {
  const bad = [];
  for (const [pkg, allowed] of Object.entries(ALLOWED)) {
    for (const f of files(join(ROOT, pkg))) {
      for (const [, spec] of readFileSync(f, "utf8").matchAll(/(?:from |import\()\s*"([^"]+)"/g)) {
        const m = /^@autosolve\/([^/]+)/.exec(spec);
        if (m && !allowed.includes(m[1])) bad.push(`${pkg}: ${f.slice(ROOT.length)} imports ${spec}`);
        if (spec.startsWith("../../") ) bad.push(`${pkg}: ${f.slice(ROOT.length)} reaches outside its package: ${spec}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("each package declares the packages it imports", () => {
  for (const [pkg, allowed] of Object.entries(ALLOWED)) {
    const deps = Object.keys(JSON.parse(readFileSync(join(ROOT, pkg, "package.json"), "utf8")).dependencies || {});
    for (const a of allowed) assert.ok(deps.includes(`@autosolve/${a}`), `${pkg} should depend on @autosolve/${a}`);
  }
});
