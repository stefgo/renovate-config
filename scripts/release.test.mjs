import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { decide, finished, handwritten, isFix, nextReleaseDay, nextVersion, release, releaseAll, summary, weekday } from "./release.mjs";

const BOT = "stefgo-renovate[bot]";
const REPO = "stefgo/example";
const NOTES_TEXT = "<!--\nWrite below.\n-->\n\n### Dependency updates\n\n- `fastify` 5.6.1 → 5.7.0\n";

let counter = 0;
const commit = (message = "fix(deps): update dependency fastify to v5.7.0 (#12)", { login = BOT, verified = true } = {}) => ({
    sha: String(++counter).padStart(40, "c"),
    author: login && { login },
    commit: { message, verification: { verified } },
});
const run = (conclusion, name = "Tests") => ({ name, status: "completed", conclusion });

const notFound = (path) => new Error(`GET ${path}: 404 {"message":"Not Found"}`);

// A project as the API shows it: released as v1.4.2, one green fix(deps) of the
// bot on main since, a dev no further than main, notes written, no release running.
function fakeApi(state = {}) {
    const {
        tag = "v1.4.2",
        commits = [commit()],
        ahead = commits.length,
        runs = [run("success")],
        devAhead = 0,
        noDev = false,
        notes = NOTES_TEXT,
        releaseRuns = [{ id: 1, status: "completed", conclusion: "success" }],
        fail,
    } = state;
    const calls = [];
    const api = async (method, path, body) => {
        calls.push({ method, path, body });
        if (fail && path.startsWith(`/repos/${fail}/`)) throw new Error("GET: 500 | boom");
        if (method === "POST") return { workflow_run_id: 7 };
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
        const slice = (items) => (page === 1 ? items : []);
        if (path.endsWith("/releases/latest")) {
            if (!tag) throw notFound(path);
            return { tag_name: tag, html_url: `https://github.com/${REPO}/releases/tag/${tag}` };
        }
        if (path.includes(`/compare/main...dev`)) {
            if (noDev) throw notFound(path);
            return { ahead_by: devAhead, behind_by: 0, commits: [] };
        }
        if (path.includes("/compare/")) return { ahead_by: ahead, commits: commits.slice((page - 1) * 100, page * 100) };
        if (path.includes("/check-runs")) return { check_runs: slice(runs) };
        if (path.includes("/status")) return { statuses: [] };
        if (path.includes("/contents/.release/next.md")) {
            if (notes === null) throw notFound(path);
            return { content: Buffer.from(notes).toString("base64") };
        }
        if (path.includes("/actions/workflows/release.yml/runs")) {
            if (releaseRuns === null) throw notFound(path);
            return { workflow_runs: releaseRuns };
        }
        throw new Error(`unexpected ${method} ${path}`);
    };
    return { api, calls, dispatches: () => calls.filter(({ method }) => method === "POST") };
}

const decision = (state, options) => decide(fakeApi(state).api, REPO, BOT, options);

async function held(state, pattern) {
    const { action, reason } = await decision(state);
    assert.equal(action, "hold");
    assert.match(reason, pattern);
}

