import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");

// Each security advisory Dependabot raised against desktop/package-lock.json, with its vulnerable
// range exactly as the GitHub advisory database lists it. The desktop overrides in
// desktop/package.json exist to keep every copy of these packages outside these ranges.
const advisories = [
  { id: "GHSA-g3hv-75wg-m249", name: "minimatch", vulnerable: ">= 7.0.0, < 11.0.1" },
  { id: "GHSA-c859-jr93-m5j4", name: "minimatch", vulnerable: ">= 7.4.0, <= 11.0.7" },
  { id: "GHSA-p9q2-3w37-w9wr", name: "minimatch", vulnerable: ">= 11.0.0, < 11.0.25" },
  { id: "GHSA-c6wh-w8c3-cv3g", name: "glob", vulnerable: "<= 14.0.5" },
  { id: "GHSA-ph72-6qx5-m2gq", name: "glob", vulnerable: ">= 10.4.0, <= 15.0.4" },
  { id: "GHSA-w4g8-mp59-hhc3", name: "glob", vulnerable: ">= 9.2.0, < 15.0.14" },
  { id: "GHSA-2xrw-5p2q-h55j", name: "js-yaml", vulnerable: ">= 4.0.0, < 4.3.3" },
  { id: "GHSA-25mm-r35j-6hgm", name: "tar", vulnerable: ">= 7.5.22, < 8.0.0" },
  { id: "GHSA-98v3-7xjr-fg83", name: "tar", vulnerable: ">= 7.5.22, < 8.0.0" },
  { id: "GHSA-3wwj-8j6r-q339", name: "tar", vulnerable: ">= 7.5.5, < 8.0.0" },
  { id: "GHSA-4pf9-5fpx-xmr6", name: "tar", vulnerable: ">= 7.5.5, < 8.0.0" },
  { id: "GHSA-6wwr-g865-f46r", name: "tar", vulnerable: ">= 7.5.22, < 8.0.0" },
  { id: "GHSA-gvrf-jx37-rjv5", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-hqgx-p3r3-2cfg", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-jmj2-9c5q-vw73", name: "tar", vulnerable: ">= 7.5.5, < 8.0.0" },
  { id: "GHSA-mhqm-9wj8-w7r4", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-7c32-79xj-j3jp", name: "tar", vulnerable: "< 8.0.2" },
  { id: "GHSA-ffhw-4r4q-5cwv", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-mpg7-vg3p-wc3m", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-p96f-8xj2-g85p", name: "tar", vulnerable: ">= 7.0.0, < 8.0.0" },
  { id: "GHSA-qv2w-fc3h-pm27", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-rgjp-p5j7-w36x", name: "tar", vulnerable: ">= 7.5.0, < 8.0.0" },
  { id: "GHSA-wpwg-r92p-fjjh", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-343g-5v7x-x325", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-5qxq-cgm8-6j7r", name: "tar", vulnerable: "< 8.0.0" },
  { id: "GHSA-4fq2-59rh-c7cw", name: "tar", vulnerable: ">= 8.0.0, <= 8.1.8" },
];

function parseVersion(version: string): number[] {
  // Only plain releases are compared; a prerelease would need semver's ordering rules.
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(match, `expected a plain x.y.z version, got ${version}`);
  return match.slice(1).map(Number);
}

function compare(a: string, b: string): number {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function inRange(version: string, range: string): boolean {
  return range.split(",").every((clause) => {
    const match = /^\s*(<=|>=|<|>|=)\s*(\S+)\s*$/.exec(clause);
    assert.ok(match, `unreadable range clause: ${clause}`);
    const order = compare(version, match[2]);
    switch (match[1]) {
      case "<": return order < 0;
      case "<=": return order <= 0;
      case ">": return order > 0;
      case ">=": return order >= 0;
      default: return order === 0;
    }
  });
}

test("desktop lockfile installs no tar, glob, minimatch or js-yaml version that an open Dependabot advisory lists as vulnerable", () => {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "desktop", "package-lock.json"), "utf8"));
  const installed = Object.entries(lock.packages as Record<string, { version: string }>)
    .filter(([key]) => key.includes("node_modules/"))
    .map(([key, entry]) => ({ key, name: key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length), version: entry.version }));

  for (const name of new Set(advisories.map((advisory) => advisory.name))) {
    assert.ok(installed.some((entry) => entry.name === name), `desktop lockfile no longer installs ${name}; drop its advisories here`);
  }

  const vulnerable = advisories.flatMap((advisory) =>
    installed
      .filter((entry) => entry.name === advisory.name && inRange(entry.version, advisory.vulnerable))
      .map((entry) => `${advisory.id}: ${entry.key}@${entry.version}`),
  );
  assert.deepEqual(vulnerable, []);
});
