#!/usr/bin/env node
// Brings the updates Renovate merged into dev on to main, by fast forward.
//
// A branch can only be moved as a whole, so a repository is moved only when
// everything dev is ahead by comes from Renovate and is green. Work of the
// maintainer on dev holds the repository: what is not finished, or is to be
// tried as a beta first, must not reach main by itself.
//
// A release puts a commit on main and takes dev along only while dev has nothing
// of its own. Where an update was on dev by then, main is merged into dev here;
// the checks run on the result, and the next run moves main.
//
// Runs daily in .github/workflows/renovate.yml, before Renovate: what Renovate
// merges into dev afterwards is checked there and follows on the next run. Plain
// Node, nothing to install.

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FROM = "dev";
export const TO = "main";

// What a check may end in without being red. Skipped is how a job that only
// runs on main ends on dev.
const PASSED = ["success", "skipped", "neutral"];
const PER_PAGE = 100;

// The message is thrown on purpose: a repository that cannot be read is an
// error of the run, not a reason to leave it alone quietly.
export function githubApi(token, base = "https://api.github.com") {
    return async (method, path, body) => {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: {
                accept: "application/vnd.github+json",
                authorization: `Bearer ${token}`,
                "x-github-api-version": "2022-11-28",
            },
            body: body && JSON.stringify(body),
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
        return text ? JSON.parse(text) : undefined;
    };
}

async function pages(api, path, list) {
    const all = [];
    for (let page = 1; ; page += 1) {
        const items = list(await api("GET", `${path}?per_page=${PER_PAGE}&page=${page}`));
        all.push(...items);
        if (items.length < PER_PAGE) return all;
    }
}

// The commits head has and base has not, oldest first, over as many pages as it
// takes. complete is false when head moved in between or a page fell short: what
// was not read is unknown, not fine.
export async function compared(api, repo, base, head) {
    const path = `/repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=${PER_PAGE}`;
    const { ahead_by: ahead, behind_by: behind, commits: first = [] } = await api("GET", path);
    const commits = [...first];
    let same = true;
    for (let page = 2, last = first; same && commits.length < ahead && last.length === PER_PAGE; page += 1) {
        const next = await api("GET", `${path}&page=${page}`);
        same = next.ahead_by === ahead;
        last = next.commits;
        commits.push(...last);
    }
    return { ahead, behind, commits, complete: same && commits.length === ahead };
}

// What the checks of a commit say. A status is a check of the older kind.
export async function checks(api, repo, sha) {
    const runs = await pages(api, `/repos/${repo}/commits/${sha}/check-runs`, (body) => body.check_runs);
    const statuses = await pages(api, `/repos/${repo}/commits/${sha}/status`, (body) => body.statuses);

    const pending = [
        ...runs.filter((run) => run.status !== "completed").map((run) => run.name),
        ...statuses.filter((status) => status.state === "pending").map((status) => status.context),
    ];
    const failed = [
        ...runs.filter((run) => run.status === "completed" && !PASSED.includes(run.conclusion)).map((run) => run.name),
        ...statuses.filter((status) => !["success", "pending"].includes(status.state)).map((status) => status.context),
    ];
    const succeeded = [
        ...runs.filter((run) => run.conclusion === "success").map((run) => run.name),
        ...statuses.filter((status) => status.state === "success").map((status) => status.context),
    ];
    // When the last of them ended, for a pull request that is green and stays.
    const ended = [...runs.map((run) => run.completed_at), ...statuses.map((status) => status.updated_at)].filter(Boolean);
    return { failed, pending, succeeded, since: ended.sort().at(-1) };
}

// Why the commit may not go to main, or undefined. No check at all is a reason
// too: a commit nothing has looked at is not green.
export async function notGreen(api, repo, sha) {
    const { failed, pending, succeeded } = await checks(api, repo, sha);
    if (failed.length) return `red: ${[...new Set(failed)].join(", ")}`;
    if (pending.length) return `still running: ${[...new Set(pending)].join(", ")}`;
    return succeeded.length ? undefined : "no check has run";
}

// The account GitHub knows, not the name in the commit, and only with a signature
// GitHub made: the author of a commit pushed from a computer is whatever git was
// told. A pull request of the bot that a person squashes keeps the bot as its
// author.
export const foreignTo = (bot, commits) =>
    commits.filter((commit) => commit.author?.login !== bot || !commit.commit.verification?.verified);

