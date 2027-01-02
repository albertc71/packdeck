import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { automaticSafety } from "../src/automatic-safety.ts";
import type { PrivateFiles } from "../src/accounts.ts";
import { finishRequest, filesText } from "../src/draft-requests.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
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
            audit: () => ({ write: async (_id: string, text: string) => {
              if (stop === "audit-refused") throw new Error("Audit unavailable");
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
          if (eligible) assert.equal(result?.findings[0].source, "ai");
        }
});


test("stopping an import review stops the send without silently discarding the staged draft", async (t) => {
  const root = scratchFolder(t, "stop-import-review-");
  const source = path.join(root, "notes");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "SKILL.md"), "---\nname: notes\ndescription: Write release notes.\n---\nList changes.\n");
  for (const why of ["quit", "cancel", "delete"] as const) {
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
    const { id } = await requests["packdeck.draft.import"]({ source }) as { id: string };
    const signal = await entered.promise;
    if (why === "quit") {
      await requests["packdeck.stop-ai"]();
      assert.equal((await requests["packdeck.draft.wait"]({ id }) as { id: string }).id, id);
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
