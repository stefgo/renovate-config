import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { apart, blocked, scanned,
    GREEN_DAYS,
    STALE_DAYS,
    TITLE,
    alerts,
    collect,
    disabled,
    needsYou,
    newItems,
    outside,
    plain,
    previousKeys,
    publish,
    pulls,
    releaseCell,
    releaseState,
    render,
    sections,
    state,
    tagLag,
} from "./overview.mjs";

const BOT = "stefgo-renovate[bot]";
const REPO = "stefgo/example";
const HOME = "stefgo/renovate-config";
const NOW = Date.parse("2026-12-12T12:00:00Z");
const daysAgo = (days) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();

const alert = (number, { severity = "medium", name = "minimatch", fix = "11.0.8", days = 1 } = {}) => ({
    number,
    html_url: `https://github.com/${REPO}/security/dependabot/${number}`,
    created_at: daysAgo(days),
    security_advisory: { severity },
    dependency: { package: { name } },
    security_vulnerability: { first_patched_version: fix && { identifier: fix } },
});
const pull = (number, { login = BOT, body = "🚦 **Automerge**: Enabled.", days = 1 } = {}) => ({
    number,
    title: `chore(deps): update ${number}`,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    user: { login },
    created_at: daysAgo(days),
    head: { sha: String(number).repeat(40).slice(0, 40) },
    body,
});
const run = (conclusion, name = "Tests", days = 0) => ({ name, status: "completed", conclusion, completed_at: daysAgo(days) });
const artifactProblem = { user: { login: BOT }, body: "### ⚠️ Artifact update problem\n\nRenovate failed to update an artifact related to this branch." };

const DASHBOARD_BODY = [
    "This issue lists Renovate updates.",
    "",
    "## Awaiting Schedule",
    "",
    " - [ ] <!-- unschedule-branch=renovate/a -->chore(deps): update a",
    " - [ ] <!-- unschedule-branch=renovate/b -->chore(deps): update b",
    "",
    "## ⚠️ Errored",
    "",
    " - [ ] <!-- retry-branch=renovate/c -->fix(deps): update c",
    " - [ ] <!-- create-all-rate-limited-prs -->🔐 **Create all rate-limited PRs at once** 🔐",
    "",
    "## Detected Dependencies",
    "",
    "<details><summary>npm</summary></details>",
    "",
    " - [ ] <!-- manual job -->Check this box to trigger a request for Renovate to run again on this repository",
].join("\n");

// A repository as the API shows it. runs: the check runs of every head.
function fakeApi(state = {}) {
    const { alertList = [], pullList = [], runs = [run("success")], statuses = [], issues = [], comments = [], disabled, fail, home = [], ahead = [], latest, releaseRuns, workflows = [] } = state;
    const calls = [];
    const api = async (method, path, body) => {
        calls.push({ method, path, body });
        if (fail && path.startsWith(`/repos/${fail}/`)) throw new Error("GET: 404 Not Found");
        if (method !== "GET") return { number: 9, node_id: "I_9", html_url: `https://github.com/${HOME}/issues/9` };
        // No release unless one is named.
        if (path.endsWith("/releases/latest")) {
            if (!latest) throw new Error(`GET ${path}: 404 {"message":"Not Found"}`);
            return { tag_name: latest, html_url: `https://github.com/${REPO}/releases/tag/${latest}` };
        }
        if (/\/actions\/workflows\?/.test(path)) return { workflows };
        if (path.includes("/actions/workflows/release.yml/runs")) return { workflow_runs: releaseRuns ?? [] };
        if (path.includes("/dependabot/alerts")) {
            if (disabled) throw new Error(`GET ${path}: 403 {"message":"Dependabot alerts are disabled for this repository."}`);
            return alertList;
        }
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
        const slice = (items) => (page === 1 ? items : []);
        if (/\/issues\/\d+\/comments/.test(path)) return slice(comments);
        if (path.includes("/check-runs")) return { check_runs: slice(runs) };
        if (path.includes("/status")) return { statuses: slice(statuses) };
        if (path.includes("/pulls?")) return slice(pullList);
        if (path.startsWith(`/repos/${HOME}/issues?`)) return slice(home);
        if (path === `/repos/${REPO}`) return { default_branch: "main" };
        if (path.includes("/compare/")) return { ahead_by: ahead.length, commits: ahead.map((message) => ({ commit: { message } })) };
        if (path.includes("/issues?")) return slice(issues);
        throw new Error(`unexpected ${method} ${path}`);
    };
    return { api, calls, writes: () => calls.filter(({ method }) => method !== "GET") };
}

