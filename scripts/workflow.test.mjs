// renovate.yml names the repositories twice and the steps in two files, and
// overview.yml names the released projects once more, because the options of an
// input cannot be read from anywhere and the workflows share no variables.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { RELEASE_DAY, TIME_ZONE } from "./release.mjs";
import { TARGETS } from "./rebuild.mjs";
import { STEPS } from "./run-all.mjs";

const read = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
const workflow = read("renovate.yml");
const overview = read("overview.yml");
const list = (name, text = workflow) => JSON.parse(new RegExp(`^ *${name}: >-\\n([\\s\\S]*?\\])\\n`, "m").exec(text)[1]);
const check = read("ci.yml");
const preset = JSON.parse(readFileSync(new URL("../default.json", import.meta.url), "utf8"));
const connected = list("CONNECTED_REPOSITORIES");

describe("renovate.yml", () => {
    // GitHub starts a run up to a day late: set for later than midnight, it would
    // miss its Monday or Thursday.
    it("runs shortly after midnight, and a second time on Monday only", () => {
        assert.deepEqual(workflow.match(/(?<=- cron: ").+(?=")/g), ["17 0 * * *", "17 12 * * 1"]);
        assert.equal(workflow.match(/timezone: Europe\/Berlin/g).length, 2);
    });

    // One window a week: a limit per hour would be one per week.
    it("opens every update of a Monday", () => {
        assert.deepEqual([preset.schedule, preset.prHourlyLimit], [["on monday"], 0]);
    });

    // The condition stands in three rules, a preset has no variables: an update
    // that is a fix has to be the one that is held as a major.
    it("leaves a major update of the running system to a human", () => {
        const rules = preset.packageRules;
        const [runtime] = rules.filter((rule) => rule.postUpgradeTasks);
        const same = rules.filter((rule) => String(rule.matchJsonata) === String(runtime.matchJsonata));
        assert.equal(same.length, rules.filter((rule) => rule.matchJsonata).length);
        const [major, ...others] = same.filter((rule) => "automerge" in rule);
        assert.deepEqual([major.matchUpdateTypes, major.automerge, others], [["major"], false, []]);
        assert.deepEqual(rules.filter((rule) => rule.automerge === true), []);
    });

    // my-banking-manager is on Tailwind 4, the others are on 3.
    it("holds Tailwind below 4 only where it is on 3", () => {
        const react = JSON.parse(readFileSync(new URL("../react.json", import.meta.url), "utf8"));
        const [rule] = react.packageRules.filter((item) => item.matchPackageNames?.includes("tailwindcss"));
        assert.equal(rule.allowedVersions, "<4");
        const range = new RegExp(rule.matchCurrentValue.slice(1, -1));
        const held = ["^3.4.19", "~3.4.19", "3.4.19", "^4.0.0", "^4.3.5", "4.3.5"].filter((value) => range.test(value));
        assert.deepEqual(held, ["^3.4.19", "~3.4.19", "3.4.19"]);
    });

    it("offers every connected repository", () => {
        const block = /^      repository:\n[\s\S]*?options:\n((?:          - .+\n)+)/m.exec(workflow)[1];
        assert.deepEqual(block.match(/(?<=- ).+/g), ["all", ...connected]);
    });

    it("promotes only connected repositories", () => {
        assert.deepEqual(list("PROMOTE_REPOSITORIES").filter((repo) => !connected.includes(repo)), []);
    });

    it("releases only connected repositories, the ones the overview names", () => {
        const released = list("RELEASE_REPOSITORIES");
        assert.deepEqual(released.filter((repo) => !connected.includes(repo)), []);
        assert.deepEqual(list("OVERVIEW_RELEASE_REPOSITORIES", overview), released);
        assert.deepEqual(list("OVERVIEW_PROMOTE_REPOSITORIES", overview), list("PROMOTE_REPOSITORIES"));
    });

    it("scans the images of every project that is released", () => {
        const images = JSON.parse(/^ *IMAGES: >-\n([\s\S]*?^ *\})\n/m.exec(overview)[1]);
        assert.deepEqual(Object.keys(images), list("RELEASE_REPOSITORIES"));
        assert.ok(Object.values(images).every((names) => names.length));
    });

    it("gives the scanner no secret", () => {
        const job = /^  images:\n[\s\S]*?(?=^  overview:)/m.exec(overview)[0];
        assert.ok(job.includes("setup-trivy@"));
        assert.doesNotMatch(job, /secrets\.|app-token|permissions:/);
        assert.match(overview, /^permissions:\n  contents: read\n\njobs:/m);
    });

    it("asks for the release day the script names", () => {
        assert.ok(workflow.includes(`TZ=${TIME_ZONE} date +%A)" = "${RELEASE_DAY}"`));
    });

    it("names the step open in the title the overview leaves out", () => {
        assert.match(workflow, /^run-name: Renovate\$\{\{ .*format\(' \(\{0\}\)', inputs\.step\)/m);
        assert.ok(overview.includes("workflow_run.display_title != 'Renovate (open)'"));
    });

    it("runs the full Renovate version the check validates with", () => {
        const version = /renovate-version: "(\d+\.\d+\.\d+)"/.exec(workflow)[1];
        assert.equal(/--package renovate@(\S+) /.exec(check)[1], version);
    });

    it("asks for single permissions in every token, and for the repositories in every one that may write", () => {
        const tokens = workflow.split("uses: actions/create-github-app-token@").slice(1).map((text) => text.split(/\n      - |\n\n/)[0]);
        assert.equal(tokens.length, 4);
        for (const token of tokens) assert.match(token, /permission-contents: /);
        const [promote, release, renovate, all] = tokens;
        assert.match(promote, /^ *repositories: \$\{\{ join\(fromJSON\(env\.PROMOTE_REPOSITORIES\), ','\) \}\}$/m);
        assert.match(release, /^ *repositories: \$\{\{ join\(fromJSON\(env\.RELEASE_REPOSITORIES\), ','\) \}\}$/m);
        assert.match(renovate, /inputs\.repository \|\| join\(fromJSON\(env\.CONNECTED_REPOSITORIES\), ','\)/);
        assert.doesNotMatch(promote + renovate, /permission-actions/);
        assert.deepEqual(release.match(/permission-.+: write/g), ["permission-actions: write"]);
        assert.doesNotMatch(all, /: write/);
    });

    it("offers the steps that all starts, and release", () => {
        const options = /^      step:\n[\s\S]*?options: \[(.+)\]/m.exec(workflow)[1].split(", ");
        assert.deepEqual(options, ["default", ...STEPS, "release", "all"]);
    });

    it("hands on valid JSON in every combination of step and schedule", () => {
        const expression = /RENOVATE_FORCE: >-\n([\s\S]*?\}\})\n/.exec(workflow)[1];
        const values = [...expression.matchAll(/'(\{.*?\})'/g)].map(([, json]) => JSON.parse(json));
        const schedule = { schedule: ["at any time"] };
        assert.deepEqual(values, [{ automerge: false, ...schedule }, { automerge: false }, schedule, {}]);
    });
});

describe("rebuild.yml", () => {
    const rebuild = read("rebuild.yml");
    const names = Object.keys(TARGETS).map((repo) => repo.split("/")[1]);

    it("offers and builds the targets of the script", () => {
        assert.deepEqual(/^ *options: \[(.+)\]/m.exec(rebuild)[1].split(", "), ["all", ...names]);
        assert.ok(rebuild.includes(`|| '${JSON.stringify(names).replace(",", ", ")}')`));
    });

    it("compares with the schedules it has", () => {
        const crons = rebuild.match(/(?<=- cron: ").+(?=")/g);
        const compared = [...rebuild.matchAll(/github\.event\.schedule == '(.+?)'/g)].map(([, cron]) => cron);
        assert.deepEqual(crons, compared);
    });

    it("limits the token to one repository and to Actions", () => {
        const [, token] = rebuild.split("uses: actions/create-github-app-token@");
        assert.match(token, /^ *repositories: \$\{\{ matrix\.repository \}\}$/m);
        assert.deepEqual(token.match(/permission-.+/g), ["permission-actions: write"]);
    });
});
