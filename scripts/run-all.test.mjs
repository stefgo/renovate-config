import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { retrying, runAll, starter, state, summary } from "./run-all.mjs";

const BOT = "stefgo-renovate[bot]";
const REPO = "stefgo/example";

const run = (conclusion) => ({ name: "Test", status: conclusion ? "completed" : "in_progress", conclusion: conclusion ?? null });
const stability = (value) => ({ context: "renovate/stability-days", state: value });

function fakeClock() {
    let time = 0;
    return { now: () => time, sleep: async (seconds) => { time += seconds; }, pass: (seconds) => { time += seconds; } };
}

// A repository with pull requests, and Renovate: open shows them, merge takes one
// that is green and rebuilds the others, promote moves main. The checks of a
// commit appear 30 seconds after it and need another 30.
function world({ pulls = [], results = {}, apart = false } = {}) {
    const clock = fakeClock();
    const born = {};
    const steps = [];
    let open = [];
    let builds = 0;
    let dev = "dev-0";
    let main = "dev-0";

    const age = (sha) => clock.now() - (born[sha] ??= clock.now());
    const api = async (method, path) => {
        if (path.includes("/pulls?")) return open.map(({ number, sha, user = BOT }) => ({ number, user: { login: user }, head: { sha } }));
        if (path.includes("/git/ref/")) return { object: { sha: dev } };
        if (path.includes("/compare/")) {
            const commits = dev === main ? [] : [{ sha: dev, author: { login: BOT }, commit: { message: "x", verification: { verified: true } } }];
            return { ahead_by: commits.length, behind_by: apart ? 1 : 0, commits };
        }
        const sha = /commits\/([^/]+)/.exec(path)[1];
        const pull = open.find((item) => item.sha === sha);
        if (path.includes("/status")) return { statuses: pull?.stability ? [stability(pull.stability)] : [] };
        if (pull?.unchecked || age(sha) < 30) return { check_runs: [] };
        if (pull?.endless || age(sha) < 60) return { check_runs: [run()] };
        return { check_runs: [run(pull?.red ? "failure" : "success")] };
    };
    const start = async (name) => {
        clock.pass(60);
        steps.push(name);
        const result = results[name]?.shift() ?? "success";
        if (result !== "success") return { result, url: "u" };
        if (name === "open") open = pulls;
        const merged = name === "merge" && open.find((pull) => !pull.red && !pull.byHand && age(pull.sha) >= 60);
        if (merged) {
            builds += 1;
            dev = `dev-${builds}`;
            open = open.filter((pull) => pull !== merged).map((pull) => (pull.red || pull.byHand ? pull : { ...pull, sha: `${pull.number}-${builds}` }));
        }
        if (name === "promote" && apart) {
            apart = false;
            dev = "dev-merged";
        } else if (name === "promote") main = dev;
        return { result, url: "u" };
    };
    const report = { steps: [], rounds: 0, open: [] };
    const go = (options) => runAll({ api, repo: REPO, bot: BOT, base: "dev", promotes: true, start, report, clock, ...options });
    return { go, steps, report, clock };
}

const pull = (number, more) => ({ number, sha: `${number}-0`, ...more });

describe("state", () => {
    const of = (runs, statuses = []) =>
        state(async (method, path) => (path.includes("/check-runs") ? { check_runs: runs } : { statuses }), REPO, "a");

    it("tells red, pending, green and none apart", async () => {
        assert.equal(await of([run("success"), run("failure")]), "red");
        assert.equal(await of([run("success"), run()]), "pending");
        assert.equal(await of([run("success")]), "green");
        assert.equal(await of([]), "none");
    });

    it("does not take the release age for a check", async () => {
        assert.equal(await of([run("success")], [stability("pending")]), "held");
        assert.equal(await of([run()], [stability("pending")]), "pending");
        assert.equal(await of([], [stability("success")]), "none");
        assert.equal(await of([run("success")], [stability("success")]), "green");
    });
});