const dashboardIssue = { number: 3, user: { login: BOT }, title: "Dependency Dashboard", html_url: `https://github.com/${REPO}/issues/3`, body: DASHBOARD_BODY };

describe("sections", () => {
    it("counts the updates of each section and leaves out the rest", () => {
        assert.deepEqual(sections(DASHBOARD_BODY), [
            { heading: "Awaiting Schedule", count: 2 },
            { heading: "Errored", count: 1 },
        ]);
    });
});

describe("alerts", () => {
    it("counts by severity and keeps what an item needs", async () => {
        const { api } = fakeApi({ alertList: [alert(1, { severity: "high", days: 9 }), alert(2, { fix: null })] });
        const found = await alerts(api, REPO, NOW);
        assert.deepEqual(found.counts, { critical: 0, high: 1, medium: 1, low: 0 });
        assert.deepEqual(
            found.open.map(({ number, days, fix }) => ({ number, days, fix })),
            [
                { number: 1, days: 9, fix: "11.0.8" },
                { number: 2, days: 1, fix: null },
            ],
        );
    });

    it("says when the alerts are off", async () => {
        assert.deepEqual(await alerts(fakeApi({ disabled: true }).api, REPO, NOW), { disabled: true });
    });
});

describe("state", () => {
    it("is red, running or green by the checks", async () => {
        assert.equal(await state(fakeApi({ runs: [run("success"), run("failure", "Lint")] }).api, REPO, "a"), "red");
        assert.equal(await state(fakeApi({ runs: [{ name: "Tests", status: "in_progress" }] }).api, REPO, "a"), "running");
        assert.equal(await state(fakeApi().api, REPO, "a"), "green");
    });

    it("is none when only Renovate's own status is there", async () => {
        const statuses = [{ context: "renovate/stability-days", state: "success" }];
        assert.equal(await state(fakeApi({ runs: [], statuses }).api, REPO, "a"), "none");
    });
});

describe("pulls", () => {
    it("takes only the bot's and tells the ones merged by hand", async () => {
        const pullList = [pull(1), pull(2, { body: "🚦 **Automerge**: Disabled by config." }), pull(3, { login: "stefgo" })];
        const found = await pulls(fakeApi({ pullList }).api, REPO, BOT, NOW);
        assert.deepEqual(
            found.map(({ number, manual, state: s }) => ({ number, manual, state: s })),
            [
                { number: 1, manual: false, state: "green" },
                { number: 2, manual: true, state: "green" },
            ],
        );
    });
});

