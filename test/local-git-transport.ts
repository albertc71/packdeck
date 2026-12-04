export function localGitTransport(repo: string, fileUrl = repo) {
  if (process.platform !== "win32") return { protocol: "file", url: fileUrl };

  // Git's Windows file transport launches sh.exe before upload-pack. Use Git's native
  // receiver over pipes; remote-ext quotes literal spaces and percent signs with a percent.
  const directory = repo.replaceAll("\\", "/").replace(/[ %]/g, "%$&");
  return { protocol: "ext", url: `ext::git upload-pack ${directory}` };
}
