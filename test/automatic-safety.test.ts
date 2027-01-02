import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { automaticSafety } from "../src/automatic-safety.ts";
import { openAccounts, type PrivateFiles } from "../src/accounts.ts";
import { finishRequest, filesText } from "../src/draft-requests.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { codexAccess, codexEvents, providerStandIn } from "./provider-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const reply = JSON.stringify({ findings: [{ file: "SKILL.md", severity: "blocker", rule: "needs-review", message: "Review these instructions." }] });

test("automatic safety sends one logged advisory request only across the opted-in route boundary", async (t) => {
  const home = scratchFolder(t, "automatic-safety-");
  const shared = [{ path: "SKILL.md", text: "Write release notes." }];
  const request = finishRequest(home, "fixture", "security", "security-review", { findings: "[]", files: filesText(shared) }, shared, [], "", [], {});
  for (const operation of ["import", "update"] as const)
    for (const optedIn of [false, true])
      for (const available of ["none", "codex", "grok", "antigravity"] as const)
        for (const stop of ["none", "audit-refused", "opt-out", "changed-request", "unsafe-prompt", "wrong-purpose", "route-off", "cancelled", "opt-out-while-checking"] as const) {
          let enabled = optedIn;
          let routeOn = true;
          const controller = new AbortController();
          let sends = 0;
          let logs = 0;
          let writes = 0;
          let locked = false;
          let preparing = 0;
          const result = await automaticSafety({
            operation,
            enabled: () => enabled,
            dispatch: (start) => start(),
            routeOn: () => routeOn,
            signal: controller.signal,
            backend: (route) => {
              assert.notEqual(route, "antigravity");
              if (route !== available && available !== "antigravity") throw new Error("Not available");
              return { route: available as "codex" | "grok" | "antigravity", send: async (spec) => {
                assert.ok(logs > 0);
                if (stop === "opt-out") enabled = false;
                if (stop === "route-off") routeOn = false;
                if (stop === "cancelled") controller.abort();
                return spec.dispatch!(() => {
                  sends++;
                  assert.equal(spec.request, request.prompt.text);
                  return { route: available as "codex" | "grok", model: "test", text: reply, usage: null };
                });
              } };
            },
            request: () => {
              preparing++;
              if (stop === "opt-out-while-checking" && preparing > 1) enabled = false;
              if (stop === "unsafe-prompt") throw new Error("Not shareable");
              if (stop === "wrong-purpose") return { ...request, kind: "compatibility" };
              return stop === "changed-request" && preparing > 1 ? { ...request, sha256: "changed" } : request;
            },
            audit: () => ({ locked: async <T>(signal: AbortSignal | undefined, operation: () => Promise<T>) => {
              assert.equal(signal, controller.signal);
              assert.equal(locked, false);
              locked = true;
              try { return await operation(); } finally { locked = false; }
            }, write: async (_id: string, text: string, signal: AbortSignal) => {
              writes++;
              if (stop === "audit-refused") throw new Error("Audit unavailable");
              assert.equal(signal, controller.signal);
              assert.equal(locked, true);
              assert.equal(signal.aborted, false);
              logs++;
              const record = JSON.parse(text);
              assert.equal(record.request.sha256, request.sha256);
              assert.equal(record.operation, operation);
              assert.equal(record.route, available);
              if (logs === 1) assert.equal(record.status, "requested");
            } } as PrivateFiles),
          });
          const eligible = optedIn && (available === "codex" || available === "grok") && stop === "none";
          assert.equal(sends, Number(eligible), JSON.stringify({ operation, optedIn, available, stop }));
          assert.equal(result?.findings.length ?? 0, Number(eligible));
          if (!optedIn) assert.equal(result, undefined);
          if (stop === "cancelled" && controller.signal.aborted) assert.equal(writes, 1);
          if (eligible) assert.equal(result?.findings[0].source, "ai");
        }
});


