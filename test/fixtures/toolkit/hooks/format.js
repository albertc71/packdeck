// Reads the hook input and reports which file was edited.
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  const event = JSON.parse(input || "{}");
  process.stdout.write(`formatted ${event.tool_input?.file_path ?? "nothing"}\n`);
});
