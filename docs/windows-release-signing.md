# Windows release signing

The protected Windows release workflow is intended for SignPath Foundation after the project is accepted. It does not publish a GitHub release. It retains the verified installer and `SHA256SUMS` as a workflow artifact for a maintainer to review. The ordinary desktop `dist` command and pull request builds remain unsigned.

## Owner setup before a release

1. In repository settings, create the `release` environment. Add at least one trusted maintainer as a required reviewer and turn off administrator bypass. Configure its deployment rules to allow the release tags.
2. Protect `v*` release tags with a ruleset. A release tag must match the desktop package version. Manual dispatch must select that tag, not a branch. A rerun is refused because GitHub's review history is keyed to the run rather than an individual attempt; start a new run instead.
3. Apply to SignPath Foundation, accept its terms and configure the GitHub connector, a project, a signing policy requiring human approval, and an artifact configuration matching [.signpath/windows-release.xml](../.signpath/windows-release.xml). Configure SHA-256 signing and RFC 3161 timestamps. Set `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`, `SIGNPATH_SIGNING_POLICY_SLUG` and `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` as environment variables, and store `SIGNPATH_API_TOKEN` as an environment secret. Never put the token in the repository.
4. Review and approve the protected GitHub job and each SignPath signing request. A tag or manual dispatch without a protected tag, configured reviewers, disabled bypass, current approval, signing settings or verification tools stops before release output.

The workflow signs the application and allowlisted owned DLLs after its six Electron fuses and embedded ASAR integrity are checked. It signs the generated NSIS uninstaller next and the final installer last. The explicit allowlist names those three Packdeck executables; [desktop/signpath-owned-dlls.json](../desktop/signpath-owned-dlls.json) lists owned DLLs by package-relative path and is currently empty. A change adding an owned DLL must list it and add coverage before that DLL can be released. Unlisted signing targets stop the build. Electron DLLs and other third-party binaries must never be added to the allowlist.

SignTool checks the signed output for a trusted publisher, SHA-256 and an RFC 3161 timestamp. The workflow rejects warnings, a tampered installer and an unsigned input, installs the candidate in a disposable directory, compares its application and uninstaller with their signed inputs, and hashes the final installer only after verification. A future SignPath rejection, missing SDK, unexpected output, or failed verification stops the workflow rather than producing an unsigned substitute.

The first real signed release still needs a separate networked Windows download check. A valid signature does not itself guarantee a SmartScreen or Smart App Control result.
