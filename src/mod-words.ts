// What the commands and the desktop app both say about Claude Code mods. Apart from src/mods.ts because the app's panel
// cannot load a module that reads files.
export const MOD_WARNING = "A mod is code that Claude Code runs with your own access, not in a sandbox: it can read and change your files, run programs and use the network. Packdeck reads where a mod is declared and does not run, block or change it.";

// Why a library pack's mod is not in a profile's plugin.
export const MOD_LEFT_OUT = "Packdeck writes no mods into a profile's plugin";
