/** A revive in place takes today's gate defaults, and one that finds the
 *  session running does not (docs/agent-gates.md). Its own file, so its own
 *  process: HOME and PATH are replaced before the daemon's code loads, and
 *  `tmux` and the agent are stand-ins. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

const root = mkdtempSync(join(tmpdir(), "brane-revive-defaults-"));
const bin = join(root, "bin");
const running = join(root, "running");
mkdirSync(bin);
mkdirSync(join(root, "fold"));
process.env.HOME = root;
process.env.PATH = `${bin}:/usr/bin:/bin`;
// `has-session` answers whether `running` exists; a launch
// (`source-file -`, src/tmux.ts) creates it.
writeFileSync(
  join(bin, "tmux"),
  `#!/bin/sh\nfor a in "$@"; do\n  case "$a" in\n    has-session) [ -e "${running}" ]; exit $?;;\n    source-file) : > "${running}"; exit 0;;\n  esac\ndone\nexit 0\n`,
  { mode: 0o755 },
);
writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

const { reviveNarrative } = await import("../daemon/server.js");
const { createTestDb } = await import("./helpers.js");

it("a revive in place takes today's defaults, and one that finds the session running keeps them", () => {
  const db = createTestDb();
  const nid = "claude-rvdf0001";
  db.prepare(
    "INSERT INTO narratives (id, brane_id, agent_type, role, status, fold_path, created_at, gates_from) VALUES (?, 'brane-test', 'claude', 'worker', 'ended', ?, 10, 10)",
  ).run(nid, join(root, "fold"));
  const from = () => (db.prepare("SELECT gates_from AS g FROM narratives WHERE id = ?").get(nid) as { g: number }).g;

  const before = Date.now();
  assert.equal(reviveNarrative(db, nid, { no_prompt: true }).status, "revived");
  assert.ok(existsSync(running));
  assert.ok(from() >= before);

  db.prepare("UPDATE narratives SET gates_from = 11").run();
  assert.equal(reviveNarrative(db, nid, { no_prompt: true }).status, "already_running");
  assert.equal(from(), 11);
  rmSync(root, { recursive: true, force: true });
});