describe("a pull request Renovate does not merge", () => {
    const reason = async (options, setup) => (await pulls(fakeApi({ pullList: [pull(1, options)], ...setup }).api, REPO, BOT, NOW))[0].stuck;

    it("is reported at once when Renovate cannot build the lock file", async () => {
        assert.match(await reason({}, { comments: [artifactProblem] }), /cannot update a file/);
        // Someone else quoting it is no failure.
        assert.equal(await reason({}, { comments: [{ ...artifactProblem, user: { login: "stefgo" } }] }), undefined);
    });

    it("is reported when it is green on the same commit for three days", async () => {
        assert.match(await reason({ days: 5 }, { runs: [run("success", "Tests", GREEN_DAYS)] }), /green for 3 days/);
        // The last check to end counts.
        assert.equal(await reason({ days: 5 }, { runs: [run("success", "Tests", GREEN_DAYS), run("success", "Lint", 2)] }), undefined);
    });

    it("is reported when it is open for a week, however young the commit", async () => {
        assert.match(await reason({ days: STALE_DAYS }), /open for 7 days/);
        assert.equal(await reason({ days: STALE_DAYS - 1 }), undefined);
    });

    it("is no news when it is merged by hand, unless the lock file fails", async () => {
        const body = "🚦 **Automerge**: Disabled by config.";
        const found = async (setup) => (await pulls(fakeApi({ pullList: [pull(1, { body, days: 9 })], ...setup }).api, REPO, BOT, NOW))[0];
        const waiting = await found({});
        assert.deepEqual([waiting.manual, waiting.stuck], [true, undefined]);
        const failing = await found({ comments: [artifactProblem] });
        assert.equal(failing.manual, false);
        assert.match(failing.stuck, /cannot update a file/);
    });

    it("is left to the red or missing checks", async () => {
        assert.equal(await reason({ days: 9 }, { runs: [run("failure")] }), undefined);
        assert.equal(await reason({ days: 9 }, { runs: [] }), undefined);
    });
});

