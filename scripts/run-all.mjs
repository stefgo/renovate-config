#!/usr/bin/env node
// Takes one repository through the whole way of an update with a single start:
// open the pull requests, merge the green ones, move main to dev.
//
// Each step is a run of .github/workflows/renovate.yml of its own, started here
// and waited for. What a step does, and what it refuses, is decided there; this
// script only knows the order and when the checks are done. Plain Node, nothing
// to install.

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { cell, checks, decide, FROM, githubApi, TO } from "./promote.mjs";

export const STEPS = ["open", "merge", "promote"];

const WORKFLOW = "renovate.yml";
// Set by minimumReleaseAge. Pending for days, so nothing to wait for, and there
// before the workflows have started, so no sign that they have passed.
const STABILITY = "renovate/stability-days";

// All in seconds.
const POLL_CHECKS = 60;
const POLL_RUN = 15;
// A commit without any check may be one whose workflows have not started yet.
const GRACE = 180;
// The app token is valid for an hour.
const LIMIT = 50 * 60;

const MAX_ROUNDS = 12;
const MAX_ATTEMPTS = 3;

// Ends the run without doing anything further.
export class Stopped extends Error {}

const systemClock = {
    now: () => Date.now() / 1000,
    sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
};

// "red", "pending", "green", "held" by the release age, or "none" when no check
// has run.
export async function state(api, repo, sha) {
    const { failed, pending, succeeded } = await checks(api, repo, sha);
    if (failed.length) return "red";
    if (pending.some((name) => name !== STABILITY)) return "pending";
    if (pending.length) return "held";
    return succeeded.some((name) => name !== STABILITY) ? "green" : "none";
}

// report is filled as the run goes on, so that it also tells of one that stopped.
export async function runAll({ api, repo, bot, base, promotes, start, report, clock = systemClock }) {
    const begin = clock.now();
    const inTime = () => {
        if (clock.now() - begin > LIMIT) throw new Stopped(`not done within ${LIMIT / 60} minutes; start it again to go on`);
    };

    const step = async (name) => {
        for (let attempt = 1; ; attempt += 1) {
            inTime();
            const { result, url } = await start(name, inTime);
            report.steps.push({ name, result, url });
            if (result === "success") return;
            // The queue keeps a single waiting run, and a newer one takes its place.
            if (result !== "replaced" || attempt === MAX_ATTEMPTS) throw new Stopped(`the step ${name} ended as ${result}`);
        }
    };

    const look = async () => {
        const all = await api("GET", `/repos/${repo}/pulls?state=open&base=${base}&per_page=100`);
        const pulls = all.filter((pull) => pull.user.login === bot).map((pull) => ({ number: pull.number, sha: pull.head.sha }));
        const { object } = await api("GET", `/repos/${repo}/git/ref/heads/${base}`);
        report.open = pulls.map(({ number }) => number);
        return { pulls, sha: object.sha, key: JSON.stringify([object.sha, pulls]) };
    };

    const settled = async (shas) => {
        const since = clock.now();
        for (;;) {
            const states = await Promise.all(shas.map((sha) => state(api, repo, sha)));
            const young = clock.now() - since < GRACE;
            if (!states.includes("pending") && !(young && states.includes("none"))) return states;
            inTime();
            await clock.sleep(POLL_CHECKS);
        }
    };

    await step("open");
    for (;;) {
        const before = await look();
        const states = await settled(before.pulls.map(({ sha }) => sha));
        if (!states.includes("green")) break;
        if (report.rounds === MAX_ROUNDS) throw new Stopped(`not done after ${MAX_ROUNDS} rounds; start it again to go on`);
        report.rounds += 1;
        await step("merge");
        // Nothing has moved: what is green here is merged by hand (a Node major).
        if ((await look()).key === before.key) break;
    }

    if (!promotes) return;
    await settled([(await look()).sha]);
    // Where main had commits of its own, the step has only merged them into dev:
    // once more, after the checks on that.
    for (const second of [false, true]) {
        const { sha } = await look();
        await step("promote");
        if (second || (await look()).sha === sha) break;
        await settled([(await look()).sha]);
    }
    report.main = await decide(api, repo, bot);
}

