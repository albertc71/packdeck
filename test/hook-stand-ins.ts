// Starts a stand-in script that the system runs directly, such as a hook or a terminal. A #! line has no quoting, so a
// space in Node's path would end the program's name there. sh reads the second line and starts Node by its quoted path;
// Node reads that line as a string and a comment, so the same file also runs where Node opens it, as on Windows.
export const nodeLaunchLines = `#!/bin/sh\n":" //; exec "${process.execPath}" "$0" "$@"\n`;
