import { pathToFileURL } from "node:url";
import path from "node:path";
import { codeViews } from "../../src/code-views.ts";
import { homesFromEnv } from "../../src/paths.ts";

export function localViews(resources: string) {
  const views = codeViews(homesFromEnv(process.env).packdeck);
  let review: ReturnType<typeof views.review> | undefined;
  let view: Awaited<ReturnType<typeof views.open>> | undefined;
  let operation: AbortController | undefined;
  function close() {
    review = undefined;
    view = undefined;
    operation?.abort();
    operation = undefined;
  }
  async function request(action: string, value: string) {
    if (action === "list") return views.list();
    if (action === "navigate") return view?.navigate(value);
    if (action === "deny" || action === "off" || action === "remove") {
      try {
        return action === "deny" ? views.deny(value) : action === "remove" ? views.remove(value) : views.switch(value, false);
      } finally { close(); }
    }
    const pending = review;
    close();
    switch (action) {
      case "close": return;
      case "add": return views.add(value);
      case "on": return views.switch(value, true);
      case "review": {
        review = views.review(value);
        return review.scope;
      }
      case "apply": {
        if (!pending || pending.scope.id !== value) throw Error("Review this package again");
        return pending.apply();
      }
      case "open": {
        const current = operation = new AbortController();
        const url = pathToFileURL(path.join(resources, "client.mjs"));
        const client = await import(url.href).catch(() => { throw Error("Code off: the packaged worker is unavailable"); });
        const result = await views.open(value, client.invoke, current.signal);
        if (current.signal.aborted) throw Error("View closed");
        view = result;
        return result.items;
      }
      default: throw Error("Unknown local view request");
    }
  }
  return { close, request };
}