// What to do with one repository: { action: "none" | "hold" | "merge" | "promote", ... }.
export async function decide(api, repo, bot) {
    // One commit for everything that follows. dev may move on meanwhile, and
    // what is moved to main has to be what was checked.
    const { object } = await api("GET", `/repos/${repo}/git/ref/heads/${FROM}`);
    const { sha } = object;
    const { ahead, behind, commits, complete } = await compared(api, repo, TO, sha);

    if (ahead === 0) return { action: "none", reason: `${FROM} has nothing new` };
    if (!complete) return { action: "hold", reason: `not all of the ${ahead} commits could be read` };

    const foreign = foreignTo(bot, commits);
    if (foreign.length) {
        const [first] = foreign;
        const subject = first.commit.message.split("\n")[0];
        return { action: "hold", reason: `${foreign.length} commit(s) not from ${bot}, first ${first.sha.slice(0, 7)} "${subject}"` };
    }

    // Nobody works on dev, so taking main in disturbs no one.
    if (behind > 0) {
        return { action: "merge", reason: `${behind} commit(s) of ${TO} that ${FROM} did not have, ${TO} follows after the checks` };
    }

    const reason = await notGreen(api, repo, sha);
    // unchecked: only the checks are in the way, which the overview reports.
    if (reason) return { action: "hold", reason, unchecked: sha };
    return { action: "promote", sha, reason: `${ahead} commit(s), up to ${sha.slice(0, 7)}` };
}

// force: false makes GitHub refuse anything but a fast forward, should main
// have moved since it was compared.
export async function promote(api, repo, bot, dryRun) {
    const decision = await decide(api, repo, bot);
    if (dryRun) return decision;
    if (decision.action === "merge") {
        // A merge as GitHub makes it for a pull request, never a force: a
        // conflict is answered with 409 and changes nothing.
        try {
            await api("POST", `/repos/${repo}/merges`, { base: FROM, head: TO, commit_message: `chore: Merge ${TO} into ${FROM}` });
        } catch (error) {
            if (!/ 409 /.test(error.message)) throw error;
            return { action: "hold", reason: `${TO} has commits that ${FROM} does not have, and they conflict` };
        }
        return decision;
    }
    if (decision.action !== "promote") return decision;
    await api("PATCH", `/repos/${repo}/git/refs/heads/${TO}`, { sha: decision.sha, force: false });
    return decision;
}

// A run by hand may be for one repository only. One that takes no updates on dev
// leaves nothing to move.
export function selected(repos, only) {
    return only ? repos.filter((repo) => repo === only) : repos;
}

// Every repository, whatever becomes of the others.
export async function promoteAll(api, repos, bot, dryRun) {
    const results = [];
    for (const repo of repos) {
        try {
            results.push({ repo, ...(await promote(api, repo, bot, dryRun)) });
        } catch (error) {
            results.push({ repo, action: "error", reason: error.message });
        }
    }
    return results;
}

const LABEL = { none: "nothing to do", hold: "held", error: "error" };

// The reasons carry commit subjects and answers of the API.
export const cell = (text) => text.replace(/\s+/g, " ").replace(/[|\\`<>]/g, "\\$&");

export function summary(results, dryRun) {
    const title = `## ${FROM} to ${TO}${dryRun ? " (dry run)" : ""}`;
    if (results.length === 0) return [title, "", `The chosen repository takes no updates on ${FROM}.`, ""].join("\n");
    const rows = results.map(({ repo, action, reason }) => {
        const done = action === "merge" ? `merged into ${FROM}` : "moved";
        const label = LABEL[action] ?? (dryRun ? `would be ${done}` : done);
        return `| ${repo} | ${label} | ${cell(reason)} |`;
    });
    return [title, "", "| Repository | Result | Reason |", "|---|---|---|", ...rows, ""].join("\n");
}

async function main() {
    const { PROMOTE_TOKEN, PROMOTE_REPOSITORIES, PROMOTE_ONLY, PROMOTE_BOT, PROMOTE_DRY_RUN, GITHUB_STEP_SUMMARY } = process.env;
    if (!PROMOTE_TOKEN || !PROMOTE_REPOSITORIES || !PROMOTE_BOT) {
        throw new Error("PROMOTE_TOKEN, PROMOTE_REPOSITORIES and PROMOTE_BOT have to be set");
    }
    const dryRun = PROMOTE_DRY_RUN === "true";
    const repos = selected(JSON.parse(PROMOTE_REPOSITORIES), PROMOTE_ONLY);
    const results = await promoteAll(githubApi(PROMOTE_TOKEN), repos, PROMOTE_BOT, dryRun);
    const text = summary(results, dryRun);
    console.log(text);
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, text);
    // A held repository is the normal case, an error is not.
    if (results.some(({ action }) => action === "error")) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