describe("runAll", () => {
    it("promotes once more when the first time only merged main into dev", async () => {
        const { go, steps, report } = world({ pulls: [pull(1)], apart: true });
        await go();
        assert.deepEqual(steps, ["open", "merge", "promote", "promote"]);
        assert.equal(report.main.action, "none");
    });

    it("merges every green pull request, round by round, then promotes", async () => {
        const { go, steps, report } = world({ pulls: [pull(1), pull(2), pull(3)] });
        await go();
        assert.deepEqual(steps, ["open", "merge", "merge", "merge", "promote"]);
        assert.deepEqual(report.open, []);
        assert.equal(report.main.action, "none");
    });

    it("leaves a red pull request and one merged by hand, and still promotes", async () => {
        const { go, steps, report } = world({ pulls: [pull(1, { red: true }), pull(11, { byHand: true }), pull(2)] });
        await go();
        assert.deepEqual(steps, ["open", "merge", "merge", "promote"]);
        assert.deepEqual(report.open, [1, 11]);
    });

    it("promotes when there is nothing to merge", async () => {
        const { go, steps } = world();
        await go();
        assert.deepEqual(steps, ["open", "promote"]);
    });

    it("does not wait for the release age", async () => {
        const { go, steps, clock } = world({ pulls: [pull(1, { stability: "pending" })] });
        await go();
        assert.deepEqual(steps, ["open", "promote"]);
        assert.ok(clock.now() < 600);
    });

    it("waits for checks that have not started although the release age is reached", async () => {
        const { go, steps } = world({ pulls: [pull(1, { stability: "success" })] });
        await go();
        assert.deepEqual(steps, ["open", "merge", "promote"]);
    });

    it("goes on without a pull request that nothing checks", async () => {
        const { go, steps } = world({ pulls: [pull(1, { unchecked: true })] });
        await go();
        assert.deepEqual(steps, ["open", "promote"]);
    });

    it("stops at the time limit and does not promote", async () => {
        const { go, steps } = world({ pulls: [pull(1, { endless: true })] });
        await assert.rejects(go(), /50 minutes/);
        assert.deepEqual(steps, ["open"]);
    });

    it("stops after 12 rounds and does not promote", async () => {
        const { go, steps, report } = world({ pulls: Array.from({ length: 14 }, (_, i) => pull(i + 1)) });
        await assert.rejects(go(), /12 rounds/);
        assert.equal(report.rounds, 12);
        assert.ok(!steps.includes("promote"));
    });

    it("starts a step again that was replaced in the queue, but not for ever", async () => {
        const twice = world({ results: { open: ["replaced", "replaced"] } });
        await twice.go();
        assert.deepEqual(twice.steps, ["open", "open", "open", "promote"]);

        const always = world({ results: { open: ["replaced", "replaced", "replaced"] } });
        await assert.rejects(always.go(), /open ended as replaced/);
    });

    it("stops when a step fails or is cancelled", async () => {
        for (const result of ["failure", "cancelled"]) {
            const { go, steps } = world({ pulls: [pull(1)], results: { merge: [result] } });
            await assert.rejects(go(), new RegExp(`merge ended as ${result}`));
            assert.deepEqual(steps, ["open", "merge"]);
        }
    });

    it("leaves the pull requests of others alone", async () => {
        const { go, steps, report } = world({ pulls: [pull(1, { user: "stefgo" })] });
        await go();
        assert.deepEqual(steps, ["open", "promote"]);
        assert.deepEqual(report.open, []);
    });

    it("does not promote a repository without dev", async () => {
        const { go, steps, report } = world({ pulls: [pull(1)] });
        await go({ promotes: false });
        assert.deepEqual(steps, ["open", "merge"]);
        assert.equal(report.main, undefined);
    });
});

describe("starter", () => {
    const started = async (runs, jobs) => {
        const calls = [];
        const api = async (method, path, body) => {
            calls.push({ method, path, body });
            if (method === "POST") return { workflow_run_id: 7, html_url: "u" };
            return path.endsWith("/jobs") ? { total_count: jobs } : runs.shift();
        };
        const start = starter({ api, workflowRepo: "o/w", ref: "main", inputs: { repository: REPO }, clock: fakeClock() });
        return { calls, outcome: await start("open", () => {}) };
    };

    it("starts the step for the repository and waits for its end", async () => {
        const { calls, outcome } = await started([{ status: "queued" }, { status: "in_progress" }, { status: "completed", conclusion: "success" }]);
        assert.deepEqual(outcome, { result: "success", url: "u" });
        assert.deepEqual(calls[0].body, { ref: "main", inputs: { repository: REPO, step: "open" }, return_run_details: true });
        assert.equal(calls[0].path, "/repos/o/w/actions/workflows/renovate.yml/dispatches");
        assert.equal(calls.length, 4);
    });

    it("tells a run replaced in the queue from one a person cancelled", async () => {
        const end = () => [{ status: "completed", conclusion: "cancelled" }];
        assert.equal((await started(end(), 0)).outcome.result, "replaced");
        assert.equal((await started(end(), 2)).outcome.result, "cancelled");
    });
});

describe("retrying", () => {
    const failing = (times) => {
        let calls = 0;
        return { api: async () => { calls += 1; if (calls <= times) throw new Error("502"); return "ok"; }, calls: () => calls };
    };

    it("reads again after an error, up to three times", async () => {
        assert.equal(await retrying(failing(2).api, fakeClock())("GET", "/x"), "ok");
        await assert.rejects(retrying(failing(3).api, fakeClock())("GET", "/x"), /502/);
    });

    it("never starts a step twice", async () => {
        const once = failing(1);
        await assert.rejects(retrying(once.api, fakeClock())("POST", "/x"), /502/);
        assert.equal(once.calls(), 1);
    });
});

describe("summary", () => {
    const report = (main) => ({ steps: [{ name: "open", result: "success", url: "https://x" }], rounds: 2, open: [11], main });

    it("links the steps and names what stays open", () => {
        const text = summary(REPO, report({ action: "none", reason: "" }), false);
        assert.match(text, /\| \[open\]\(https:\/\/x\) \| success \|/);
        assert.match(text, /\[#11\]\(https:\/\/github\.com\/stefgo\/example\/pull\/11\)/);
        assert.match(text, /main is at dev/);
    });

    it("says why main was not moved", () => {
        assert.match(summary(REPO, report({ action: "hold", reason: "red: Test" }), false), /held \(red: Test\)/);
        assert.match(summary(REPO, report({ action: "promote", reason: "1" }), true), /would be moved/);
        assert.match(summary(REPO, report(), false, "time"), /\*\*Stopped:\*\* time/);
    });
});

describe("the command", () => {
    it("refuses to work on every repository", () => {
        const env = { ...process.env, RUN_ALL_TOKEN: "x", RUN_ALL_DISPATCH_TOKEN: "x", RUN_ALL_BOT: BOT, RUN_ALL_REPOSITORY: "all" };
        const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("./run-all.mjs", import.meta.url))], { env, encoding: "utf8" });
        assert.equal(status, 1);
        assert.match(stderr, /single repository/);
    });
});
