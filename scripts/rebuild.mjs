#!/usr/bin/env node
// Starts the regular image build of a repository from here and waits for it.
//
// GitHub disables the schedules of a public repository after 60 days without
// activity. keepalived and samba-ad change seldom, and their images would then
// silently get no more updates; this repository is active every week. They
// have no schedule of their own any more, only a workflow_dispatch.
//
// The run here fails with the build there. That is what notifies: a run the
// app started belongs to the app, and nobody hears of its failure.
//
// Runs in .github/workflows/rebuild.yml. Plain Node, nothing to install.

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { TO, githubApi } from "./promote.mjs";

// follow: the workflow only looks for updates, and its job starts the build as
// a run of its own, which has to be waited for as well.
export const TARGETS = {
    "stefgo/keepalived": { workflow: "build.yml" },
    "stefgo/samba-ad": { workflow: "rebuild.yml", follow: { job: "Start the build", workflow: "build.yml" } },
};

// In seconds. A build takes two to three minutes, but may wait for a runner. The
// token is valid for an hour.
const POLL = 10;
export const LIMIT = 30 * 60;
const systemClock = {
    now: () => Date.now() / 1000,
    sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
};

// Asks until there is an answer, undefined when the time is over. A request that
// went wrong is made again.
async function until(ask, end, clock) {
    while (clock.now() < end) {
        const answer = await ask().catch(() => undefined);
        if (answer) return answer;
        await clock.sleep(POLL);
    }
    return undefined;
}

const outcome = (workflow, run) => ({ workflow, url: run?.html_url, conclusion: run?.conclusion ?? "not ended" });

// Every run it waited for: [{ workflow, url, conclusion }].
export async function rebuild(api, repo, clock = systemClock) {
    const target = TARGETS[repo];
    if (!target) throw new Error(`${repo} is not in TARGETS`);
    const { workflow, follow } = target;
    const end = clock.now() + LIMIT;
    const { workflow_run_id: id } = await api("POST", `/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
        ref: TO,
        return_run_details: true,
    });
    const completed = async (run) => {
        const found = await api("GET", `/repos/${repo}/actions/runs/${run}`);
        return found.status === "completed" ? found : undefined;
    };
    const first = await until(() => completed(id), end, clock);
    const results = [outcome(workflow, first)];
    if (!follow || first?.conclusion !== "success") return results;

    // Renaming the job must not pass for "no updates".
    const jobs = await until(async () => (await api("GET", `/repos/${repo}/actions/runs/${id}/jobs?per_page=100`)).jobs, end, clock);
    const starter = jobs?.find(({ name }) => name === follow.job);
    if (!starter) throw new Error(`${repo}: ${workflow} has no job "${follow.job}"`);
    if (starter.conclusion === "skipped") return results;

    const since = encodeURIComponent(`>=${starter.started_at}`);
    const path = `/repos/${repo}/actions/workflows/${follow.workflow}/runs?event=workflow_dispatch&created=${since}`;
    // Newest first: the oldest since the job is the one it started.
    const started = await until(async () => (await api("GET", path)).workflow_runs.at(-1), end, clock);
    results.push(outcome(follow.workflow, started && (await until(() => completed(started.id), end, clock))));
    return results;
}

export function summary(repo, results) {
    const rows = results.map(({ workflow, url, conclusion }) => `- ${url ? `[${workflow}](${url})` : workflow}: ${conclusion}`);
    return [`## ${repo}`, "", ...rows, ""].join("\n");
}

async function main() {
    const { REBUILD_TOKEN, REBUILD_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env;
    if (!REBUILD_TOKEN || !REBUILD_REPOSITORY) throw new Error("REBUILD_TOKEN and REBUILD_REPOSITORY have to be set");
    const results = await rebuild(githubApi(REBUILD_TOKEN), REBUILD_REPOSITORY);
    const text = summary(REBUILD_REPOSITORY, results);
    console.log(text);
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, text);
    if (results.some(({ conclusion }) => conclusion !== "success")) {
        console.log(`::error title=${REBUILD_REPOSITORY}::The image was not rebuilt, see the run linked in the summary.`);
        process.exitCode = 1;
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
