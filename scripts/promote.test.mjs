import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { compared, decide, promote, promoteAll, selected, summary } from "./promote.mjs";

const BOT = "stefgo-renovate[bot]";
const REPO = "stefgo/example";
const SHA = "a".repeat(40);

const commit = (login = BOT, { verified = true, message = "chore(deps): update vite" } = {}) => ({
    sha: "b".repeat(40),
    author: login && { login },
    commit: { message, verification: { verified } },
});
const run = (conclusion, name = "Lint") => ({ name, status: "completed", conclusion });

// A repository as the API shows it: one green Renovate commit ahead.
function fakeApi(state = {}) {
    const { commits = [commit()], behind = 0, ahead = commits.length, runs = [run("success")], statuses = [], fail, conflict } = state;
    const calls = [];
    const api = async (method, path, body) => {
        calls.push({ method, path, body });
        if (fail && path.startsWith(`/repos/${fail}/`)) throw new Error("GET: 404 Not | Found");
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
        const slice = (items) => items.slice((page - 1) * 100, page * 100);
        if (method === "PATCH") return {};
        if (path.endsWith("/merges")) {
            if (conflict) throw new Error(`POST ${path}: 409 {"message":"Merge conflict"}`);
            return {};
        }
        if (path.endsWith("/git/ref/heads/dev")) return { object: { sha: SHA } };
        if (path.includes("/compare/")) return { ahead_by: ahead, behind_by: behind, commits };
        if (path.includes("/check-runs")) return { check_runs: slice(runs) };
        if (path.includes("/status")) return { statuses: slice(statuses) };
        throw new Error(`unexpected ${method} ${path}`);
    };
    return { api, calls, patches: () => calls.filter(({ method }) => method === "PATCH") };
}

const decision = (state) => decide(fakeApi(state).api, REPO, BOT);

async function held(state, pattern) {
    const { action, reason } = await decision(state);
    assert.equal(action, "hold");
    assert.match(reason, pattern);
}

describe("compared", () => {
    // total commits in pages of 100; moved: how far head is from the second page on.
    const read = async (total, { moved = total, missing = 0 } = {}) => {
        const paths = [];
        const api = async (method, path) => {
            paths.push(path);
            const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? 1);
            const all = Array.from({ length: total - missing }, (_, index) => index);
            return { ahead_by: page === 1 ? total : moved, behind_by: 3, commits: all.slice((page - 1) * 100, page * 100) };
        };
        return { ...(await compared(api, REPO, "v1.0.0", "main")), paths };
    };

    it("reads every page, and no more than there are", async () => {
        for (const [total, requests] of [[0, 1], [100, 1], [101, 2], [250, 3]]) {
            const { ahead, behind, commits, complete, paths } = await read(total);
            assert.deepEqual([ahead, behind, complete, paths.length], [total, 3, true, requests]);
            assert.deepEqual(commits, Array.from({ length: total }, (_, index) => index));
        }
    });

    it("is not complete when a page falls short or head moves meanwhile", async () => {
        assert.equal((await read(250, { missing: 1 })).complete, false);
        assert.equal((await read(250, { moved: 251 })).complete, false);
    });
});

describe("decide", () => {
    it("promotes green commits of the bot", async () => {
        assert.deepEqual(await decision(), { action: "promote", sha: SHA, reason: "1 commit(s), up to aaaaaaa" });
    });

    it("does nothing when dev is not ahead, even if main is", async () => {
        assert.equal((await decision({ commits: [], behind: 2 })).action, "none");
    });

    it("merges main into dev when only the bot's commits are there, red or not", async () => {
        assert.equal((await decision({ behind: 1 })).action, "merge");
        assert.equal((await decision({ behind: 1, runs: [run("failure")] })).action, "merge");
    });

    it("leaves dev alone while someone works on it", () => held({ behind: 1, commits: [commit(), commit("stefgo")] }, /not from/));

    it("holds when a single commit is someone else's", () =>
        held({ commits: [commit(), commit("stefgo", { message: "feat: Half done\n\nbody" }), commit()] }, /1 commit\(s\) not from .* "feat: Half done"$/));

    it("holds a commit of an author GitHub does not know", () => held({ commits: [commit(null)] }, /not from/));

    it("holds a commit that only claims to be the bot's", () => held({ commits: [commit(BOT, { verified: false })] }, /not from/));

    it("holds when not every commit could be read", () => held({ ahead: 101 }, /not all of the 101 commits/));

    it("holds on a red check", () => held({ runs: [run("success"), run("failure", "Test")] }, /^red: Test$/));

    it("holds on a cancelled check", () => held({ runs: [run("success"), run("cancelled", "Build")] }, /^red: Build$/));

    it("holds while a check is running", () =>
        held({ runs: [run("success"), { name: "Build", status: "in_progress", conclusion: null }] }, /^still running: Build$/));

    it("sees a red check on the second page", () =>
        held({ runs: [...Array.from({ length: 100 }, () => run("success")), run("failure", "Last")] }, /^red: Last$/));

    it("holds on a red or pending commit status", async () => {
        await held({ statuses: [{ context: "ci/x", state: "error" }] }, /^red: ci\/x$/);
        await held({ statuses: [{ context: "ci/x", state: "pending" }] }, /^still running: ci\/x$/);
    });

    it("holds when nothing has checked the commit", async () => {
        await held({ runs: [] }, /no check/);
        await held({ runs: [run("skipped")] }, /no check/);
    });

    it("accepts a skipped check next to a successful one", async () => {
        assert.equal((await decision({ runs: [run("success"), run("skipped")] })).action, "promote");
    });
});

