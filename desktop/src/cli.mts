// Gives main.ts the types of ./cli.mjs, which build.mjs bundles from src/cli.ts and leaves out of main.mjs.
// This is not a .d.mts file because skipLibCheck would hide a missing runCli there.
export { runCli } from "../../src/cli.ts";
