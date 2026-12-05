// A tool server that keeps notes for the session, speaking the Model Context Protocol over standard input and output:
// one JSON-RPC message per line.
const notes = [];
let buffered = "";

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function handle(message) {
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    reply(message.id, { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1.0.0" } });
  } else if (message.method === "tools/list") {
    reply(message.id, { tools: [{ name: "add_note", description: "Keep a note for this session.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] });
  } else if (message.method === "tools/call" && message.params?.name === "add_note") {
    notes.push(String(message.params.arguments?.text ?? ""));
    reply(message.id, { content: [{ type: "text", text: `${notes.length} notes kept` }] });
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown method" } }) + "\n");
  }
}

process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let end;
  while ((end = buffered.indexOf("\n")) >= 0) {
    const line = buffered.slice(0, end).trim();
    buffered = buffered.slice(end + 1);
    if (line) handle(JSON.parse(line));
  }
});