describe("an issue or a pull request of someone else", () => {
    // The issues endpoint marks a pull request and leaves an issue unmarked.
    const listed = (number, options) => ({ ...pull(number, options), pull_request: {} });
    const issues = [listed(1), pull(2, { login: "stefgo" }), listed(3, { login: "guest" }), { ...listed(4, { login: "guest" }), draft: true }, listed(5, { login: "dependabot[bot]" }), { ...pull(6), user: null }, dashboardIssue];

    it("is neither the bot's nor the maintainer's, and no draft", async () => {
        const found = await outside(fakeApi({ issues }).api, REPO, BOT);
        assert.deepEqual(
            found.map(({ number, author, issue }) => [number, author, issue]),
            [
                [3, "guest", false],
                [5, "dependabot[bot]", false],
                [6, "ghost", true],
            ],
        );
    });

    it("needs you once each, and stays out of the bot's column", async () => {
        const results = await collect(fakeApi({ issues: [listed(3, { login: "guest" }), pull(4, { login: "guest" })] }).api, [REPO], BOT, NOW);
        const items = needsYou(results);
        assert.deepEqual(items.map((item) => item.keys), [[`outside:${REPO}#3`], [`outside:${REPO}#4`]]);
        assert.match(items[0].text, /: from guest, waits for your review$/);
        assert.match(items[1].text, /: issue from guest, waits for your answer$/);
        assert.deepEqual(results[0].pulls, []);
    });

    it("cannot mention, link, show an image or hide the rest", () => {
        const text = plain("<!-- @octocat\n[a](https://e.vil) ![i](x) WWW.e.vil `c` a\\b stefgo/x#1 | &lt;");
        assert.doesNotMatch(text, /[<>`[\]()!|\\\n]|@\w|:\/\/|www\.|#\d+(?![\d;])|&(?!#\d+;)/i);
        assert.equal(plain("Add European Portuguese translation"), "Add European Portuguese translation");
    });
});

describe("collect", () => {
    it("reads every repository, whatever becomes of the others", async () => {
        const { api } = fakeApi({ fail: "stefgo/broken", issues: [dashboardIssue] });
        const results = await collect(api, ["stefgo/broken", REPO], BOT, NOW);
        assert.match(results[0].error, /404/);
        assert.equal(results[1].dashboard.number, 3);
    });
});

describe("tagLag", () => {
    it("compares the tag with the default branch", async () => {
        const { api, calls } = fakeApi({ ahead: ["fix(deps): update undici\n\nbody", "ci: Bump checkout"] });
        assert.deepEqual(await tagLag(api, REPO, "v1"), {
            tag: "v1",
            branch: "main",
            ahead: 2,
            subjects: ["fix(deps): update undici", "ci: Bump checkout"],
        });
        assert.ok(calls.some(({ path }) => path === `/repos/${REPO}/compare/v1...main`));
    });

    it("is read only for the repositories that name a tag", async () => {
        const { api, calls } = fakeApi({ ahead: ["a"] });
        const [plain] = await collect(api, [REPO], BOT, NOW);
        assert.equal(plain.lag, undefined);
        assert.ok(!calls.some(({ path }) => path.includes("/compare/")));
        const [tagged] = await collect(api, [REPO], BOT, NOW, { [REPO]: "v1" });
        assert.equal(tagged.lag.ahead, 1);
    });
});

describe("main and dev apart", () => {
    const at = (date, login = BOT) => ({ author: { login }, commit: { committer: { date }, verification: { verified: true } } });
    const of = (dev, main) =>
        apart(async (method, path) => (path.endsWith("/main...dev") ? { ahead_by: dev.length, behind_by: main.length, commits: dev } : { commits: main }), REPO, BOT);

    it("counts from when both had a commit, however many follow", async () => {
        const dev = [at("2026-12-20T00:00:00Z"), at("2026-12-26T00:00:00Z")];
        assert.equal(await of(dev, [at("2026-12-24T00:00:00Z", "x"), at("2026-12-25T00:00:00Z", "x")]), "2026-12-24T00:00:00Z");
    });

    it("is none when one of them only follows, or the maintainer works on dev", async () => {
        assert.equal(await of([], [at("2026-12-24T00:00:00Z")]), undefined);
        assert.equal(await of([at("2026-12-24T00:00:00Z")], []), undefined);
        assert.equal(await of([at("2026-12-24T00:00:00Z", "stefgo")], [at("2026-12-24T00:00:00Z")]), undefined);
    });

    it("needs you from the second day on", () => {
        const of = (days) => needsYou([{ repo: REPO, alerts: { open: [] }, apart: days }]);
        assert.deepEqual([undefined, 0, 1].flatMap(of), []);
        const [item] = of(2);
        assert.deepEqual(item.keys, [`apart:${REPO}`]);
        assert.match(item.text, /git merge origin\/main/);
    });
});

describe("checks that hold the bot's updates", () => {
    const SHA = "d".repeat(40);
    const of = (reason, days = 0) => {
        const api = async (method, path) => {
            assert.equal(path, `/repos/${REPO}/commits/${SHA}`);
            return { commit: { committer: { date: daysAgo(days) } } };
        };
        return blocked(api, REPO, { reason, unchecked: SHA }, NOW);
    };
    const item = (result) => needsYou([{ repo: REPO, alerts: { open: [] }, ...result }]);

    it("count at once when red, and after a day without a result", async () => {
        assert.deepEqual(await of("red: Build"), { reason: "red: Build", sha: SHA });
        for (const reason of ["no check has run", "still running: Build"]) {
            assert.equal(await of(reason, 0.9), undefined);
            assert.deepEqual(await of(reason, 1), { reason, sha: SHA });
        }
    });

    it("do not count where something else holds the project", async () => {
        assert.equal(await blocked(undefined, REPO, { reason: "1 commit(s) not from the bot" }, NOW), undefined);
    });

    it("need you once per branch, with what to do", () => {
        const [dev, ...others] = item({ dev: { reason: "red: Build", sha: SHA } });
        assert.deepEqual([dev.keys, others], [[`blocked:${REPO}:dev`], []]);
        assert.match(dev.text, /\/commit\/d{40}\).*\(red: Build\), so no update reaches main.*re-run the failed job/);
        const [main] = item({ main: { reason: "red: Image", sha: SHA } });
        assert.deepEqual(main.keys, [`blocked:${REPO}:main`]);
        assert.match(main.text, /the runner releases nothing/);
        assert.match(item({ dev: { reason: "no check has run", sha: SHA } })[0].text, /\*Run workflow\* on dev/);
        assert.match(item({ dev: { reason: "still running: Build", sha: SHA } })[0].text, /Cancel the run that hangs/);
        assert.deepEqual(item({}), []);
    });

    // From GitHub's answers to the item: dev and main each one commit of the bot
    // ahead, or one of the maintainer.
    const project = async ({ login = BOT, conclusion = "failure", promoted = [REPO] } = {}) => {
        const commits = [{ sha: SHA, author: { login }, commit: { message: "fix(deps): update a", verification: { verified: true }, committer: { date: daysAgo(0) } } }];
        const { api } = fakeApi({ latest: "v1.0.0", runs: [run(conclusion, "Build")] });
        const answer = async (method, path) => {
            if (path.endsWith("/git/ref/heads/dev")) return { object: { sha: SHA } };
            if (path.includes("/compare/")) return { ahead_by: 1, behind_by: 0, commits };
            if (path.includes("/contents/")) return { content: "" };
            return api(method, path);
        };
        return collect(answer, [REPO], BOT, NOW, {}, { auto: [REPO], runsApi: answer }, promoted);
    };
    const keys = async (state) => needsYou(await project(state)).flatMap((entry) => entry.keys).filter((key) => key.startsWith("blocked:"));

    it("are found on dev and on main", async () => {
        assert.deepEqual(await keys(), [`blocked:${REPO}:dev`, `blocked:${REPO}:main`]);
        assert.deepEqual(await keys({ promoted: [] }), [`blocked:${REPO}:main`]);
        assert.deepEqual(await keys({ conclusion: "success" }), []);
        assert.deepEqual(await keys({ login: "stefgo" }), []);
    });

    it("show in the table", async () => {
        const body = render(await project(), [], { bot: BOT, now: NOW });
        assert.match(body, /dev held: red: Build \|/);
    });
});

describe("the released images", () => {
    const of = (images) => needsYou([{ repo: REPO, alerts: { open: [] }, release: { tag: "v1.0.0" }, images }]);
    const found = ["a", "b", "c", "d"].map((name) => ({ name, id: "CVE-1", severity: name === "d" ? "critical" : "high" }));

    it("need a release, once per tag", () => {
        const [item, ...others] = of({ gaps: found });
        assert.deepEqual([item.keys, others], [[`image:${REPO}:v1.0.0`], []]);
        assert.match(item.text, /image of v1\.0\.0 has 1 vulnerabilities \(critical\).* — a, b, c and 1 more\. Write a line/);
        assert.deepEqual(of({ gaps: [] }), []);
        assert.deepEqual(of(undefined), []);
    });

    it("are not taken for clean when the scan is missing", () => {
        const repos = [REPO, "stefgo/other"];
        const images = scanned("no-such-file.json", repos);
        const items = needsYou(repos.map((repo) => ({ repo, alerts: { open: [] }, images: images[repo] })));
        assert.deepEqual(items.map(({ keys }) => keys), [["image-scan"]]);
        assert.match(items[0].text, /example, other could not be scanned — there is no result/);
    });
});

describe("releaseState", () => {
    const releaseRun = (id, conclusion, login = BOT) => ({ id, status: "completed", conclusion, triggering_actor: { login }, html_url: `https://github.com/${REPO}/actions/runs/${id}` });

    it("counts what waits since the last release of a project released by hand", async () => {
        const { api } = fakeApi({ latest: "v1.0.0", ahead: ["fix(deps): update fastify (#3)", "chore(deps): update vite (#4)"] });
        assert.deepEqual(await releaseState(api, REPO, BOT, false), {
            auto: false,
            tag: "v1.0.0",
            url: `https://github.com/${REPO}/releases/tag/v1.0.0`,
            ahead: 2,
            fixes: 1,
        });
    });

    it("is empty for a project without a release", async () => {
        assert.deepEqual(await releaseState(fakeApi().api, REPO, BOT, false), { auto: false });
    });

    it("tells a failed release the runner started, until a newer one ends", async () => {
        const failing = fakeApi({ latest: "v1.0.0", releaseRuns: [releaseRun(7, "failure"), releaseRun(6, "success")] });
        const state1 = await releaseState(failing.api, REPO, BOT, true, failing.api);
        assert.equal(state1.action, "none");
        assert.deepEqual(state1.failed, { id: 7, url: `https://github.com/${REPO}/actions/runs/7` });
        assert.equal(state1.unreadable, false);

        const settled = fakeApi({ latest: "v1.0.0", releaseRuns: [releaseRun(8, "success", "stefgo"), releaseRun(7, "failure")] });
        assert.equal((await releaseState(settled.api, REPO, BOT, true, settled.api)).failed, undefined);

        const byHand = fakeApi({ latest: "v1.0.0", releaseRuns: [releaseRun(9, "failure", "stefgo")] });
        assert.equal((await releaseState(byHand.api, REPO, BOT, true, byHand.api)).failed, undefined);
    });

    it("says when the release runs cannot be read", async () => {
        const { api, calls } = fakeApi({ latest: "v1.0.0" });
        const found = await releaseState(api, REPO, BOT, true, undefined);
        assert.equal(found.unreadable, true);
        assert.ok(!calls.some(({ path }) => path.includes("/actions/")));
    });

    it("is collected for every repository", async () => {
        const { api } = fakeApi({ latest: "v2.1.0" });
        const [result] = await collect(api, [REPO], BOT, NOW, {}, { auto: [REPO], runsApi: api });
        assert.equal(result.release.tag, "v2.1.0");
        assert.equal(result.release.auto, true);
    });
});

describe("releaseCell", () => {
    const base = { tag: "v1.0.0", url: "https://r", ahead: 3, fixes: 2 };
    const compare = `[2 fix(deps)](https://github.com/${REPO}/compare/v1.0.0...main)`;
    const show = (release) => releaseCell(REPO, release, NOW);

    it("names a release by hand", () => {
        assert.equal(show(undefined), "no release");
        assert.equal(show({ auto: false }), "no release");
        assert.equal(show({ ...base, auto: false }), `[v1.0.0](https://r) · ${compare}, by hand`);
        assert.equal(show({ ...base, auto: false, fixes: 0 }), "[v1.0.0](https://r) · nothing to release");
        assert.equal(show({ ...base, auto: false, ahead: 0, fixes: 0 }), "[v1.0.0](https://r) · up to date");
    });

    it("names the day of a release the runner starts", () => {
        // NOW is Saturday 12.12.2026.
        assert.equal(show({ ...base, auto: true, action: "release", next: "v1.0.1" }), `[v1.0.0](https://r) · ${compare} → v1.0.1 on Thu 17.12.`);
    });

    it("gives the reason it is held, and a failed release", () => {
        const held = { ...base, auto: true, action: "hold", reason: "red: Lint", failed: { id: 7, url: "https://run" } };
        assert.equal(show(held), `[v1.0.0](https://r) · ${compare}, held: red: Lint · [last release failed](https://run)`);
        assert.equal(show({ ...base, auto: true, action: "none", ahead: 0, fixes: 0 }), "[v1.0.0](https://r) · up to date");
    });
});

describe("a workflow GitHub has disabled", () => {
    const workflows = [
        { name: "Tests", path: ".github/workflows/test.yml", state: "active" },
        { name: "Prune Registry", path: ".github/workflows/cleanup.yml", state: "disabled_inactivity" },
        { name: "Probe", path: ".github/workflows/probe.yml", state: "disabled_manually" },
    ];

    it("is told from one disabled by hand", async () => {
        assert.deepEqual(await disabled(fakeApi({ workflows }).api, REPO), [{ name: "Prune Registry", file: "cleanup.yml" }]);
    });

    it("needs you, in every repository", async () => {
        const { api } = fakeApi({ workflows });
        const [item, ...others] = needsYou(await collect(api, [REPO], BOT, NOW, {}, { runsApi: api }));
        assert.deepEqual(others, []);
        assert.deepEqual(item.keys, [`disabled:${REPO}:cleanup.yml`]);
        assert.match(item.text, /\/actions\/workflows\/cleanup\.yml\).*"Prune Registry".*Enable workflow/);
    });

    it("is not asked for without the Actions permission", async () => {
        const { api, calls } = fakeApi({ workflows });
        await collect(api, [REPO], BOT, NOW);
        assert.ok(!calls.some(({ path }) => path.includes("/actions/")));
    });
});

describe("needsYou", () => {
    const result = (overrides = {}) => ({
        repo: REPO,
        alerts: { counts: { critical: 0, high: 0, medium: 0, low: 0 }, open: [] },
        pulls: [],
        dashboard: undefined,
        ...overrides,
    });
    const keys = (results) => needsYou(results).flatMap((item) => item.keys);

    it("is empty when Renovate handles everything", () => {
        assert.deepEqual(needsYou([result({ pulls: [{ number: 1, title: "a", state: "green", manual: false }] })]), []);
    });

    it("lists red, unchecked and hand-merged pull requests", () => {
        const open = [
            { number: 1, title: "a", state: "red", manual: true },
            { number: 2, title: "b", state: "none", manual: false },
            { number: 3, title: "c", state: "running", manual: true },
            { number: 4, title: "d", state: "running", manual: false },
        ];
        assert.deepEqual(keys([result({ pulls: open })]), [`red:${REPO}#1`, `no-checks:${REPO}#2`, `manual:${REPO}#3`]);
    });

    it("lists a stuck pull request and counts it as such, not as green", () => {
        const results = [result({ pulls: [{ number: 1, title: "a", state: "green", manual: false, stuck: "green for 3 days" }] })];
        assert.deepEqual(keys(results), [`stuck:${REPO}#1`]);
        assert.match(render(results, needsYou(results), { bot: BOT, now: NOW }), /\): 1 stuck \|/);
    });

    it("lists a dashboard section that waits for a decision, not the schedule", () => {
        const dashboard = { number: 3, url: "u", sections: sections(DASHBOARD_BODY) };
        assert.deepEqual(keys([result({ dashboard })]), [`dashboard:${REPO}:Errored`]);
    });

    it("lists an alert without a fix at once and one with a fix after a week", () => {
        const open = [
            { number: 1, severity: "high", name: "a", fix: "1.0.1", days: 1 },
            { number: 2, severity: "low", name: "b", fix: null, days: 0 },
            { number: 3, severity: "medium", name: "c", fix: "2.0.1", days: STALE_DAYS },
        ];
        const items = needsYou([result({ alerts: { counts: {}, open } })]);
        assert.deepEqual(items[0].keys, [`alert:${REPO}:2`, `alert:${REPO}:3`]);
        assert.match(items[0].text, /b \(low, no fix yet\), c \(medium, 7 days\)/);
    });

    it("lists a tag the default branch is ahead of, under one key", () => {
        const lag = { tag: "v1", branch: "main", ahead: 4, subjects: ["a", "b", "c", "d"] };
        const [item] = needsYou([result({ lag })]);
        assert.deepEqual(item.keys, [`tag:${REPO}:v1`]);
        assert.match(item.text, /compare\/v1\.\.\.main\): main is 4 commit\(s\) ahead of `v1`.*"b", "c", "d" and 1 more\. Move it with `git tag -f v1/);
        assert.deepEqual(needsYou([result({ lag: { ...lag, ahead: 0, subjects: [] } })]), []);
    });

    it("lists a failed release per run and a held one per tag", () => {
        const failed = { auto: true, action: "none", tag: "v1.0.0", failed: { id: 7, url: "https://run" }, unreadable: false };
        const held = { auto: true, action: "hold", tag: "v1.0.0", fixes: 2, foreign: true, reason: '1 commit(s) not from x, first abc1234 "feat: y"', unreadable: false };
        assert.deepEqual(keys([result({ release: failed })]), [`release-failed:${REPO}:7`]);
        const [item] = needsYou([result({ release: held })]);
        assert.deepEqual(item.keys, [`release-held:${REPO}:v1.0.0`]);
        assert.match(item.text, /compare\/v1\.0\.0\.\.\.main\): 2 fix\(deps\) since v1\.0\.0 wait for a release the runner does not start — 1 commit/);
        // Held for any other reason it settles by itself, and a project
        // released by hand is never held.
        assert.deepEqual(needsYou([result({ release: { ...held, foreign: undefined } }), result({ release: { ...held, auto: false } })]), []);
    });

    it("says once that the release runs cannot be read", () => {
        const release = { auto: true, action: "none", tag: "v1.0.0", unreadable: true };
        assert.deepEqual(keys([result({ release }), result({ repo: "stefgo/other", release })]), ["release-runs-unreadable"]);
        assert.deepEqual(needsYou([result({ release: { ...release, auto: false } })]), []);
    });

    it("lists alerts that are off and repositories that cannot be read", () => {
        assert.deepEqual(keys([result({ alerts: { disabled: true } }), { repo: "stefgo/broken", error: "GET: 404 | x" }]), [
            `alerts-off:${REPO}`,
            "error:stefgo/broken",
        ]);
    });
});

describe("render and its keys", () => {
    const results = [{ repo: REPO, error: "boom" }];
    const items = needsYou(results);
    const body = render(results, items, { bot: BOT, now: NOW });

    it("keeps the keys of the items for the next run", () => {
        assert.deepEqual(previousKeys(body), [`error:${REPO}`]);
        assert.deepEqual(previousKeys("written by hand"), []);
    });

    it("says when nothing needs a human", () => {
        assert.match(render([], [], { bot: BOT, now: NOW }), /## Needs you\n\nNothing\./);
    });

    it("has a column for the release, in error rows too", () => {
        assert.match(body, /\| Dependency Dashboard \| Release \|\n\|---\|---\|---\|---\|---\|/);
        assert.match(body, /\| error \| error \| error \| error \|$/m);
    });

    it("finds what is new", () => {
        const a = { keys: ["a"], text: "a" };
        const bc = { keys: ["b", "c"], text: "bc" };
        assert.deepEqual(newItems([a, bc], ["a", "b"]), [bc]);
        assert.deepEqual(newItems([a, bc], ["a", "b", "c"]), []);
    });
});

describe("publish", () => {
    const item = { keys: ["k"], text: "something" };

    it("opens and pins the issue, and comments on what is new", async () => {
        const { api, writes } = fakeApi();
        await publish(api, HOME, undefined, "body", [item], "stefgo");
        const done = writes();
        assert.deepEqual(done[0], { method: "POST", path: `/repos/${HOME}/issues`, body: { title: TITLE, body: "body" } });
        assert.equal(done[1].path, "/graphql");
        assert.equal(done[2].path, `/repos/${HOME}/issues/9/comments`);
        assert.match(done[2].body.body, /^@stefgo New since the last run:\n\n- something\n/);
    });

    it("writes nothing when nothing changed", async () => {
        const { api, writes } = fakeApi();
        await publish(api, HOME, { number: 9, body: "body" }, "body", [], undefined);
        assert.deepEqual(writes(), []);
    });

    it("updates the body quietly when nothing is new", async () => {
        const { api, writes } = fakeApi();
        await publish(api, HOME, { number: 9, body: "old" }, "new", [], "stefgo");
        assert.deepEqual(writes(), [{ method: "PATCH", path: `/repos/${HOME}/issues/9`, body: { body: "new" } }]);
    });
});
