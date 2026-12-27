#!/usr/bin/env node
// What a release would fix in the images people run: the vulnerabilities of
// :latest that :main, built from the same project since, no longer has.
//
// A refresh of the lock file or a rebuild on a newer base image closes a gap on
// main, and with it the alert GitHub shows. It cuts no release, so the released
// image keeps the gap until somebody releases for another reason.
//
// Runs in .github/workflows/overview.yml, in a job without any secret: the scanner
// is foreign code, and the images are public. Needs trivy, nothing else.

import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const REGISTRY = "ghcr.io/stefgo";
const SEVERITIES = ["HIGH", "CRITICAL"];
// The npm that comes with the node image. Nothing calls it in a running
// container, and only the base image can update it.
const BUNDLED = "usr/local/lib/node_modules/npm/";
const TRIES = 2;
const AT_ONCE = 4;

// The gaps of one scan that have a fix: "package CVE" -> { name, severity }.
export function gaps(report) {
    const found = new Map();
    for (const { Vulnerabilities: list } of report.Results ?? []) {
        for (const item of list ?? []) {
            if (!item.FixedVersion || !SEVERITIES.includes(item.Severity) || item.PkgPath?.startsWith(BUNDLED)) continue;
            found.set(`${item.PkgName} ${item.VulnerabilityID}`, { name: item.PkgName, id: item.VulnerabilityID, severity: item.Severity.toLowerCase() });
        }
    }
    return found;
}

export function onlyIn(latest, main) {
    const fixed = gaps(main);
    return [...gaps(latest)].filter(([key]) => !fixed.has(key)).map(([, gap]) => gap);
}

// The database is there already; the cache in memory, because scans that run side
// by side cannot share one on disk.
async function trivy(image) {
    const args = ["image", "--quiet", "--image-src", "remote", "--platform", "linux/amd64", "--scanners", "vuln", "--severity", SEVERITIES.join(","), "--ignore-unfixed", "--skip-db-update", "--skip-java-db-update", "--cache-backend", "memory", "--format", "json", `${REGISTRY}/${image}`];
    const { stdout } = await promisify(execFile)("trivy", args, { maxBuffer: 256 * 1024 * 1024 });
    return JSON.parse(stdout);
}

async function again(work) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await work();
        } catch (error) {
            if (attempt === TRIES) throw error;
        }
    }
}

// { repo: { gaps: [...] } | { error } }, a repository with several images as one.
export async function compare(projects, scan = trivy) {
    const result = {};
    const jobs = Object.entries(projects).flatMap(([repo, images]) => images.map((image) => ({ repo, image })));
    const worker = async () => {
        for (let job = jobs.shift(); job; job = jobs.shift()) {
            const { repo, image } = job;
            try {
                const latest = await again(() => scan(`${image}:latest`));
                const main = await again(() => scan(`${image}:main`));
                const known = (result[repo] ??= { gaps: [] });
                for (const gap of onlyIn(latest, main)) {
                    if (!known.gaps.some(({ name, id }) => name === gap.name && id === gap.id)) known.gaps.push(gap);
                }
            } catch (error) {
                (result[repo] ??= { gaps: [] }).error = `${image}: ${error.message.split("\n")[0].slice(0, 200)}`;
            }
        }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    return result;
}

async function main() {
    const result = await compare(JSON.parse(process.env.IMAGES));
    console.log(JSON.stringify(result, null, 2));
    writeFileSync("images.json", JSON.stringify(result));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
