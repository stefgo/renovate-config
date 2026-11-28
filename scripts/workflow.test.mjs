// renovate.yml names the repositories twice and the steps in two files, because
// the options of an input cannot be read from anywhere.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { STEPS } from "./run-all.mjs";

const workflow = readFileSync(new URL("../.github/workflows/renovate.yml", import.meta.url), "utf8");
const list = (name) => JSON.parse(new RegExp(`^  ${name}: >-\\n([\\s\\S]*?\\])\\n`, "m").exec(workflow)[1]);
const connected = list("CONNECTED_REPOSITORIES");

describe("renovate.yml", () => {
    it("offers every connected repository", () => {
        const block = /^      repository:\n[\s\S]*?options:\n((?:          - .+\n)+)/m.exec(workflow)[1];
        assert.deepEqual(block.match(/(?<=- ).+/g), ["all", ...connected]);
    });

    it("promotes only connected repositories", () => {
        assert.deepEqual(list("PROMOTE_REPOSITORIES").filter((repo) => !connected.includes(repo)), []);
    });

    it("offers the steps that all starts", () => {
        const options = /^      step:\n[\s\S]*?options: \[(.+)\]/m.exec(workflow)[1].split(", ");
        assert.deepEqual(options, ["default", ...STEPS, "all"]);
    });

    it("hands on valid JSON in every combination of step and schedule", () => {
        const expression = /RENOVATE_FORCE: >-\n([\s\S]*?\}\})\n/.exec(workflow)[1];
        const values = [...expression.matchAll(/'(\{.*?\})'/g)].map(([, json]) => JSON.parse(json));
        const schedule = { schedule: ["at any time"], prHourlyLimit: 0 };
        assert.deepEqual(values, [{ automerge: false, ...schedule }, { automerge: false }, schedule, {}]);
    });
});