// A run of 50 minutes should not end over one answer of the API that went wrong.
// Reading only: a step must not be started twice.
export function retrying(api, clock = systemClock) {
    return async (method, path, body) => {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await api(method, path, body);
            } catch (error) {
                if (method !== "GET" || attempt === MAX_ATTEMPTS) throw error;
                await clock.sleep(10);
            }
        }
    };
}

// Starts a step and waits for its end.
export function starter({ api, workflowRepo, ref, inputs, clock = systemClock }) {
    return async (name, inTime) => {
        const path = `/repos/${workflowRepo}/actions`;
        const { workflow_run_id: id, html_url: url } = await api("POST", `${path}/workflows/${WORKFLOW}/dispatches`, {
            ref,
            inputs: { ...inputs, step: name },
            return_run_details: true,
        });
        console.log(`${name}: ${url}`);
        for (;;) {
            await clock.sleep(POLL_RUN);
            const run = await api("GET", `${path}/runs/${id}`);
            if (run.status === "completed") {
                if (run.conclusion !== "cancelled") return { result: run.conclusion, url };
                // Replaced while waiting, it never had a job. Cancelled by a
                // person it had, and is not started again.
                const { total_count: jobs } = await api("GET", `${path}/runs/${id}/jobs`);
                return { result: jobs === 0 ? "replaced" : "cancelled", url };
            }
            inTime();
        }
    };
}

export function summary(repo, report, dryRun, error) {
    const lines = [`## All steps: ${repo}${dryRun ? " (dry run)" : ""}`, ""];
    if (error) lines.push(`**Stopped:** ${cell(error)}`, "");
    if (report.steps.length) {
        lines.push("| Step | Result |", "|---|---|", ...report.steps.map(({ name, result, url }) => `| [${name}](${url}) | ${result} |`), "");
    }
    const open = report.open.map((number) => `[#${number}](https://github.com/${repo}/pull/${number})`);
    lines.push(`- Rounds of merging: ${report.rounds}`, `- Still open: ${open.join(", ") || "none"}`);
    if (report.main) {
        const { action, reason } = report.main;
        const word = { none: `${TO} is at ${FROM}`, promote: dryRun ? `${TO} would be moved` : `${TO} was not moved`, hold: "held" }[action];
        lines.push(`- ${FROM} to ${TO}: ${word}${action === "none" ? "" : ` (${cell(reason)})`}`);
    }
    return [...lines, ""].join("\n");
}

async function main() {
    const { env } = process;
    const repo = env.RUN_ALL_REPOSITORY;
    for (const name of ["TOKEN", "DISPATCH_TOKEN", "BOT", "REPOSITORY"]) {
        if (!env[`RUN_ALL_${name}`]) throw new Error(`RUN_ALL_${name} has to be set`);
    }
    if (repo === "all") {
        console.error("The step all works on a single repository: choose one.");
        process.exitCode = 1;
        return;
    }

    const dryRun = env.RUN_ALL_DRY_RUN === "true";
    const report = { steps: [], rounds: 0, open: [] };
    let error;
    try {
        const api = retrying(githubApi(env.RUN_ALL_TOKEN));
        const promotes = JSON.parse(env.PROMOTE_REPOSITORIES).includes(repo);
        const base = promotes ? FROM : (await api("GET", `/repos/${repo}`)).default_branch;
        const start = starter({
            api: retrying(githubApi(env.RUN_ALL_DISPATCH_TOKEN)),
            workflowRepo: env.GITHUB_REPOSITORY,
            ref: env.GITHUB_REF_NAME,
            inputs: {
                repository: repo,
                promote_dry_run: String(dryRun),
                ignore_schedule: env.RUN_ALL_IGNORE_SCHEDULE === "true" ? "true" : "false",
                logLevel: env.RUN_ALL_LOG_LEVEL || "info",
            },
        });
        await runAll({ api, repo, bot: env.RUN_ALL_BOT, base, promotes, start, report });
    } catch (caught) {
        error = caught;
    }
    const text = summary(repo, report, dryRun, error?.message);
    console.log(text);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    if (error) {
        if (!(error instanceof Stopped)) console.error(error);
        process.exitCode = 1;
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
