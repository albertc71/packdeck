// Prints a one-line deploy summary for the session log.
const input = require("node:fs").readFileSync(0, "utf8");
const event = JSON.parse(input || "{}");
process.stdout.write(`deploy finished in session ${event.session_id ?? "unknown"}\n`);
