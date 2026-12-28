#!/usr/bin/env node
// Keeps one issue in this repository, "Dependency Overview", with the state of
// every repository the GitHub App is installed on: open Dependabot alerts, the
// bot's open pull requests and their checks, and what the repository's
// Dependency Dashboard holds. It replaces opening a dashboard and an alert page
// in each repository.
//
// What Renovate handles on its own is only counted. What waits for a human is
// listed at the top under "Needs you": a red pull request, one that is merged by
// hand, one without checks (Renovate never merges it), one Renovate should have
// merged and has not, an error or a decision in
// a dashboard, an issue or a pull request of someone else, an alert without a fix, one Renovate has not fixed within a
// week, a dev or main whose checks hold the bot's updates, a tag the projects use that the default branch is ahead of, a release
// the runner started that failed, one it holds for work of the maintainer, or a
// workflow GitHub has disabled because the repository was quiet for 60 days.
// An item that was not there on the last run is posted as a comment as well, so
// it notifies; the rest of the issue changes quietly.
//
// The column Release says per project what waits since its last release and
// whether the runner releases it (scripts/release.mjs, same questions).
//
// Runs in .github/workflows/overview.yml after every run of Renovate, when the
// dashboards are fresh. Plain Node, nothing to install.

import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { FROM, TO, cell, checks, decide as decidePromotion, foreignTo, githubApi } from "./promote.mjs";
import { decide, lastRelease, nextReleaseDay, releaseRuns, since } from "./release.mjs";

export const TITLE = "Dependency Overview";
export const DASHBOARD = "Dependency Dashboard";
export const SEVERITIES = ["critical", "high", "medium", "low"];
// A week: the lock file refresh comes every Monday, so an alert Renovate can fix
// is gone by then.
export const STALE_DAYS = 7;
// A run settles it, and that is a day after the release at most.
export const APART_DAYS = 2;
// Checks end within hours. A commit without a result after a day gets none.
export const UNCHECKED_DAYS = 1;
// Renovate merges on the run after the checks turned green, one pull request a
// day. Green on the same commit for three days means it tried and will not.
export const GREEN_DAYS = 3;
const ARTIFACT_PROBLEM = /Artifact update problem/;
const CANNOT_UPDATE = "Renovate cannot update a file, usually the lock file, and does not merge it; see its comment there";
// The keys of the last run's items, kept in the issue itself.
const MARKER = /<!-- overview-attention (\[.*?\]) -->/;
// Dashboard sections that wait for a decision or report a failure. "Awaiting
// Schedule", "Pending Status Checks" and the like resolve themselves.
const NEEDS_YOU = /errored|problem|approval|blocked|abandon/i;
const PER_PAGE = 100;
const DAY = 24 * 60 * 60 * 1000;
const daysSince = (from, now) => from && Math.floor((now - Date.parse(from)) / DAY);

async function pages(api, path, list = (body) => body) {
    const all = [];
    const glue = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page += 1) {
        const items = list(await api("GET", `${path}${glue}per_page=${PER_PAGE}&page=${page}`));
        all.push(...items);
        if (items.length < PER_PAGE) return all;
    }
}

