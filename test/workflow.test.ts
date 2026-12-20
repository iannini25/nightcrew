import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Orchestrator, PLAN_GATE, PUBLISH_GATE } from "../src/workflow.ts";
import { publish } from "../src/publish.ts";
import { git } from "../src/exec.ts";
import { REPO, effects, makeDeps, makeOrigin } from "./fixtures/harness.ts";
import type { Prepared, Review } from "../src/agents/schemas.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-wf-"));
  makeOrigin(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const count = (kind: string, agent?: string) => effects(root).filter((e) => e.kind === kind && (!agent || e.agent === agent)).length;

describe("contribution workflow (Omega)", () => {
  it("stops at the plan gate before any modification, then runs the Sonar feedback loop and review", async () => {
    const deps = makeDeps(root, { introduceSmell: true });
    deps.store.enqueue({ repo: REPO, issueNumber: 1, title: "add() subtracts", priority: 50 });
    const taskId = `${REPO}#1`;
    const o = new Orchestrator(deps);

    const first = await o.advance(taskId);
    expect(first.status).toBe("awaiting_plan_approval");
    expect(count("tirion", "developer-agent")).toBe(0);
    const prepared = deps.store.artifacts(taskId).prepare!.value as Prepared;
    expect(await git(prepared.workspace.path, ["status", "--porcelain"])).toBe("");

    o.decide(taskId, PLAN_GATE, true, "plan is right", "tester");
    const second = await o.advance(taskId);
    expect(second.status).toBe("awaiting_publish_approval");
    expect(count("tirion", "investigation-agent")).toBe(1); // not repeated after the gate
    expect(count("tirion", "developer-agent")).toBe(2); // initial + one Sonar-driven fix
    expect(count("sonar")).toBe(2);
    const art = deps.store.artifacts(taskId);
    const quality = art.quality!.value as { converged: boolean; iterations: Array<{ sonar: { findingsInChangedFiles: unknown[] } }> };
    expect(quality.converged).toBe(true);
    expect(quality.iterations[0]!.sonar.findingsInChangedFiles).toHaveLength(1);
    const review = art.review!.value as Review;
    expect(review.approved).toBe(true);
    expect(review.checks.find((c) => c.name.startsWith("tests pass"))?.passed).toBe(true);
    // The change is committed on the feature branch, never on main.
    expect(await git(prepared.workspace.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("nightcrew/issue-1");
    deps.store.close();
  }, 60_000);

  it("a [final] tool error ends the task as rejected instead of retrying it", () => {
    const deps = makeDeps(root);
    deps.store.enqueue({ repo: REPO, issueNumber: 5, title: "x", priority: 1 });
    const o = new Orchestrator(deps);
    const classify = (o as unknown as { classify: (t: unknown, r: unknown, c: boolean) => { status: string; reason?: string } }).classify.bind(o);
    const r = classify(deps.store.get(`${REPO}#5`), { status: "failed", steps: [{ nodeId: "review", status: "failed", error: "[final] review rejected the change: x", toolResult: { ok: false, content: null } }], checkpoints: [] }, false);
    expect(r.status).toBe("rejected");
    expect(r.reason).toMatch(/review rejected the change/);
    deps.store.close();
  });

  it("a rejected plan ends the task without touching code", async () => {
    const deps = makeDeps(root);
    deps.store.enqueue({ repo: REPO, issueNumber: 2, title: "x", priority: 1 });
    const o = new Orchestrator(deps);
    expect((await o.advance(`${REPO}#2`)).status).toBe("awaiting_plan_approval");
    o.decide(`${REPO}#2`, PLAN_GATE, false, "find another issue", "tester");
    const r = await o.advance(`${REPO}#2`);
    expect(r.status).toBe("rejected");
    expect(count("tirion", "developer-agent")).toBe(0);
    deps.store.close();
  }, 60_000);

  it("survives SIGKILL mid-implementation: completed steps are not repeated, the in-flight step resumes", async () => {
    const taskId = `${REPO}#3`;
    {
      const deps = makeDeps(root);
      deps.store.enqueue({ repo: REPO, issueNumber: 3, title: "x", priority: 1 });
      const o = new Orchestrator(deps);
      expect((await o.advance(taskId)).status).toBe("awaiting_plan_approval");
      o.decide(taskId, PLAN_GATE, true, "ok", "tester");
      deps.store.close();
    }
    // A real child process runs the workflow; its developer step hangs, and we kill the process.
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/crash-child.ts", import.meta.url)), root, taskId], { stdio: "ignore" });
    const exited = new Promise<NodeJS.Signals | null>((res) => child.once("exit", (_c, s) => res(s)));
    for (const t0 = Date.now(); count("tirion", "developer-agent") === 0; ) {
      if (Date.now() - t0 > 30_000) throw new Error("child never reached the developer step");
      await new Promise((r) => setTimeout(r, 50));
    }
    child.kill("SIGKILL");
    expect(await exited).toBe("SIGKILL");

    const deps = makeDeps(root);
    expect(deps.store.get(taskId)?.status).toBe("running"); // the killed process left it mid-flight
    const cp = JSON.parse(deps.store.get(taskId)!.checkpoint!) as { completedNodeIds: string[]; nextNodeIds: string[] };
    expect(cp.completedNodeIds).toContain("investigate");
    expect(cp.nextNodeIds).toEqual(["implement"]);

    const o = new Orchestrator(deps);
    const resumed = await o.advance(taskId);
    expect(resumed.status).toBe("awaiting_publish_approval");
    expect(count("tirion", "investigation-agent")).toBe(1); // completed before the crash: not re-run
    expect(count("tirion", "developer-agent")).toBe(2); // the in-flight step ran again, once

    o.decide(taskId, PUBLISH_GATE, true, "ship it", "tester");
    // Publish twice, as a crash between push and PR bookkeeping would: the second call must reuse the first.
    const art = deps.store.artifacts(taskId);
    const p = art.prepare!.value as Prepared;
    const review = art.review!.value as Review;
    const fakeGit = { ...deps.github, gitToken: "t0ken-for-test" } as typeof deps.github;
    await git(p.workspace.path, ["remote", "set-url", "origin", join(root, "origin.git")]);
    const a = await publish({ github: fakeGit, store: deps.store }, p, review);
    const b = await publish({ github: fakeGit, store: deps.store }, p, review);
    expect(b.reused).toBe(true);
    expect(count("pr")).toBe(1); // no duplicate pull request
    expect(await git(join(root, "origin.git"), ["rev-parse", "nightcrew/issue-3"])).toBe(a.pushedSha);
    deps.store.close();
  }, 90_000);

  it("falls back to 'failed' on empty failure reason (#2)", async () => {
    const root = mkdtempSync(join(tmpdir(), "nc-empty-reason-"));
    const deps = makeDeps(root);
    deps.store.enqueue({ repo: REPO, issueNumber: 99, title: "t", priority: 50 });
    const task = deps.store.get(`${REPO}#99`)!;
    const o = new Orchestrator(deps);
    const classify = (o as unknown as { classify: (t: unknown, r: unknown, c: boolean) => { status: string; reason?: string } }).classify.bind(o);

    expect(classify(task, { status: "failed", statusReason: undefined, steps: [] }, false).reason).toBe("failed");
    expect(classify(task, { status: "failed", statusReason: "  ", steps: [{ status: "succeeded" }] }, false).reason).toBe("failed");
    deps.store.close();
  });
});
