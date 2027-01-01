// The Microsoft Store package: the installer's app files and the typed command in an unsigned appx, which the Store
// signs. It is built apart from the installer and ZIP, whose SignPath build refuses a file it was not told to sign.
const { build } = require("../package.json");
const identity = require("./identity.json");

module.exports = {
  ...build,
  directories: { buildResources: "assets", output: "release-store" },
  extraFiles: [...build.extraFiles, { from: "dist-store/packdeck-cli.exe", to: "packdeck-cli.exe" }],
  win: { ...build.win, target: [{ target: "appx", arch: ["x64"] }] },
  appx: {
    ...identity,
    applicationId: "Packdeck",
    customManifestPath: "store/appxmanifest.xml",
    // Windows 11.
    minVersion: "10.0.22000.0",
    maxVersionTested: "10.0.26100.0",
    backgroundColor: "transparent",
    artifactName: "Packdeck-${version}-store.${ext}",
  },
};
