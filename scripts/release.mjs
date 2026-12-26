#!/usr/bin/env node
// Starts a patch release of a project when what waits on main since its last
// release is Renovate's alone and holds an update of the running system.
//
// Renovate commits such an update as fix(deps) and writes its line into
// .release/next.md (scripts/release-note.mjs), so the release is ready but
// for someone to start it. This does, once a week, through the project's own
// release.yml with bump: patch -- a bot's commit never raises more than the
// patch position. Work of the maintainer on main holds the project: a release
// with a feature in it wants hand-written notes and a decision.
//
// Runs in .github/workflows/renovate.yml, after dev to main, on RELEASE_DAY or
// by hand. scripts/overview.mjs asks the same questions to show the state of
// every project. Plain Node, nothing to install.

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { FROM, TO, cell, githubApi, notGreen, selected } from "./promote.mjs";

// Monday opens the pull requests, the runs after that merge them about one a
// run, and the run after a merge brings it from dev on to main. Thursday takes
// most of a week's updates and is not a Friday.
export const RELEASE_DAY = "Thursday";
export const TIME_ZONE = "Europe/Berlin";
export const WORKFLOW = "release.yml";
export const NOTES = ".release/next.md";
const PER_PAGE = 100;

const subject = (commit) => commit.commit.message.split("\n")[0];
export const isFix = (message) => /^fix\(deps\)!?:/.test(message);
const notFound = (error) => /: 404 /.test(error.message);

export function weekday(now) {
    return new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: TIME_ZONE }).format(new Date(now));
}

// The next release day, today included, as "Thu 17.12.".
export function nextReleaseDay(now) {
    for (let days = 0; days < 7; days += 1) {
        const date = new Date(now + days * 24 * 60 * 60 * 1000);
        if (weekday(date) !== RELEASE_DAY) continue;
        const parts = Object.fromEntries(
            new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "2-digit", month: "2-digit", timeZone: TIME_ZONE })
                .formatToParts(date)
                .map(({ type, value }) => [type, value]),
        );
        return `${parts.weekday} ${parts.day}.${parts.month}.`;
    }
    throw new Error(`${RELEASE_DAY} is not a day of the week`);
}

// v1.2.3 -> v1.2.4. A tag of another shape gets no prediction.
export function nextVersion(tag) {
    const match = /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(tag);
    return match ? `${match[1]}${match[2]}.${match[3]}.${Number(match[4]) + 1}` : undefined;
}

// What the hand-written part of .release/next.md says, without its comments.
export function handwritten(text = "") {
    return text.replace(/<!--[\s\S]*?-->/g, "").trim();
}

// The last stable release; /releases/latest leaves out betas and drafts.
export async function lastRelease(api, repo) {
    try {
        const release = await api("GET", `/repos/${repo}/releases/latest`);
        return { tag: release.tag_name, url: release.html_url };
    } catch (error) {
        if (notFound(error)) return undefined;
        throw error;
    }
}

// What main holds since a tag: { ahead, commits, fixes, complete }.
export async function since(api, repo, tag) {
    const compare = await api("GET", `/repos/${repo}/compare/${encodeURIComponent(tag)}...${TO}?per_page=${PER_PAGE}`);
    const commits = compare.commits ?? [];
    return {
        ahead: compare.ahead_by,
        commits,
        fixes: commits.filter((commit) => isFix(subject(commit))).length,
        // Only a page of the commits was read; the rest is unknown, not fine.
        complete: commits.length === compare.ahead_by,
    };
}

// The project's recent release runs, newest first, or null without a release.yml.
export async function releaseRuns(api, repo) {
    try {
        const body = await api("GET", `/repos/${repo}/actions/workflows/${WORKFLOW}/runs?per_page=10`);
        return body.workflow_runs ?? [];
    } catch (error) {
        if (notFound(error)) return null;
        throw error;
    }
}

async function notes(api, repo) {
    try {
        const file = await api("GET", `/repos/${repo}/contents/${NOTES}?ref=${TO}`);
        return Buffer.from(file.content ?? "", "base64").toString("utf8");
    } catch (error) {
        if (notFound(error)) return undefined;
        throw error;
    }
}

// Commits dev has and main has not; 0 without a dev branch. The release brings
// dev up to its commit only by fast forward, so a dev ahead of main would be
// left behind, and may conflict with the release in the notes both write.
async function devAhead(api, repo) {
    try {
        return (await api("GET", `/repos/${repo}/compare/${TO}...${FROM}`)).ahead_by;
    } catch (error) {
        if (notFound(error)) return 0;
        throw error;
    }
}

