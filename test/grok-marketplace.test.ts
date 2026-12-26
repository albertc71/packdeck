import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fixture, localGithubFixture, runGit, stageLocalGithub } from "./local-git.ts";

// Intent: the Grok marketplace link fix and xAI's Grok Build plugins guide. A relative entry
// stages from the marketplace root in the revision named by the link, not from .grok-plugin/.
test("Grok marketplace links stage a relative entry at the catalog root and revision", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-marketplace-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const roots = ["", "workspace/tools"];
  const plugin = "plugins/gdrive";
  const catalogFile = (root: string) => path.posix.join(root, ".grok-plugin/marketplace.json");
  const catalog = {
    name: "team-tools",
    owner: { name: "Team Tools" },
    plugins: [{ name: "gdrive", source: { type: "local", path: `./${plugin}` } }],
  };
  const repo = localGithubFixture(home, (folder) => {
    for (const root of roots) {
      const file = path.join(folder, catalogFile(root));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(catalog));
      fs.cpSync(path.join(fixture, "skills", "tdd"), path.join(folder, root, plugin, "skills", "tdd"), { recursive: true });
    }
  }, fixture, []);
  const branch = runGit(repo, ["branch", "--show-current"]);
  const original = runGit(repo, ["rev-parse", "HEAD"]);
  const later = runGit(repo, ["commit-tree", "HEAD^{tree}", "-p", original, "-m", "Update team tools"]);
  runGit(repo, ["update-ref", `refs/heads/${branch}`, later]);

  for (const root of roots) {
    for (const [ref, commit] of [[branch, later], [original, original]]) {
      for (const base of ["https://github.com/example/skills/blob", "https://raw.githubusercontent.com/example/skills"]) {
        const link = `${base}/${ref}/${catalogFile(root)}`;
        await t.test(link, async () => {
          const draft = await stageLocalGithub({ PACKDECK_HOME: path.join(home, "library") }, repo, link, { entry: "gdrive" });
          assert.strictEqual(draft.kind, "import");
          assert.equal(draft.subpath, path.posix.join(root, plugin));
          assert.equal(draft.commit, commit);
        });
      }
    }
  }
});
