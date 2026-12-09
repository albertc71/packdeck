// A small tool server that reads the release tracker file in the current folder.
const fs = require("node:fs");
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tracker", version: "0.3.0" } } }) + "\n");
  } else if (message.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "open_items", description: "List open release items", inputSchema: { type: "object" } }] } }) + "\n");
  } else if (message.method === "tools/call") {
    const text = fs.existsSync("RELEASE.md") ? fs.readFileSync("RELEASE.md", "utf8") : "no RELEASE.md";
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }] } }) + "\n");
  }
});