// For what a stranger wrote: the bot publishes it, so it must not mention anyone,
// link, show an image or open an HTML comment. The zero-width space breaks what
// GitHub links even without markup.
export const plain = (text) =>
    text
        .replace(/\s+/g, " ")
        .replace(/[\\`*_~[\]()<>!#|&]/g, (char) => `&#${char.codePointAt(0)};`)
        .replace(/@|:(?=\/\/)|www(?=\.)/gi, "$&\u200b");

const url = (repo, path = "") => `https://github.com/${repo}${path}`;
const short = (repo) => repo.split("/")[1];

export async function installedRepositories(api) {
    const repos = await pages(api, "/installation/repositories", (body) => body.repositories);
    return repos
        .filter((repo) => !repo.archived)
        .map((repo) => repo.full_name)
        .sort();
}

// The alerts endpoint pages by cursor; one page of a hundred is plenty here, and
// a full page says so instead of hiding the rest.
export async function alerts(api, repo, now) {
    let list;
    try {
        list = await api("GET", `/repos/${repo}/dependabot/alerts?state=open&per_page=${PER_PAGE}`);
    } catch (error) {
        if (/Dependabot alerts are disabled/i.test(error.message)) return { disabled: true };
        throw error;
    }
    const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
    const open = list.map((alert) => {
        const severity = alert.security_advisory?.severity ?? "low";
        counts[severity] = (counts[severity] ?? 0) + 1;
        return {
            number: alert.number,
            severity,
            name: alert.dependency?.package?.name ?? "?",
            fix: alert.security_vulnerability?.first_patched_version?.identifier ?? null,
            days: Math.floor((now - Date.parse(alert.created_at)) / DAY),
            url: alert.html_url,
        };
    });
    return { counts, open, truncated: list.length === PER_PAGE };
}

// red, running, green, or none: a pull request with no check but Renovate's own
// never turns green for Renovate, so it is never merged.
export async function state(api, repo, sha) {
    return (await stateSince(api, repo, sha)).state;
}

async function stateSince(api, repo, sha) {
    const { failed, pending, succeeded, since: ended } = await checks(api, repo, sha);
    if (failed.length) return { state: "red" };
    if (pending.length) return { state: "running" };
    return { state: succeeded.some((name) => !name.startsWith("renovate/")) ? "green" : "none", ended };
}

// Why a pull request Renovate should merge by itself stays open, if it does.
export async function stuck(api, repo, pull, { state: current, ended }, now) {
    if (current === "red" || current === "none") return undefined;
    // Renovate keeps this comment as long as it cannot build the lock file, and
    // does not merge meanwhile, however green the checks of the old commit are.
    const comments = await pages(api, `/repos/${repo}/issues/${pull.number}/comments`);
    if (comments.some((comment) => comment.user?.login === pull.user.login && ARTIFACT_PROBLEM.test(comment.body ?? ""))) {
        return CANNOT_UPDATE;
    }
    const days = (from) => Math.floor((now - Date.parse(from)) / DAY);
    if (current === "green" && days(ended) >= GREEN_DAYS) return `green for ${days(ended)} days, but Renovate does not merge it`;
    if (days(pull.created_at) >= STALE_DAYS) return `open for ${days(pull.created_at)} days, Renovate does not get to merge it`;
    return undefined;
}

export async function pulls(api, repo, bot, now) {
    const open = (await pages(api, `/repos/${repo}/pulls?state=open`)).filter((pull) => pull.user?.login === bot);
    const result = [];
    for (const pull of open) {
        const current = await stateSince(api, repo, pull.head.sha);
        const reason = await stuck(api, repo, pull, current, now);
        // Renovate writes into the body whether it merges the pull request. One
        // merged by hand may wait as long as it likes, but not with a lock file
        // that cannot be built.
        const manual = /\*\*Automerge\*\*: Disabled/.test(pull.body ?? "") && reason !== CANNOT_UPDATE;
        result.push({
            number: pull.number,
            title: pull.title,
            url: pull.html_url,
            state: current.state,
            stuck: manual ? undefined : reason,
            manual,
        });
    }
    return result;
}

// The open issues and pull requests that are neither the bot's nor the maintainer's.
// Nothing else tells of them once the repositories are no longer watched.
// Dependabot's count as well: nobody merges them either. A draft waits for its
// author. The issues endpoint lists both.
export async function outside(api, repo, bot) {
    const [owner] = repo.split("/");
    return (await pages(api, `/repos/${repo}/issues?state=open`))
        .filter((item) => !item.draft && ![bot, owner].includes(item.user?.login))
        .map((item) => ({ number: item.number, title: item.title, url: item.html_url, author: item.user?.login ?? "ghost", issue: !item.pull_request }));
}

// What scripts/images.mjs found, from its file. A scan that did not come to an end
// is reported, not taken for a clean one.
export function scanned(file, repos) {
    let found = {};
    try {
        found = file ? JSON.parse(readFileSync(file, "utf8")) : {};
    } catch {
        // Told below, for every project it says nothing about.
    }
    return Object.fromEntries(repos.map((repo) => [repo, found[repo] ?? { error: "there is no result" }]));
}

// The sections of a dashboard and how many updates each lists. A section
// without a checkbox (Detected Dependencies) is left out.
export function sections(body = "") {
    return body
        .split(/^## /m)
        .slice(1)
        .map((part) => ({
            heading: part.split("\n")[0].replace(/[^\p{L}\p{N} /-]/gu, "").trim(),
            // One checkbox per update; the ones that act on all of them, or ask
            // for another run, are not updates.
            count: (part.match(/^ *- \[[ x]\] .*$/gm) ?? []).filter((line) => !/-all-|manual job/.test(line)).length,
        }))
        .filter(({ count }) => count > 0);
}

export async function dashboard(api, repo, bot) {
    const issues = await pages(api, `/repos/${repo}/issues?state=open&creator=${encodeURIComponent(bot)}`);
    const issue = issues.find((item) => !item.pull_request && item.title === DASHBOARD);
    return issue && { number: issue.number, url: issue.html_url, sections: sections(issue.body ?? "") };
}

// How far the default branch is ahead of a tag that is moved by hand, such as
// v1 of release-workflows: what is merged there reaches the projects only once
// the tag follows. { tag, branch, ahead, subjects }.
export async function tagLag(api, repo, tag) {
    const { default_branch: branch } = await api("GET", `/repos/${repo}`);
    const compare = await api("GET", `/repos/${repo}/compare/${encodeURIComponent(tag)}...${encodeURIComponent(branch)}`);
    const subjects = (compare.commits ?? []).map((commit) => commit.commit.message.split("\n")[0]);
    return { tag, branch, ahead: compare.ahead_by, subjects };
}

// Since when main and dev have each had commits the other lacks, or undefined.
// The run before Renovate settles that within a day, unless they conflict. Not
// where the maintainer works on dev: main waits for that work anyway.
export async function apart(api, repo, bot) {
    const dev = await api("GET", `/repos/${repo}/compare/${TO}...${FROM}`);
    if (!dev.ahead_by || !dev.behind_by || foreignTo(bot, dev.commits).length) return undefined;
    const main = await api("GET", `/repos/${repo}/compare/${FROM}...${TO}`);
    const first = ({ commits }) => commits.map(({ commit }) => commit.committer.date).sort()[0];
    return [first(dev), first(main)].sort()[1];
}

// The checks that keep a commit of the bot from going on, or undefined: red at
// once, since nobody is told of a red commit of the bot, and no result after a
// day. { reason, sha } from what promote.mjs or release.mjs decided.
export async function blocked(api, repo, { reason, unchecked: sha }, now) {
    if (!sha) return undefined;
    if (!reason.startsWith("red: ")) {
        const { commit } = await api("GET", `/repos/${repo}/commits/${sha}`);
        if (daysSince(commit.committer.date, now) < UNCHECKED_DAYS) return undefined;
    }
    return { reason, sha };
}

// What waits since the last release: { auto, tag, url, ahead, fixes } and, for a
// project the runner releases, its decision and a failed release it started.
// runsApi reads the release runs; without it they are unknown (unreadable).
export async function releaseState(api, repo, bot, auto, runsApi) {
    if (!auto) {
        const latest = await lastRelease(api, repo);
        if (!latest) return { auto };
        const { ahead, fixes } = await since(api, repo, latest.tag);
        return { auto, ...latest, ahead, fixes };
    }
    const runs = runsApi ? await releaseRuns(runsApi, repo) : false;
    const decision = await decide(api, repo, bot, { runs });
    // The newest finished run, by whoever: a release by hand after a failed one
    // settles it.
    const last = (runs || []).find((run) => run.status === "completed");
    const failed = last && last.triggering_actor?.login === bot && !["success", "skipped"].includes(last.conclusion);
    return { auto, ...decision, failed: failed ? { id: last.id, url: last.html_url } : undefined, unreadable: !runsApi };
}

// The workflows GitHub has disabled because nothing happened in the repository for
// 60 days: [{ name, file }]. One disabled by hand is a decision and not listed.
export async function disabled(api, repo) {
    const list = await pages(api, `/repos/${repo}/actions/workflows`, (body) => body.workflows);
    return list.filter(({ state: current }) => current === "disabled_inactivity").map(({ name, path }) => ({ name, file: path.split("/").at(-1) }));
}

// Every repository, whatever becomes of the others. tags names, per
// repository, a tag that is moved by hand; release.auto the projects the runner
// releases, release.runsApi what reads their release runs.
export async function collect(api, repos, bot, now, tags = {}, release = {}, promoted = []) {
    const { auto = [], runsApi } = release;
    const results = [];
    for (const repo of repos) {
        try {
            const state = await releaseState(api, repo, bot, auto.includes(repo), runsApi);
            results.push({
                repo,
                alerts: await alerts(api, repo, now),
                pulls: await pulls(api, repo, bot, now),
                outside: await outside(api, repo, bot),
                dashboard: await dashboard(api, repo, bot),
                lag: tags[repo] ? await tagLag(api, repo, tags[repo]) : undefined,
                apart: promoted.includes(repo) ? daysSince(await apart(api, repo, bot), now) : undefined,
                dev: promoted.includes(repo) ? await blocked(api, repo, await decidePromotion(api, repo, bot), now) : undefined,
                release: state,
                main: await blocked(api, repo, state, now),
                disabled: runsApi ? await disabled(runsApi, repo) : [],
            });
        } catch (error) {
            results.push({ repo, error: error.message });
        }
    }
    return results;
}

// What waits for a human, as { keys, text }. The keys say whether an item is
// new; one item may stand for several alerts.
export function needsYou(results) {
    const items = [];
    for (const { repo, error, alerts: found, pulls: open = [], dashboard: board, lag, apart: days, dev, main, release, images, disabled: asleep = [], outside: others = [] } of results) {
        const link = `[${short(repo)}](${url(repo)})`;
        if (error) {
            items.push({ keys: [`error:${repo}`], text: `${link}: could not be read — ${cell(error).slice(0, 200)}` });
            continue;
        }
        // One key per tag, not per commit: it notifies when the tag starts to lag,
        // not again for every merge after that.
        if (lag?.ahead > 0) {
            const shown = lag.subjects.slice(-3).map((subject) => `"${cell(subject)}"`);
            const more = lag.ahead > shown.length ? ` and ${lag.ahead - shown.length} more` : "";
            items.push({
                keys: [`tag:${repo}:${lag.tag}`],
                text: `[${short(repo)}](${url(repo, `/compare/${lag.tag}...${lag.branch}`)}): ${lag.branch} is ${lag.ahead} commit(s) ahead of \`${lag.tag}\`, which the projects use — ${shown.join(", ")}${more}. Move it with \`git tag -f ${lag.tag} && git push -f origin ${lag.tag}\` once every project can take it.`,
            });
        }
        if (days >= APART_DAYS) {
            items.push({
                keys: [`apart:${repo}`],
                text: `[${short(repo)}](${url(repo, `/compare/${TO}...${FROM}`)}): ${TO} and ${FROM} have each had commits of their own for ${days} days, so no update reaches ${TO}. Merge ${TO} into ${FROM}: \`git switch ${FROM} && git pull && git merge origin/${TO}\`, settle the conflict, \`git push\`.`,
            });
        }
        // One key per branch: it notifies when the branch gets stuck, not again for
        // every update that follows.
        for (const [branch, stuckAt, effect] of [[FROM, dev, `no update reaches ${TO}, security updates included`], [TO, main, "the runner releases nothing"]]) {
            if (!stuckAt) continue;
            const next = stuckAt.reason.startsWith("red: ")
                ? "Open the commit and re-run the failed job; if it fails again, fix it"
                : stuckAt.reason.startsWith("still running: ")
                  ? "Cancel the run that hangs and start it again"
                  : `Run the checks: Actions → the build or test workflow → *Run workflow* on ${branch}`;
            items.push({
                keys: [`blocked:${repo}:${branch}`],
                text: `[${short(repo)}](${url(repo, `/commit/${stuckAt.sha}`)}): the checks of ${branch} hold the updates of the bot (${cell(stuckAt.reason)}), so ${effect}. ${next}.`,
            });
        }
        if (found.disabled) {
            items.push({ keys: [`alerts-off:${repo}`], text: `${link}: Dependabot alerts are off ([turn on](${url(repo, "/settings/security_analysis")}))` });
        }
        for (const { name, file } of asleep) {
            items.push({
                keys: [`disabled:${repo}:${file}`],
                text: `[${short(repo)}](${url(repo, `/actions/workflows/${file}`)}): GitHub has disabled "${cell(name)}" after 60 days without activity. Open it and choose *Enable workflow*.`,
            });
        }
        // One key per failed run, so that each failure notifies once.
        if (release?.failed) {
            items.push({
                keys: [`release-failed:${repo}:${release.failed.id}`],
                text: `[${short(repo)}](${release.failed.url}): the release the runner started failed`,
            });
        }
        // One key per tag: it notifies when the release is first held, not again
        // for every update that piles up behind it.
        if (release?.auto && release.foreign) {
            items.push({
                keys: [`release-held:${repo}:${release.tag}`],
                text: `[${short(repo)}](${url(repo, `/compare/${release.tag}...${TO}`)}): ${release.fixes} fix(deps) since ${release.tag} wait for a release the runner does not start — ${cell(release.reason)}. Release by hand (Actions → Create Release).`,
            });
        }
        // One key per tag: it notifies once per release, not for every new gap.
        if (images?.gaps?.length) {
            const names = [...new Set(images.gaps.map(({ name }) => name))];
            const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
            const worst = images.gaps.some(({ severity }) => severity === "critical") ? "critical" : "high";
            items.push({
                keys: [`image:${repo}:${release?.tag}`],
                text: `[${short(repo)}](${url(repo, `/compare/${release?.tag}...${TO}`)}): the image of ${release?.tag} has ${new Set(images.gaps.map(({ id }) => id)).size} vulnerabilities (${worst}) that \`:${TO}\` no longer has — ${names.slice(0, 3).map(cell).join(", ")}${more}. Write a line in \`.release/next.md\` and release by hand (Actions → Create Release).`,
            });
        }
        for (const pull of open) {
            const ref = `[${short(repo)}#${pull.number}](${pull.url}) ${cell(pull.title)}`;
            if (pull.state === "red") items.push({ keys: [`red:${repo}#${pull.number}`], text: `${ref}: checks are red` });
            else if (pull.state === "none") items.push({ keys: [`no-checks:${repo}#${pull.number}`], text: `${ref}: has no checks, so Renovate does not merge it` });
            else if (pull.manual) items.push({ keys: [`manual:${repo}#${pull.number}`], text: `${ref}: is merged by hand` });
            else if (pull.stuck) items.push({ keys: [`stuck:${repo}#${pull.number}`], text: `${ref}: ${pull.stuck}` });
        }
        for (const item of others) {
            items.push({
                keys: [`outside:${repo}#${item.number}`],
                text: `[${short(repo)}#${item.number}](${item.url}) ${plain(item.title)}: ${item.issue ? "issue " : ""}from ${plain(item.author)}, waits for your ${item.issue ? "answer" : "review"}`,
            });
        }
        for (const { heading, count } of board?.sections ?? []) {
            if (NEEDS_YOU.test(heading)) {
                items.push({ keys: [`dashboard:${repo}:${heading}`], text: `[${short(repo)}#${board.number}](${board.url}): ${count} in "${cell(heading)}"` });
            }
        }
        const left = (found.open ?? []).filter((alert) => !alert.fix || alert.days >= STALE_DAYS);
        if (left.length) {
            const names = left.map((alert) => `${cell(alert.name)} (${alert.severity}, ${alert.fix ? `${alert.days} days` : "no fix yet"})`);
            items.push({
                keys: left.map((alert) => `alert:${repo}:${alert.number}`),
                text: `[${short(repo)}](${url(repo, "/security/dependabot")}): ${left.length} alert(s) Renovate has not fixed — ${[...new Set(names)].join(", ")}`,
            });
        }
    }
    // Once for all of them: mostly it is the scanner or its database.
    const unscanned = results.filter(({ images }) => images?.error);
    if (unscanned.length) {
        items.push({
            keys: ["image-scan"],
            text: `The released images of ${unscanned.map(({ repo }) => short(repo)).join(", ")} could not be scanned — ${cell(unscanned[0].images.error)}`,
        });
    }
    // Once, not per project: it is a permission of the app.
    if (results.some(({ release }) => release?.auto && release.unreadable)) {
        items.push({
            keys: ["release-runs-unreadable"],
            text: "The app cannot read Actions: the overview cannot see the release runs, and the runner cannot start a release. Give the app *Actions: Read and write* and accept the new permission in its installation.",
        });
    }
    return items;
}

function alertCell(repo, found) {
    if (found.disabled) return "off";
    const total = SEVERITIES.reduce((sum, severity) => sum + found.counts[severity], 0);
    if (total === 0) return "–";
    const text = SEVERITIES.map((severity) => found.counts[severity]).join("/");
    return `[${text}${found.truncated ? "+" : ""}](${url(repo, "/security/dependabot")})`;
}

function pullCell(repo, open, bot) {
    if (open.length === 0) return "–";
    const query = encodeURIComponent(`is:pr is:open author:app/${bot.replace(/\[bot\]$/, "")}`);
    const tally = {};
    for (const pull of open) {
        const key = pull.stuck ? "stuck" : pull.state;
        tally[key] = (tally[key] ?? 0) + 1;
    }
    const parts = ["green", "running", "stuck", "red", "none"].filter((key) => tally[key]).map((key) => `${tally[key]} ${key === "none" ? "without checks" : key}`);
    return `[${open.length}](${url(repo, `/pulls?q=${query}`)}): ${parts.join(", ")}`;
}

function dashboardCell(board) {
    if (!board) return "no Renovate";
    const parts = board.sections.map(({ heading, count }) => `${count} ${cell(heading).toLowerCase()}`);
    return `[#${board.number}](${board.url})${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

// The last release and what waits since: released by the runner on its day,
// held with the reason, or left to a release by hand.
export function releaseCell(repo, release, now, dev) {
    if (!release?.tag) return "no release";
    const parts = [`[${cell(release.tag)}](${release.url})`];
    const waiting = release.fixes ? `[${release.fixes} fix(deps)](${url(repo, `/compare/${release.tag}...${TO}`)})` : "";
    const quiet = release.ahead ? "nothing to release" : "up to date";
    if (!release.auto) parts.push(waiting ? `${waiting}, by hand` : quiet);
    else if (release.action === "release") parts.push(`${waiting} → ${release.next ?? "patch"} on ${nextReleaseDay(now)}`);
    else if (release.action === "none") parts.push(quiet);
    else parts.push(`${waiting ? `${waiting}, ` : ""}held: ${cell(release.reason)}`);
    if (dev) parts.push(`${FROM} held: ${cell(dev.reason)}`);
    if (release.failed) parts.push(`[last release failed](${release.failed.url})`);
    return parts.join(" · ");
}

export function render(results, items, { bot, now, runUrl }) {
    const keys = items.flatMap((item) => item.keys);
    const rows = results.map(({ repo, error, alerts: found, pulls: open, dashboard: board, release, dev }) => {
        const name = `[${short(repo)}](${url(repo)})`;
        if (error) return `| ${name} | error | error | error | error |`;
        return `| ${name} | ${alertCell(repo, found)} | ${pullCell(repo, open, bot)} | ${dashboardCell(board)} | ${releaseCell(repo, release, now, dev)} |`;
    });
    const stamp = new Date(now).toISOString().slice(0, 16).replace("T", " ");
    return [
        `<!-- overview-attention ${JSON.stringify(keys)} -->`,
        `Updated ${stamp} UTC${runUrl ? ` after [this run](${runUrl})` : ""}, for every repository the app is installed on. Written by \`scripts/overview.mjs\`; changes here are overwritten.`,
        "",
        "## Needs you",
        "",
        ...(items.length ? items.map((item) => `- ${item.text}`) : ["Nothing. Everything else Renovate handles on its own."]),
        "",
        "## Repositories",
        "",
        "| Repository | Alerts (critical/high/medium/low) | Bot pull requests | Dependency Dashboard | Release |",
        "|---|---|---|---|---|",
        ...rows,
        "",
    ].join("\n");
}

export function previousKeys(body = "") {
    const match = MARKER.exec(body);
    if (!match) return [];
    try {
        return JSON.parse(match[1]);
    } catch {
        return [];
    }
}

export function newItems(items, before) {
    const known = new Set(before);
    return items.filter((item) => item.keys.some((key) => !known.has(key)));
}

// Pinned when it is created, so it stays at the top of the issues. A pin that
// fails is no reason to fail the run.
async function pin(api, nodeId) {
    try {
        await api("POST", "/graphql", { query: "mutation($id: ID!) { pinIssue(input: { issueId: $id }) { issue { number } } }", variables: { id: nodeId } });
    } catch (error) {
        console.warn(`Could not pin the issue: ${error.message}`);
    }
}

export async function findIssue(api, home, bot) {
    const issues = await pages(api, `/repos/${home}/issues?state=open&creator=${encodeURIComponent(bot)}`);
    return issues.find((item) => !item.pull_request && item.title === TITLE);
}

// Writes the issue, or opens it, and comments on what is new.
export async function publish(api, home, issue, body, fresh, mention) {
    if (!issue) {
        issue = await api("POST", `/repos/${home}/issues`, { title: TITLE, body });
        await pin(api, issue.node_id);
    } else if (issue.body !== body) {
        await api("PATCH", `/repos/${home}/issues/${issue.number}`, { body });
    }
    if (fresh.length) {
        const lines = [`${mention ? `@${mention} ` : ""}New since the last run:`, "", ...fresh.map((item) => `- ${item.text}`), ""];
        await api("POST", `/repos/${home}/issues/${issue.number}/comments`, { body: lines.join("\n") });
    }
    return issue;
}

async function main() {
    const { OVERVIEW_TOKEN, OVERVIEW_ACTIONS_TOKEN, OVERVIEW_BOT, OVERVIEW_REPOSITORY, OVERVIEW_MENTION, OVERVIEW_RUN_URL, OVERVIEW_TAGS, OVERVIEW_RELEASE_REPOSITORIES, OVERVIEW_PROMOTE_REPOSITORIES, OVERVIEW_IMAGES, GITHUB_STEP_SUMMARY } =
        process.env;
    if (!OVERVIEW_TOKEN || !OVERVIEW_BOT || !OVERVIEW_REPOSITORY) {
        throw new Error("OVERVIEW_TOKEN, OVERVIEW_BOT and OVERVIEW_REPOSITORY have to be set");
    }
    const api = githubApi(OVERVIEW_TOKEN);
    const now = Date.now();
    const repos = await installedRepositories(api);
    // The release runs come with a token of their own: an app without the
    // Actions permission costs the overview this, not everything.
    const release = {
        auto: JSON.parse(OVERVIEW_RELEASE_REPOSITORIES || "[]"),
        runsApi: OVERVIEW_ACTIONS_TOKEN ? githubApi(OVERVIEW_ACTIONS_TOKEN) : undefined,
    };
    const results = await collect(api, repos, OVERVIEW_BOT, now, JSON.parse(OVERVIEW_TAGS || "{}"), release, JSON.parse(OVERVIEW_PROMOTE_REPOSITORIES || "[]"));
    const images = scanned(OVERVIEW_IMAGES, release.auto);
    for (const result of results) result.images = images[result.repo];
    const items = needsYou(results);
    const body = render(results, items, { bot: OVERVIEW_BOT, now, runUrl: OVERVIEW_RUN_URL });
    const existing = await findIssue(api, OVERVIEW_REPOSITORY, OVERVIEW_BOT);
    const fresh = newItems(items, previousKeys(existing?.body));
    const issue = await publish(api, OVERVIEW_REPOSITORY, existing, body, fresh, OVERVIEW_MENTION);
    const text = `## ${TITLE}\n\n[#${issue.number}](${issue.html_url}): ${items.length} item(s) need you, ${fresh.length} new.\n\n${body}`;
    console.log(text);
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, text);
    // A repository that cannot be read shows in the issue and fails the run.
    if (results.some(({ error }) => error)) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