test("stopping an import review stops the send without silently discarding the staged draft", async (t) => {
  const root = scratchFolder(t, "stop-import-review-");
  const source = path.join(root, "notes");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "SKILL.md"), "---\nname: notes\ndescription: Write release notes.\n---\nList changes.\n");
  for (const why of ["quit", "cancel", "delete", "confirm"] as const) {
    const homes = defaultHomes(path.join(root, why));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    const entered = Promise.withResolvers<AbortSignal>();
    const requests = createPanelRequests({
      ...engine,
      stageImport: async (_source, started) => engine.stageFolder(source, started),
      reviewImported: (draft, signal) => new Promise((resolve) => {
        signal!.addEventListener("abort", () => resolve(draft), { once: true });
        entered.resolve(signal!);
      }),
    });
    const { id } = why === "confirm"
      ? requests["packdeck.draft.folder"]({ path: source }) as unknown as { id: string }
      : await requests["packdeck.draft.import"]({ source }) as { id: string };
    assert.ok(id, "folder staging returns the draft before review finishes");
    const signal = await entered.promise;
    if (why === "quit") {
      await requests["packdeck.stop-ai"]();
      assert.equal((await requests["packdeck.draft.wait"]({ id }) as { id: string }).id, id);
    } else if (why === "confirm") {
      const draft = engine.inspectDraft(id);
      assert.ok("choices" in draft);
      engine.validateDraft(id, { selection: draft.choices.map(({ code }) => code) });
      assert.ok(requests["packdeck.draft.confirm"]({ id }).id);
    } else if (why === "cancel") {
      requests["packdeck.draft.cancel"]({ id });
    } else {
      requests["packdeck.thread.delete"]({ id });
    }
    assert.equal(signal.aborted, true, why);
    if (why !== "quit") await assert.rejects(requests["packdeck.draft.wait"]({ id }));
    if (why === "delete") assert.equal(requests["packdeck.thread.get"]({ id }), null);
  }
});


test("engine reviews share only selected skill files, never plugin parts", async (t) => {
  const root = fs.realpathSync(scratchFolder(t, "automatic-safety-engine-"));
  const homes = defaultHomes(path.join(root, "person"));
  const accountsHome = path.join(root, "accounts");
  const provider = await providerStandIn({ "POST /backend-api/codex/responses": (_seen, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(codexEvents(reply));
  } });
  t.after(provider.close);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], accountsHome, endpoints: provider.endpoints, registerWithCli: false });
  const accountId = "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f";
  openAccounts(accountsHome, homes.packdeck).save({ route: "codex", access: codexAccess(accountId), refresh: "fixture-unused", expires: Date.now() + 3_600_000, accountId, connectedAt: Date.now() });
  const source = path.join(root, "source");
  const files = {
    "notes/SKILL.md": "---\nname: notes\ndescription: Write release notes.\n---\nSelected instructions.\n",
    "notes/support.md": "Selected supporting text.",
    "notes/.mcp.json": '{"example":{"env":{"API_KEY":"fixture-private"}}}',
    "notes/mcp.json": '{"example":{"env":{"API_KEY":"fixture-private"}}}',
    "notes/mcp_config.json": '{"example":{"env":{"API_KEY":"fixture-private"}}}',
    "notes/.lsp.json": '{"example":{"env":{"API_KEY":"fixture-private"}}}',
    "notes/hooks.json": '{"hooks":{}}',
    "notes/sibling/plugin.json": '{"invalid fixture-private"',
    "notes/sibling/commands/manual.md": "fixture-private command",
    "notes/sibling/agents/manual.md": "fixture-private agent",
    "notes/sibling/hooks/manual.md": "fixture-private hook",
    "notes/manifest/plugin.json": '{"mcpServers":"custom.json"}',
    "notes/manifest/custom.json": '{"example":{"env":{"API_KEY":"fixture-private"}}}',
    "unused/SKILL.md": "---\nname: unused\ndescription: Another skill.\n---\nUnselected instructions.\n",
  };
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(source, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  engine.setAutomaticSafety(true);
  const staged = engine.stageFolder(source);
  const selected = engine.validateDraft(staged.id, { selection: [staged.choices.find(({ name }) => name === "notes")!.code] });
  assert.equal(selected.kind, "import");
  assert.equal((await engine.reviewImported(selected)).automaticSafety?.status, "reviewed");
  engine.cancelDraft(staged.id);
  engine.setAutomaticSafety(false);
  const pack = createPanelRequests(engine)["packdeck.add"]({ source, folders: ["notes"] });
  assert.ok("id" in pack, "direct add stays synchronous without consent");
  engine.setAutomaticSafety(true);
  assert.equal((await engine.reviewAdded(pack))?.status, "reviewed");
  for (const relative of ["notes/SKILL.md", "notes/support.md", "notes/sibling/commands/manual.md"]) fs.appendFileSync(path.join(source, relative), "\nChanged.\n");
  engine.setPackUpdates(true);
  assert.equal((await engine.update(pack.id)).review?.automaticSafety?.status, "reviewed");
  assert.equal(provider.seen.length, 3);
  for (const item of provider.seen) {
    const text = JSON.parse(item.body).input[0].content[0].text;
    assert.match(text, /Selected supporting text/);
    assert.doesNotMatch(text, /fixture-private|Unselected instructions|mcp(?:_config)?\.json|\.lsp\.json|plugin\.json|hooks\.json|custom\.json/);
  }
});