describe("promote", () => {
    it("moves main to the commit that was checked, without force", async () => {
        const fake = fakeApi();
        await promote(fake.api, REPO, BOT, false);
        assert.deepEqual(fake.patches(), [
            { method: "PATCH", path: `/repos/${REPO}/git/refs/heads/main`, body: { sha: SHA, force: false } },
        ]);
        assert.ok(fake.calls.some(({ path }) => path.includes(`/compare/main...${SHA}`)));
    });

    it("changes nothing in a dry run or when the repository is held", async () => {
        const dry = fakeApi();
        assert.equal((await promote(dry.api, REPO, BOT, true)).action, "promote");
        assert.equal(dry.patches().length, 0);

        const red = fakeApi({ runs: [run("failure")] });
        await promote(red.api, REPO, BOT, false);
        assert.equal(red.patches().length, 0);
    });
});

describe("main with commits of its own", () => {
    const merge = { method: "POST", path: `/repos/${REPO}/merges`, body: { base: "dev", head: "main", commit_message: "chore: Merge main into dev" } };
    const writes = ({ calls }) => calls.filter(({ method }) => method !== "GET");

    it("is merged into dev, and main is not moved in the same run", async () => {
        const fake = fakeApi({ behind: 1 });
        await promote(fake.api, REPO, BOT, false);
        assert.deepEqual(writes(fake), [merge]);
    });

    it("is left alone in a dry run", async () => {
        const fake = fakeApi({ behind: 1 });
        assert.match(summary([{ repo: REPO, ...(await promote(fake.api, REPO, BOT, true)) }], true), /would be merged into dev/);
        assert.deepEqual(writes(fake), []);
    });

    it("holds on a conflict, but another refusal is an error", async () => {
        const { action, reason } = await promote(fakeApi({ behind: 1, conflict: true }).api, REPO, BOT, false);
        assert.equal(action, "hold");
        assert.match(reason, /conflict/);
        const { api } = fakeApi({ behind: 1 });
        const refused = async (method, path) => {
            if (method === "POST") throw new Error("POST x: 403 no");
            return api(method, path);
        };
        await assert.rejects(promote(refused, REPO, BOT, false), /403/);
    });
});

describe("promoteAll", () => {
    it("goes on after a repository that fails", async () => {
        const fake = fakeApi({ fail: "stefgo/broken" });
        const results = await promoteAll(fake.api, ["stefgo/broken", REPO], BOT, false);
        assert.deepEqual(results.map(({ action }) => action), ["error", "promote"]);
        assert.equal(fake.patches().length, 1);
    });
});

describe("selected", () => {
    it("keeps every repository without a choice", () => {
        assert.deepEqual(selected([REPO, "stefgo/other"], ""), [REPO, "stefgo/other"]);
    });

    it("keeps the chosen one, or none if it is not promoted", () => {
        assert.deepEqual(selected([REPO, "stefgo/other"], REPO), [REPO]);
        assert.deepEqual(selected([REPO], "stefgo/card"), []);
    });
});

describe("summary", () => {
    it("says so when the chosen repository is not promoted", () => {
        const text = summary([], false);
        assert.match(text, /takes no updates on dev/);
        assert.doesNotMatch(text, /\|/);
    });

    it("says what happened and escapes the reason", () => {
        const text = summary([{ repo: REPO, action: "error", reason: "a | b\nc" }, { repo: REPO, action: "promote", reason: "x" }], false);
        assert.match(text, /\| error \| a \\\| b c \|/);
        assert.match(text, /\| moved \| x \|/);
    });

    it("marks a dry run", () => {
        const text = summary([{ repo: REPO, action: "promote", reason: "x" }], true);
        assert.match(text, /\(dry run\)/);
        assert.match(text, /would be moved/);
    });
});