// What to do with one project: { action: "none" | "hold" | "release", reason,
// tag, url, next, ahead, fixes, foreign }. runs: the release runs if the caller
// has them, false if it cannot read them (the check is then left out).
export async function decide(api, repo, bot, { runs } = {}) {
    const release = await lastRelease(api, repo);
    if (!release) return { action: "hold", reason: "no release yet" };
    const { tag, url } = release;
    const found = await since(api, repo, tag);
    const base = { tag, url, next: nextVersion(tag), ahead: found.ahead, fixes: found.fixes };
    const hold = (reason, extra = {}) => ({ ...base, action: "hold", reason, ...extra });

    if (!found.complete) return hold(`${found.ahead} commits since ${tag} are too many to check`);
    if (found.fixes === 0) {
        return { ...base, action: "none", reason: found.ahead ? `nothing to release since ${tag}, no fix(deps)` : "up to date" };
    }

    // The account GitHub knows and a signature GitHub made, as for dev to main.
    const foreign = found.commits.filter((commit) => commit.author?.login !== bot || !commit.commit.verification?.verified);
    if (foreign.length) {
        const [first] = foreign;
        return hold(`${foreign.length} commit(s) not from ${bot}, first ${first.sha.slice(0, 7)} "${subject(first)}"`, { foreign: true });
    }

    const head = found.commits.at(-1).sha;
    const red = await notGreen(api, repo, head);
    if (red) return hold(red);

    const behind = await devAhead(api, repo);
    if (behind) return hold(`${FROM} has ${behind} commit(s) that ${TO} does not have`);

    if (!handwritten(await notes(api, repo))) return hold(`${NOTES} is empty, the release would be refused`);

    const list = runs === undefined ? await releaseRuns(api, repo) : runs;
    if (list === null) return hold(`there is no .github/workflows/${WORKFLOW}`);
    if (list && list.some((run) => run.status !== "completed")) return hold("a release is running");

    return { ...base, action: "release", head, reason: `${found.fixes} fix(deps) since ${tag}` };
}

// The inputs are strings, as a workflow_dispatch takes them.
export async function release(api, repo, bot, dryRun) {
    const decision = await decide(api, repo, bot);
    if (decision.action !== "release" || dryRun) return decision;
    const { workflow_run_id: run } = await api("POST", `/repos/${repo}/actions/workflows/${WORKFLOW}/dispatches`, {
        ref: TO,
        inputs: { dry_run: "false", bump: "patch" },
        return_run_details: true,
    });
    return { ...decision, run };
}

// Waits until the started releases have ended, whatever they ended as; the
// overview reports a failed one. Renovate comes next, and an update it merges
// into dev meanwhile would keep the release from taking dev along, with a
// conflict in the notes both of them write.
export async function finished(api, results, clock = systemClock) {
    const end = clock.now() + LIMIT;
    for (const result of results.filter(({ run }) => run)) {
        result.ended = "not ended";
        while (clock.now() < end) {
            // An answer that went wrong is asked for again.
            const run = await api("GET", `/repos/${result.repo}/actions/runs/${result.run}`).catch(() => undefined);
            if (run?.status === "completed") {
                result.ended = run.conclusion;
                break;
            }
            await clock.sleep(POLL);
        }
    }
    return results;
}

// Every project, whatever becomes of the others.
export async function releaseAll(api, repos, bot, dryRun) {
    const results = [];
    for (const repo of repos) {
        try {
            results.push({ repo, ...(await release(api, repo, bot, dryRun)) });
        } catch (error) {
            results.push({ repo, action: "error", reason: error.message });
        }
    }
    return results;
}

// In seconds. A release takes 5 to 13 minutes, and they run side by side.
const POLL = 20;
const LIMIT = 30 * 60;
const systemClock = {
    now: () => Date.now() / 1000,
    sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
};

const LABEL = { none: "nothing to do", hold: "held", error: "error" };

export function summary(results, dryRun) {
    const title = `## Releases${dryRun ? " (dry run)" : ""}`;
    if (results.length === 0) return [title, "", "The chosen repository is not released automatically.", ""].join("\n");
    const rows = results.map(({ repo, action, reason, next, ended }) => {
        const label = LABEL[action] ?? `${dryRun ? "would start" : "started"} ${next ?? "a patch release"}`;
        return `| ${repo} | ${label}${ended ? `: ${ended}` : ""} | ${cell(reason)} |`;
    });
    return [title, "", "| Repository | Result | Reason |", "|---|---|---|", ...rows, ""].join("\n");
}

async function main() {
    const { RELEASE_TOKEN, RELEASE_REPOSITORIES, RELEASE_ONLY, RELEASE_BOT, RELEASE_DRY_RUN, GITHUB_STEP_SUMMARY } = process.env;
    if (!RELEASE_TOKEN || !RELEASE_REPOSITORIES || !RELEASE_BOT) {
        throw new Error("RELEASE_TOKEN, RELEASE_REPOSITORIES and RELEASE_BOT have to be set");
    }
    const dryRun = RELEASE_DRY_RUN === "true";
    const repos = selected(JSON.parse(RELEASE_REPOSITORIES), RELEASE_ONLY);
    const api = githubApi(RELEASE_TOKEN);
    const results = await finished(api, await releaseAll(api, repos, RELEASE_BOT, dryRun));
    const text = summary(results, dryRun);
    console.log(text);
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, text);
    // A held project is the normal case, an error is not.
    if (results.some(({ action }) => action === "error")) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