describe("helpers", () => {
    it("knows a fix of a dependency by its subject", () => {
        assert.ok(isFix("fix(deps): update dependency fastify to v5.7.0 (#12)"));
        assert.ok(isFix("fix(deps)!: update node"));
        assert.ok(!isFix("chore(deps): update dependency vite"));
        assert.ok(!isFix("fix: a bug"));
    });

    it("predicts the next patch version", () => {
        assert.equal(nextVersion("v1.4.2"), "v1.4.3");
        assert.equal(nextVersion("0.11.9"), "0.11.10");
        assert.equal(nextVersion("v2.0.0-beta.1"), undefined);
    });

    it("reads the hand-written part without the comments", () => {
        assert.equal(handwritten("<!--\nonly a comment\n-->\n\n"), "");
        assert.match(handwritten(NOTES_TEXT), /^### Dependency updates/);
        assert.equal(handwritten(undefined), "");
    });

    it("counts the day in Berlin, not in UTC", () => {
        assert.equal(weekday(Date.parse("2026-12-16T23:30:00Z")), "Thursday");
        assert.equal(weekday(Date.parse("2026-12-16T22:30:00Z")), "Wednesday");
    });

    it("names the next release day, today included", () => {
        assert.equal(nextReleaseDay(Date.parse("2026-12-13T12:00:00Z")), "Thu 17.12.");
        assert.equal(nextReleaseDay(Date.parse("2026-12-17T08:00:00Z")), "Thu 17.12.");
        assert.equal(nextReleaseDay(Date.parse("2026-12-18T08:00:00Z")), "Thu 24.12.");
    });
});

describe("decide", () => {
    it("finds the maintainer's commit behind the first hundred", async () => {
        const commits = [...Array.from({ length: 100 }, () => commit()), commit("feat: Mine", { login: "stefgo" })];
        const { foreign, fixes, reason } = await decision({ commits });
        assert.deepEqual([foreign, fixes], [true, 100]);
        assert.match(reason, /^1 commit\(s\) not from .* "feat: Mine"$/);
    });

    it("releases green fixes of the bot", async () => {
        const result = await decision();
        assert.equal(result.action, "release");
        assert.equal(result.next, "v1.4.3");
        assert.equal(result.fixes, 1);
        assert.match(result.reason, /1 fix\(deps\) since v1\.4\.2/);
    });

    it("holds a project that was never released", async () => {
        await held({ tag: null }, /no release yet/);
    });

    it("has nothing to do without a fix since the tag", async () => {
        const quiet = await decision({ commits: [] });
        assert.deepEqual([quiet.action, quiet.reason], ["none", "up to date"]);
        const chores = await decision({ commits: [commit("chore(deps): update vite"), commit("ci(deps): update checkout")] });
        assert.equal(chores.action, "none");
        assert.match(chores.reason, /nothing to release since v1\.4\.2/);
    });

    it("holds when not every commit could be read", async () => {
        await held({ ahead: 101 }, /not all of the 101 commits since v1\.4\.2 could be read/);
    });

    it("holds work of the maintainer and says it is theirs", async () => {
        const commits = [commit(), commit("feat(client): Listen on one address", { login: "stefgo" })];
        const result = await decision({ commits });
        assert.equal(result.action, "hold");
        assert.equal(result.foreign, true);
        assert.match(result.reason, /1 commit\(s\) not from stefgo-renovate\[bot\], first \w{7} "feat\(client\): Listen on one address"/);
    });

    it("holds a commit of the bot's name that GitHub did not sign", async () => {
        await held({ commits: [commit(undefined, { verified: false })] }, /not from/);
    });

    it("holds red, running and unchecked heads", async () => {
        await held({ runs: [run("failure", "Lint")] }, /red: Lint/);
        await held({ runs: [{ name: "Tests", status: "in_progress" }] }, /still running: Tests/);
        await held({ runs: [] }, /no check has run/);
    });

    it("holds while dev is ahead of main, and does not mind a project without dev", async () => {
        await held({ devAhead: 2 }, /dev has 2 commit\(s\) that main does not have/);
        assert.equal((await decision({ noDev: true })).action, "release");
    });

    it("holds when the release would be refused for its notes", async () => {
        await held({ notes: "<!-- nothing -->\n" }, /next\.md is empty/);
        await held({ notes: null }, /next\.md is empty/);
    });

    it("holds without a release workflow and while a release runs", async () => {
        await held({ releaseRuns: null }, /no \.github\/workflows\/release\.yml/);
        await held({ releaseRuns: [{ id: 2, status: "in_progress" }] }, /a release is running/);
    });

    it("leaves the running release out when the runs cannot be read", async () => {
        const { api, calls } = fakeApi({ releaseRuns: [{ id: 2, status: "in_progress" }] });
        assert.equal((await decide(api, REPO, BOT, { runs: false })).action, "release");
        assert.ok(!calls.some(({ path }) => path.includes("/actions/")));
    });
});

describe("release", () => {
    it("starts release.yml on main with bump patch", async () => {
        const { api, dispatches } = fakeApi();
        await release(api, REPO, BOT, false);
        assert.deepEqual(dispatches(), [
            {
                method: "POST",
                path: `/repos/${REPO}/actions/workflows/release.yml/dispatches`,
                body: { ref: "main", inputs: { dry_run: "false", bump: "patch" }, return_run_details: true },
            },
        ]);
    });

    it("starts nothing in a dry run or when held", async () => {
        const dry = fakeApi();
        await release(dry.api, REPO, BOT, true);
        assert.deepEqual(dry.dispatches(), []);
        const held = fakeApi({ devAhead: 1 });
        await release(held.api, REPO, BOT, false);
        assert.deepEqual(held.dispatches(), []);
    });
});

describe("finished", () => {
    const wait = async (answers, results = [{ repo: REPO, action: "release", next: "v1.4.3", reason: "x", run: 7 }]) => {
        let time = 0;
        const paths = [];
        const api = async (method, path) => {
            paths.push(path);
            const answer = answers.length > 1 ? answers.shift() : answers[0];
            if (answer instanceof Error) throw answer;
            return answer;
        };
        await finished(api, results, { now: () => time, sleep: async (seconds) => { time += seconds; } });
        return { results, paths, time };
    };
    const running = { status: "in_progress" };

    it("waits for the end, over an answer that went wrong, and says how it ended", async () => {
        const { results, paths, time } = await wait([running, new Error("502"), { status: "completed", conclusion: "failure" }]);
        assert.deepEqual(paths, Array(3).fill(`/repos/${REPO}/actions/runs/7`));
        assert.equal(time, 40);
        assert.match(summary(results, false), /started v1\.4\.3: failure \|/);
    });

    it("gives up after half an hour, for all of them together", async () => {
        const { results, time } = await wait([running], [{ repo: REPO, run: 7 }, { repo: "stefgo/other", run: 8 }]);
        assert.equal(time, 1800);
        assert.deepEqual(results.map(({ ended }) => ended), ["not ended", "not ended"]);
    });

    it("does not wait where nothing was started", async () => {
        assert.deepEqual((await wait([running], [{ repo: REPO, action: "hold" }])).paths, []);
    });
});

describe("releaseAll and summary", () => {
    it("goes on after a project that fails", async () => {
        const { api } = fakeApi({ fail: "stefgo/broken" });
        const results = await releaseAll(api, ["stefgo/broken", REPO], BOT, true);
        assert.equal(results[0].action, "error");
        assert.equal(results[1].action, "release");
    });

    it("says what was started and why the rest was not", () => {
        const text = summary(
            [
                { repo: REPO, action: "release", next: "v1.4.3", reason: "1 fix(deps) since v1.4.2" },
                { repo: "stefgo/other", action: "hold", reason: 'a "feat|x"' },
            ],
            false,
        );
        assert.match(text, /^## Releases\n/);
        assert.match(text, /\| stefgo\/example \| started v1\.4\.3 \| 1 fix\(deps\) since v1\.4\.2 \|/);
        assert.match(text, /\| stefgo\/other \| held \| a "feat\\\|x" \|/);
        assert.match(summary([], true), /^## Releases \(dry run\)\n\nThe chosen repository is not released automatically\./);
    });
});
