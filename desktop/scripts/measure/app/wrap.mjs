// Loads the unchanged built app of the version under test, and records when its window is ready and what it is sent.
import { app, ipcMain } from "electron";

const startedAt = Number(process.env.MEASURE_STARTED_AT);
let start;
let failure;
let sent = [];
let inFlight = 0;
let lastTraffic = Date.now();

// The values are only kept here: measuring their size during a timed action would add the measuring to its time.
function record(name, value) {
  sent.push({ name, value });
  lastTraffic = Date.now();
}

const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, answer) => handle(channel, async (event, ...args) => {
  inFlight++;
  try {
    const value = await answer(event, ...args);
    record(channel === "packdeck:request" ? String(args[0]) : channel, value);
    return value;
  } finally {
    inFlight--;
    lastTraffic = Date.now();
  }
});

// Runs in the window: shown means the first library is drawn, and ready that the window is also no longer busy.
const ready = `new Promise((resolve) => {
  let shown;
  const now = () => performance.timeOrigin + performance.now();
  const isReady = () => {
    if (!document.querySelector("#content button")) return false;
    // The same two steps as for ready below, so the two compare: the drawing is on screen once they have run.
    if (!shown) shown = new Promise((drawn) => requestAnimationFrame(() => setTimeout(() => drawn(now()))));
    return document.querySelector('#app[aria-busy="false"]');
  };
  const painted = () => requestAnimationFrame(() => setTimeout(() => {
    const ready = now();
    new PerformanceObserver((list) => {
      const first = list.getEntriesByName("first-paint")[0];
      if (first) void shown.then((at) => resolve({ ready, shown: Math.min(at, ready), paint: performance.timeOrigin + first.startTime }));
    }).observe({ type: "paint", buffered: true });
  }));
  if (isReady()) return painted();
  const observer = new MutationObserver(() => { if (isReady()) { observer.disconnect(); painted(); } });
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-busy"] });
})`;

app.on("web-contents-created", (_event, contents) => {
  const send = contents.send.bind(contents);
  contents.send = (channel, ...args) => {
    record(channel, args);
    send(channel, ...args);
  };
  contents.once("dom-ready", () => {
    contents.executeJavaScript(ready).then(
      (at) => { start = { ready: at.ready - startedAt, shown: at.shown - startedAt, paint: at.paint - startedAt }; },
      (error) => { failure = error.message; },
    );
  });
});

process.on("message", (ask) => {
  if (ask === "state") return process.send({ start, failure, inFlight, quietFor: Date.now() - lastTraffic });
  const taken = sent;
  sent = [];
  process.send(taken.map(({ name, value }) => ({ name, bytes: Buffer.byteLength(JSON.stringify(value) ?? "") })));
});

await import(process.env.MEASURE_MAIN);
