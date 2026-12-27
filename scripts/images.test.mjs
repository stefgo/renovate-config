import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { compare, gaps, onlyIn } from "./images.mjs";

const gap = (PkgName, more = {}) => ({ PkgName, VulnerabilityID: "CVE-1", Severity: "HIGH", FixedVersion: "2", ...more });
const report = (...list) => ({ Results: [{ Vulnerabilities: list }, {}] });

describe("gaps", () => {
    it("takes what is high or critical and has a fix", () => {
        const found = gaps(report(gap("a"), gap("b", { Severity: "CRITICAL" }), gap("c", { Severity: "MEDIUM" }), gap("d", { FixedVersion: "" })));
        assert.deepEqual([...found.values()], [
            { name: "a", id: "CVE-1", severity: "high" },
            { name: "b", id: "CVE-1", severity: "critical" },
        ]);
    });

    it("leaves out the npm of the base image, not the same package of the project", () => {
        const bundled = gap("tar", { PkgPath: "usr/local/lib/node_modules/npm/node_modules/tar/package.json" });
        assert.equal(gaps(report(bundled)).size, 0);
        assert.equal(gaps(report(gap("tar", { PkgPath: "app/node_modules/tar/package.json" }))).size, 1);
    });

    it("reads a scan without any finding", () => assert.equal(gaps({}).size, 0));
});

describe("onlyIn", () => {
    it("names what main no longer has, by package and vulnerability", () => {
        const latest = report(gap("a"), gap("a", { VulnerabilityID: "CVE-2" }), gap("b"));
        const main = report(gap("a"), gap("new"));
        assert.deepEqual(onlyIn(latest, main).map(({ name, id }) => `${name} ${id}`), ["a CVE-2", "b CVE-1"]);
    });
});

describe("compare", () => {
    it("puts the images of a project together and names a gap once", async () => {
        const scan = async (image) => (image.endsWith(":latest") ? report(gap("libc6"), gap(image.split(":")[0])) : report());
        const result = await compare({ "stefgo/x": ["x-server", "x-client"], "stefgo/y": ["y"] }, scan);
        assert.deepEqual(result["stefgo/x"].gaps.map(({ name }) => name).sort(), ["libc6", "x-client", "x-server"]);
        assert.equal(result["stefgo/y"].gaps.length, 2);
    });

    it("tries again, and tells of an image it could not scan next to the others", async () => {
        const tries = {};
        const scan = async (image) => {
            tries[image] = (tries[image] ?? 0) + 1;
            if (image.startsWith("gone") || (image === "x:latest" && tries[image] === 1)) throw new Error("no such image\nmore");
            return image.endsWith(":latest") ? report(gap("a")) : report();
        };
        const result = await compare({ "stefgo/x": ["x", "gone"], "stefgo/y": ["y"] }, scan);
        assert.deepEqual([result["stefgo/x"].gaps.length, result["stefgo/x"].error], [1, "gone: no such image"]);
        assert.equal(tries["gone:latest"], 2);
        assert.deepEqual(result["stefgo/y"], { gaps: [{ name: "a", id: "CVE-1", severity: "high" }] });
    });
});
