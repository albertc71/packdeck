# Windows release signing

The protected Windows release workflow is intended for SignPath Foundation after the project is accepted. It does not publish a GitHub release. It retains the verified installer, the portable `Packdeck-<version>-win.zip`, and `SHA256SUMS` as a workflow artifact for a maintainer to review. After that it builds the unsigned [Microsoft Store package](windows-store.md) and keeps it as a second artifact, `windows-store-package`. The ordinary desktop `dist` command and pull request builds remain unsigned. Extract the complete ZIP and open `Packdeck.exe` without installing. It uses the same user-profile data, `~/.packdeck` library, and agent settings as the installer. Unsigned Windows builds can trigger SmartScreen warnings and can be blocked by Smart App Control.

## Owner setup before a release

1. Verify the `release` environment requires a trusted maintainer's approval, administrator bypass is off, and its deployment rules allow only `v*` tags.
2. Verify the `v*` tag ruleset prevents updates and deletion. A release tag must match the desktop package version. Manual dispatch must select that tag, not a branch. A rerun is refused because GitHub's review history is keyed to the run rather than an individual attempt; start a new run instead.
3. Apply to SignPath Foundation, accept its terms and configure the GitHub connector, a project, a signing policy requiring human approval, and an artifact configuration matching [.signpath/windows-release.xml](../.signpath/windows-release.xml). Configure SHA-256 signing and RFC 3161 timestamps. Set `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`, `SIGNPATH_SIGNING_POLICY_SLUG` and `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` as environment variables, and store `SIGNPATH_API_TOKEN` as an environment secret. Never put the token in the repository.
4. Review and approve the protected GitHub job and each SignPath signing request. A tag or manual dispatch without a protected tag, configured reviewers, disabled bypass, current approval, signing settings or verification tools stops before release output.

The workflow signs the application and allowlisted owned DLLs after its six Electron fuses and embedded ASAR integrity are checked. It signs the generated NSIS uninstaller next and the final installer last. The explicit allowlist names those three Packdeck executables; [desktop/signpath-owned-dlls.json](../desktop/signpath-owned-dlls.json) lists owned DLLs by package-relative path and is currently empty. A change adding an owned DLL must list it and add coverage before that DLL can be released. Unlisted signing targets stop the build. Electron DLLs and other third-party binaries must never be added to the allowlist.

`resources/node/node.exe` is Node.js's own program, signed by the OpenJS Foundation. The workflow never signs it, and stops unless its SHA-256 is the one in [desktop/node-windows.json](../desktop/node-windows.json) in the installed app and in the ZIP.

Both targets use the same application signing result, so the ZIP adds no fourth signing request. SignTool checks the signed output for a trusted publisher, SHA-256 and an RFC 3161 timestamp. The workflow rejects warnings, a tampered installer and an unsigned input. It extracts the ZIP into a disposable directory and checks its app and listed owned DLLs against the signing results, including their signatures. It also installs the candidate in a disposable directory and checks its app, listed owned DLLs and uninstaller. It writes both deliverable hashes to `SHA256SUMS` only after verification. A SignPath rejection, missing SDK, unexpected output, or failed verification stops the workflow rather than producing an unsigned substitute.

The first real signed release still needs a separate networked Windows download check for both distribution forms. A valid signature does not itself guarantee a SmartScreen or Smart App Control result.

## Moving the bundled Node.js

A Node.js security release reaches people using the Windows app only through a new Packdeck release. To move to one:

1. Download `node-v<version>-win-x64.zip` and `SHASUMS256.txt` from `https://nodejs.org/dist/v<version>/`, and check the signature on the sums as [Node.js describes](https://github.com/nodejs/node#verifying-binaries). The version must be 26.1 or newer and offer `node:ffi`.
2. Put the version in `desktop/node-windows.json`, the ZIP's line from the sums as `archiveSha256`, and the line for `win-x64/node.exe` as `executableSha256`.
3. Update the version in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
4. Prepare a new Windows cache with `--broad` and run the packaged app checks in [platform-checks.md](platform-checks.md).
