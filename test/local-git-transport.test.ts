import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { localGitTransport } from "./local-git-transport.ts";

test("local Git reads the fixture ref literally through spaces and percent signs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-transport-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "source");
  fs.mkdirSync(repo);
  fs.copyFileSync(new URL("./fixtures/matt/skills/tdd/SKILL.md", import.meta.url), path.join(repo, "SKILL.md"));
  const git = (...args: string[]) => execFileSync("git", ["-c", `core.hooksPath=${path.join(root, "no-hooks")}`, ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" });
  git("init", "--quiet", "--template=", "-b", "main");
  git("add", "SKILL.md");
  git("-c", "user.name=Packdeck", "-c", "user.email=packdeck@example.com", "-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Import skill");
  const ref = "refs/heads/main";
  const expected = `${git("rev-parse", ref).trim()}\t${ref}\n`;

  // The following “s” makes a lost percent escape expand to Git’s service name.
  for (const special of ["", " ", "%", "  ", " %", "% ", "%%"]) {
    const named = path.join(root, `skills${special}source`);
    fs.renameSync(repo, named);
    const { protocol, url } = localGitTransport(named);
    const actual = execFileSync("git", ["ls-remote", "--refs", url, ref], {
      encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_ALLOW_PROTOCOL: protocol },
    });
    assert.equal(actual, expected, named);
    fs.renameSync(named, repo);
  }
});
