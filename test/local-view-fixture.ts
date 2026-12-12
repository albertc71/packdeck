import fs from "node:fs";
import path from "node:path";

export const id = "code:profile-groups";
export const manifest = { schema: 1, id, version: "1.0.0", point: "view", permissions: ["skills:status"], destination: "library" };
// A v1 view returning its entire input in order: the ABI passes length at offset zero.
export const echo = Buffer.from([0,97,115,109,1,0,0,0,1,6,1,96,1,127,1,126,3,2,1,0,5,3,1,0,1,
  7,24,2,6,...Buffer.from("memory"),2,0,11,...Buffer.from("packdeck_v1"),0,0,10,7,1,5,0,32,0,173,11]);
export function localPackage(root: string) {
  const folder = path.join(root, "profile-groups");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(folder, "view.wasm"), echo);
  return folder;
}
