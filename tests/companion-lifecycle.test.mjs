import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { loadBrokerSession, sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("Timed out waiting for runtime cleanup");
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function fixture(t, behavior = "review-ok") {
  const cwd = makeTempDir();
  const bin = makeTempDir();
  installFakeCodex(bin, behavior);
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "README.md"), "before\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "README.md"), "after\n");
  const env = { ...buildEnv(bin), CODEX_COMPANION_SESSION_ID: "lifecycle-test" };
  t.after(async () => {
    const session = loadBrokerSession(cwd);
    if (session) await sendBrokerShutdown(session.endpoint);
  });
  return {
    cwd, env,
    command: (...args) => run(process.execPath, [SCRIPT, ...args], { cwd, env }),
    state: () => JSON.parse(fs.readFileSync(path.join(bin, "fake-codex-state.json"), "utf8")),
    jobs: () => JSON.parse(fs.readFileSync(path.join(resolveStateDir(cwd), "state.json"), "utf8")).jobs
  };
}

for (const args of [
  ["task", "Read-only plan review for Wayfinder"],
  ["review"],
  ["adversarial-review", "--wait", "--json", "--scope", "working-tree", "--", "Review this change"]
]) {
  test(`${args[0]} uses ephemeral threads and retains the result without resume links`, async (t) => {
    const f = fixture(t);
    const result = f.command(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(f.state().threads.length > 0);
    assert.ok(f.state().threads.every((thread) => thread.ephemeral));
    assert.equal(f.jobs()[0].ephemeral, true);
    const saved = f.command("result");
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stdout, /Handled the requested task|No material issues|Missing empty-state/);
    assert.doesNotMatch(saved.stdout, /codex resume/);
    assert.doesNotMatch(f.command("status").stdout, /codex resume/);
    assert.equal(JSON.parse(f.command("task-resume-candidate", "--json").stdout).available, false);
  });
}

for (const flag of ["--write", "--persist"]) {
  test(`task ${flag} remains resumable after a later ephemeral review`, (t) => {
    const f = fixture(t);
    const first = f.command("task", flag, "Original task");
    assert.equal(first.status, 0, first.stderr);
    const persistentId = f.state().threads[0].id;
    assert.equal(f.state().threads[0].ephemeral, false);
    const review = f.command("task", "Read-only plan review");
    assert.equal(review.status, 0, review.stderr);
    const resumed = f.command("task", "--resume-last", "Continue original task");
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(f.state().lastTurnStart.threadId, persistentId);
    assert.match(f.command("result").stdout, /codex resume/);
  });
}

test("background read-only task stays ephemeral and keeps its result", async (t) => {
  const f = fixture(t);
  const result = f.command("task", "--background", "--json", "Read-only review");
  assert.equal(result.status, 0, result.stderr);
  await waitFor(() => f.jobs()[0].status === "completed");
  assert.equal(f.jobs()[0].ephemeral, true);
  assert.equal(f.state().threads[0].ephemeral, true);
  assert.match(f.command("result").stdout, /Handled the requested task/);
});

for (const behavior of ["review-ok", "auth-run-fails"]) {
  test(`broker and app server exit after ${behavior} and restart on demand`, async (t) => {
    const f = fixture(t, behavior);
    const result = f.command("task", "Review plan");
    assert.equal(result.status, behavior === "review-ok" ? 0 : 1, result.stderr);
    const session = loadBrokerSession(f.cwd);
    assert.ok(session, "Must exercise shared broker, not direct fallback");
    const serverPid = f.state().appServerPid;
    await waitFor(() => !alive(session.pid) && !alive(serverPid));
    assert.equal(loadBrokerSession(f.cwd), null);
    assert.equal(fs.existsSync(session.pidFile), false);
    assert.equal(fs.existsSync(session.sessionDir), false);
    f.command("task", "Another review");
    assert.equal(f.state().appServerStarts, 2);
  });
}

test("active worker outlives idle timeout; disconnected worker's servers are reaped", async (t) => {
  const f = fixture(t, "long-task");
  const worker = spawn(process.execPath, [SCRIPT, "task", "Review plan"], {
    cwd: f.cwd, env: f.env, stdio: "ignore"
  });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  await waitFor(() => {
    try { return Boolean(f.state().lastTurnStart); } catch { return false; }
  });
  const session = loadBrokerSession(f.cwd);
  assert.ok(session);
  const serverPid = f.state().appServerPid;
  await new Promise((resolve) => setTimeout(resolve, 5500));
  assert.ok(alive(worker.pid));
  assert.ok(alive(session.pid));
  assert.ok(alive(serverPid));
  worker.kill("SIGTERM");
  await waitFor(() => !alive(session.pid) && !alive(serverPid));
  assert.equal(loadBrokerSession(f.cwd), null);
});
