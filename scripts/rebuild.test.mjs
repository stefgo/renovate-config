import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { LIMIT, rebuild, summary } from "./rebuild.mjs";

const run = (id, conclusion) => ({ id, status: conclusion ? "completed" : "in_progress", conclusion, html_url: `https://example.org/${id}` });

// first: what the started run (1) ends as, starter: the job that starts the
// build, build: what the build (2) ends as. "" never ends.
function fake({ first = "success", starter = "success", job = "Start the build", build = "success", appears = 0, flaky } = {}) {
    let time = 0;
    const calls = [];
    const api = async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === "POST") return { workflow_run_id: 1 };
        if (flaky && calls.length === 2) throw new Error("GET: 502");
        if (path.endsWith("/actions/runs/1")) return run(1, first);
        if (path.endsWith("/actions/runs/2")) return run(2, build);
        if (path.includes("/runs/1/jobs")) return { jobs: [{ name: job, conclusion: starter, started_at: "2026-12-27T10:15:30Z" }] };
        if (path.includes("/workflows/build.yml/runs?")) return { workflow_runs: time >= appears ? [run(3), run(2)] : [] };
        throw new Error(`unexpected ${method} ${path}`);
    };
    const clock = { now: () => time, sleep: async (seconds) => void (time += seconds) };
    return { api, calls, clock };
}
const ends = async (repo, options) => {
    const { api, clock } = fake(options);
    return (await rebuild(api, repo, clock)).map(({ workflow, conclusion }) => `${workflow}: ${conclusion}`);
};

describe("rebuild", () => {
    it("starts the build on main and takes over how it ends", async () => {
        const { api, calls, clock } = fake();
        await rebuild(api, "stefgo/keepalived", clock);
        assert.deepEqual(calls[0], {
            method: "POST",
            path: "/repos/stefgo/keepalived/actions/workflows/build.yml/dispatches",
            body: { ref: "main", return_run_details: true },
        });
        assert.deepEqual(await ends("stefgo/keepalived"), ["build.yml: success"]);
        assert.deepEqual(await ends("stefgo/keepalived", { first: "failure" }), ["build.yml: failure"]);
    });

    it("waits for the build the check for updates started", async () => {
        assert.deepEqual(await ends("stefgo/samba-ad", { appears: 30 }), ["rebuild.yml: success", "build.yml: success"]);
        assert.deepEqual(await ends("stefgo/samba-ad", { build: "failure" }), ["rebuild.yml: success", "build.yml: failure"]);
    });

    it("is done when there are no updates, or the check itself failed", async () => {
        assert.deepEqual(await ends("stefgo/samba-ad", { starter: "skipped" }), ["rebuild.yml: success"]);
        assert.deepEqual(await ends("stefgo/samba-ad", { first: "failure" }), ["rebuild.yml: failure"]);
    });

    it("does not take a renamed job for no updates", async () => {
        await assert.rejects(ends("stefgo/samba-ad", { job: "Build" }), /has no job "Start the build"/);
    });

    it("gives up after the limit, and asks again after a failed request", async () => {
        assert.deepEqual(await ends("stefgo/keepalived", { first: "" }), ["build.yml: not ended"]);
        assert.deepEqual(await ends("stefgo/samba-ad", { appears: LIMIT + 1 }), ["rebuild.yml: success", "build.yml: not ended"]);
        assert.deepEqual(await ends("stefgo/keepalived", { flaky: true }), ["build.yml: success"]);
    });

    it("knows only its targets", async () => {
        await assert.rejects(ends("stefgo/example"), /not in TARGETS/);
    });

    it("links the runs", () => {
        assert.match(summary("stefgo/keepalived", [{ workflow: "build.yml", url: "https://example.org/1", conclusion: "success" }]), /^- \[build\.yml\]\(https:\/\/example\.org\/1\): success$/m);
    });
});
