# Packdeck platform checks

Run only reviewed code. Use the launcher, **not** a test file, `npm test` or an installer directly on a personal desktop. The test can write settings and launch programs. A different `HOME`, a VM snapshot or a network proxy alone is not isolation. Use an empty unprivileged identity, no agents or sign-ins, private display, no shared clipboard, folders, microphone, host services or key stores. Never use the real Antigravity program, even to check its version. Disposable stand-ins in the existing tests are intentional.

**Current limits:** Linux has a verified isolation adapter, and a Linux x64 host can run `guards`, `cli`, `smoke`, `full`, `installed`, `portable` and `broad` in a disposable Windows 11 guest (below). An Apple silicon Mac can run `guards`, `cli`, `smoke`, `full`, `installed` and `broad` directly on the host only when the caller explicitly passes `--unisolated-mac-host` (below): those runs are **not** isolated and record `CHECK unisolated-host`, never `CHECK contained`. Bare `platform/check.py` on macOS and GitHub-hosted `macos-26` (26.7.3) and `xcode-27` (27.0.1) arm64 runners stay blocked before running project code: live probes proved macOS's built-in Seatbelt sandbox and `pf` firewall cannot enforce private trial-only loopback (details below), standard hosted images do not supply a private desktop or nested Mac VM, and Apple's virtualization framework sets a 4 GB minimum for a macOS 26 guest that cannot run safely on an 8 GB Mac. The instructions below for blocked targets are prerequisites and a test protocol, not working coverage. Do not remove a guard to run them.

## Prepare once, run offline

Use a clean checkout on the target's native filesystem, Git, Python 3.11+, and the official Node 24 distribution including npm on PATH (not a version-manager shim). From the project root:

```sh
python3 -B platform/prepare.py /path/to/new-cache --broad
python3 -B platform/check.py /path/to/new-cache smoke
python3 -B platform/check.py /path/to/new-cache full
python3 -B platform/check.py /path/to/new-cache broad
```

Use a new empty **destination name** outside the checkout for each OS, CPU, Node and lockfile combination. Preparation needs public npm and GitHub downloads, and for a Windows cache Microsoft's and, with `--broad`, the pinned Node.js archive from nodejs.org. A Mac cache, the default when preparing on a Mac, takes no Rust: the Mac build compiles no native code. Linux `--broad` also stages the worker crates from crates.io using Cargo.lock SHA-256 digests. Both `full` and the offline distribution build need `--broad` preparation and, on Linux, a native GNU Rust toolchain (tested with Rust 1.100.1), a C compiler and binutils. It reads only the lockfiles, downloads registry tarballs by URL, verifies each SHA-512 digest, and stages Electron and (with `--broad`) builder archives. No project scripts run in that step. Take Rust and Cargo from PATH, or add `--rust` to the Linux x64 preparation when the host has none: it downloads the official Rust 1.100.1 compiler, Cargo and standard library archives, checks each against a SHA-256 digest pinned in `platform/prepare.py` and unpacks only their regular files into the cache. The launcher then mounts that copy read-only in place of any Rust on PATH, keeps it read-only under the trial's own cache folder too, and never runs it outside the boundary, and the toolchain goes when the cache is deleted. Protect the cache like code. Do not reuse an interrupted cache. Disconnect the guest before the second command. Each run copies the files and modes from the named HEAD commit (never working edits) and the staged cache, removes the trial afterwards, and runs `npm ci` and `npm --prefix desktop ci` offline, including required install scripts. A missing archive is a block, not permission to reconnect.

* `guards` exercises the containment and evidence checks alone. A controller listens outside the boundary and verifies it answers. A child must fail to reach it before running project tests. A second, reachable listener inside must make that same guard reject the run. The guards must all run and pass. The isolated Electron drivers tell Chromium to refuse its spelling dictionary host locally, before it can query DNS. They detect ignored denied routes and hostname lookups through an unreachable test resolver. Only Chromium’s failed UDP IPv6 source-address lookup (no packet) is distinguished from a request, by matching each individual failed socket call against namespace counters. After workers exit, default-home decoys and the trees containing them must survive without new entries. The root test runner moves `HOME` to a disposable scratch folder and fails if any of those default agent folders appears there; the launcher's decoys still guard the trial home.
* `cli` needs only the root install. Prepare with `--cli` instead of `--broad` to skip all desktop downloads. It links with `npm link` into a disposable prefix. From a Unicode folder outside the checkout, `packdeck` (`packdeck.cmd` on Windows) adds a local pack, creates Daily and adds the pack to it.
* `root` runs only the root test files you name, on Linux only, inside the boundary the `full` round's root suite runs in. Like `cli` it needs only the root install, so prepare with `--cli`; it needs no Electron, Rust, compiler or `strace`. Commit first: it runs the files as committed at HEAD and refuses any other name. It skips the type check, which waits for `full`. So does any file that needs the desktop packages, such as one importing `test/panel-setup.ts`, or the built worker: here it ends in `CHECK failed root` whatever the sandbox does. A pass covers the named files, never the root suite.

  ```sh
  python3 -B platform/prepare.py /path/to/new-cache --cli
  python3 -B platform/check.py /path/to/new-cache root test/first.test.ts test/second.test.ts
  ```
* `smoke` also builds and opens the source window. Check the palette, enable Daily, quit normally, change an unrelated Codex setting, reopen the same profile, and restore. Require the original Unicode CRLF settings bytes, private POSIX mode, retained later edit and a second clean exit. Cleanup signals or taskkill are not quit evidence.
* `full` includes the type check of the engine and the desktop app, followed by the current root `npm test`, desktop `test:icons`, `test:ui` and `test:e2e` (`test:e2e:xvfb` on Linux). On Linux it builds the native worker before the root suite so the CLI route and link parser checks and the desktop local view journey all run. These include file locks, native access controls and platform-specific process cases. Do not substitute a frozen filename list or fixed test total. On Linux, `--root-shard <I/N>` runs only shard `I/N` of the root suite (`--test-shard=<I/N>`); shard `1/N` also runs the desktop stages, while shards `2/N..N/N` stop after the root suite and containment checks.
* `unpacked` on Linux builds both formats and runs the matching unpacked app, flags and packaged tests. On Linux, both build modes report Rust and Cargo versions and SHA-256 for Cargo.lock, the packaged worker and its client. They run `node runner/test/package.mjs` on that pair with no skips allowed. It also fails when the packaged app links a library that no dependency of the deb is known to bring; check a new library's package on bare Debian and Ubuntu systems before adding it to `build.deb.depends` in `desktop/package.json` and to the list in `desktop/platform/packages.mjs`. Unpacked results never prove AppImage or deb installation.
* `broad` includes full suites and `npm --prefix desktop run dist` on the build OS. No publishing, credentials, signing identity, notarisation or release change. On macOS, `broad` builds the unsigned DMG, mounts it, copies the app out and checks and tests that copy. On Linux, keep build, direct launch, unpacked flags and installation separate; `installed` consumes an already approved candidate without rebuilding it. On Windows, `broad` builds the unsigned NSIS installer offline and tests per-user installation, optional in-place upgrade from `--upgrade-from`, fuse checks, smoke/`e2e` and clean uninstall on that build in the same disposable guest round.

A Linux round can run inside a memory limit, for example:

```sh
TMPDIR=/path/on/disk PACKDECK_TEST_CONCURRENCY=1 systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0 python3 -B platform/check.py /path/to/new-cache full
```

The launcher shows the boundary the lowest `memory.max` or `memory.high` above zero that is set on the round or on any group around it, read-only, so each Node process sizes its heap to that limit instead of the whole computer's memory. Test files that run at once share the limit but each size their heap as if they had it alone, so set `PACKDECK_TEST_CONCURRENCY` lower when the limit is small: a 2 GB limit ended a round with the default four files at once, and a round with one file at a time finished inside it. This needs cgroup v2 mounted at `/sys/fs/cgroup`, as systemd mounts it, with the round's path in `/proc/self/cgroup` found under that folder. With no limit set it shows neither file. With cgroup v1, or where the mount and the path do not match, as in some containers, the launcher can miss a limit: the round then starts as if none were set, while the kernel still enforces it. The limit covers everything the round starts, and files on a memory-backed `/tmp` count against it, so point `TMPDIR` at a folder on disk for the trial's copy.

Sending `SIGTERM` to the native Linux launcher stops the round and removes its own temporary copy before the launcher exits with that signal. `SIGKILL` cannot run cleanup.

A round has a time limit, 90 minutes on Linux, in the Windows guest, and on the macOS host, and the controller passes it to the check. The launcher also passes `PACKDECK_TEST_CONCURRENCY` into the boundary, the Windows guest, and the macOS host. Each stage command stops after 30 minutes, except root in the Windows guest with `PACKDECK_TEST_CONCURRENCY=1`: one worker there needs longer, so root may use whatever is left of the round. The check keeps a two-minute reserve: it counts the round from its own start, which comes a little after the controller's, and stops each stage two minutes before that count runs out. A stage that runs out of time then prints `CHECK timeout <stage>` before `CHECK failed <stage>` instead of the round ending with nothing reported. A controller that passes no round length gets a 90-minute count and only `CHECK failed <stage>`, since it does not accept the timeout record. A stage that runs out of time fails even if its command then exits cleanly.

## Exact files

Record the final clean Git revision and SHA-256 before reuse, independently of the test. Use `sha256sum`, `shasum -a 256` or `Get-FileHash -Algorithm SHA256`. Keep the manifest outside the checkout beside the files. Replace the placeholders; digests are lowercase. Only AppImage needs the `unpacked` member (the matching executable from `linux-unpacked`, not a second build).

```json
{
  "revision": "<40 hex characters>",
  "kind": "AppImage",
  "package": {"path": "Packdeck.AppImage", "sha256": "<64 hex characters>"},
  "unpacked": {"path": "linux-unpacked/packdeck-desktop", "sha256": "<64 hex characters>"}
}
```

For Windows (`"kind": "exe"`), an optional `"upgradeFrom"` entry names a previous released NSIS installer to test an in-place upgrade before the candidate smoke check:

```json
{
  "revision": "<40 hex characters>",
  "kind": "exe",
  "package": {"path": "Packdeck-Setup.exe", "sha256": "<64 hex characters>"},
  "upgradeFrom": {"path": "Packdeck-Setup-0.2.0.exe", "sha256": "<64 hex characters>"}
}
```

```sh
python3 -B platform/check.py /path/to/new-cache installed --manifest /path/to/candidate.json
```

`kind` is `AppImage`, `deb`, `exe` (NSIS installer) or `dmg`. The runner mounts the staged files and manifest read-only, checks the staged hash before use, sets `PACKDECK_DESKTOP_EXE` to the actual app and runs package tests and the linked journey. Never pass Setup as the app. The Windows test uses a new per-user destination. For deb, install the exact file first in an approved clean guest; compare the installed binary, ASAR, worker and client with that file and run the worker suite against the installed pair. For AppImage, check the six fuses on the paired unpacked file and match its hash to the running Electron process. Run the AppImage directly with FUSE and sandboxing intact. A separate runtime PID cannot prove Electron’s normal exit, so that check fails closed. Extraction and `--no-sandbox` are not substitutes. On a Mac, mount read-only, copy the bundle outside the checkout, eject and test the copy, including Command+K and Quit. Reuse **one** DMG on both versions only when transfer is separately authorised and free. Another build is a different candidate.

## Desktop runs, after separate setup approval

Use one clean KVM snapshot at a time (start with 4 vCPU, 8 GiB; allow 100 GB on Windows). Use an isolated console, not a shared host session. Stage only approved files and verify the hashes inside. Keep the test identity away from personal files, credentials, devices, agents and processes. Disconnect the network, prove the boundary, and revert after each app. A guest is not proof of physical hardware.

**Linux x64.** Require Bubblewrap with unprivileged user, mount, network and PID namespaces, `strace` with `--seccomp-bpf` and socket decoding, Xvfb, XKB data, xauth, libxcb 1.16 or later, setpriv, unshare, mount, script, iproute2’s `ss`, GIO’s gvfs module, Python, Git, GTK/NSS/audio libraries and a working Electron sandbox inside Bubblewrap; on Ubuntu 26.04 that takes the AppArmor change the hosted workflow makes, described below. The launcher checks `/usr/bin/timeout` then `/usr/bin/gnutimeout` (Ubuntu 26.04) for GNU 9.5 or later. Set `PACKDECK_TIMEOUT_BACKPORT=1` only after independently verifying both timeout fixes on that binary. The launcher exposes selected tools, not the host PATH or login shell. For the worker build it also mounts GCC's own helper folder read-only where the distribution keeps one, `/usr/libexec/gcc` on Debian and Ubuntu, since the linker plugin lives there. Confirm the isolated run reports only loopback, no agent lookup, protected decoys and a private display. Ubuntu and Debian need `dpkg-deb` and a clean installation for the deb check. Run the same AppImage separately on all five distributions. FUSE 2, `/dev/fuse` and permission to mount inside the boundary are required for the legacy runtime. If refused, record blocked; do not relax the boundary. Record actual Wayland vs XWayland on dated Arch/Omarchy and real X11 in a guest separately from Xvfb. Check physical graphics and suspend only on the native host in a clean session.

**Windows x64.** Confirm Windows 11 licence rights, virtual TPM 2.0 and Secure Boot capability first. Use an unlocked standard-user session, Windows Node and NTFS, never WSL or Wine. Windows rounds run from a Linux x64 host, which drives a disposable Windows 11 x64 guest under QEMU/KVM through its control socket and the QEMU guest agent; nothing runs a controller inside Windows. Set the VM up once, separately approved: a launcher script in the VM's folder with `status`, `start --headless`, `stop --force` and `revert clean` commands, a `clean` snapshot, the control socket at `run/qmp.sock` and the agent at `run/qga.sock` in that folder, one automatically signed-in standard user (not an administrator) with a running desktop, and the official Node 24 with npm and Git for Windows installed for all users. Give it no shared folders, clipboard, sound, host USB devices or serial channels besides the agent. Prepare and run from the Linux checkout:

```sh
python3 -B platform/prepare.py /path/to/new-cache --target win32-x64
python3 -B platform/check.py /path/to/new-cache smoke --windows-guest /path/to/vm/launcher
```

Add `--cli` to the preparation for a cli-only cache. Without it, the Windows preparation also stages Microsoft's Visual C++ x64 runtime installer, checked against the SHA-256 digest pinned in `platform/prepare.py`. Electron's installer loads a module built against that runtime, which Windows does not ship, so `smoke`, `full`, `installed`, `portable` and `broad` install it in the guest before the check; the revert removes it, and the `clean` snapshot stays without it. `guards`, `cli`, `smoke`, `full`, `installed`, `portable` and `broad` run in the guest; `unpacked` does not yet. `broad` requires a cache prepared with `--broad`, builds the unsigned NSIS installer offline with `win.signExecutable` set to `false` and no credentials, optionally upgrades in place from `--upgrade-from <exe> --upgrade-from-sha256 <64 hex>`, installs it per-user under `C:\Trial\installed`, checks all six `electronFuses` against `desktop/package.json`, runs the smoke journey and `e2e` suite against the installed `Packdeck.exe`, and confirms clean uninstall. `installed` consumes `--manifest` without rebuilding it (also staging `upgradeFrom` when present to verify an in-place upgrade from v0.2.0 preserves local library, roaming `AppData\Packdeck` user data, and agent settings bytes intact before running the smoke journey, `e2e`, and clean uninstall). Clean uninstall confirms `Packdeck.exe`, all install-directory files, the per-user Uninstall registry entry, installer-created Desktop and Start Menu shortcuts, and app or uninstaller processes are removed while the package journey library, roaming `AppData\Packdeck`, and any upgrade data stay intact. In `installed` and `broad --upgrade-from`, the guest marks `C:\Trial\candidate` read-and-execute only for the trial user before the check starts.

For the no-install Windows route, prepare a Windows cache with `--broad` and run `python3 -B platform/check.py /path/to/new-cache portable --windows-guest /path/to/vm/launcher`. It builds both unsigned files offline, records their hashes, and extracts only the ZIP to a folder with spaces. It runs the packaged journey and desktop E2E suite on the extracted `Packdeck.exe`, including the `packdeck` command shim, and checks that no installer registration or shortcuts appeared. It also runs the keyless release gate and archive verification tests. This round does not install or exercise the NSIS file or test download trust.

Each Windows guest round:

* holds an exclusive lock on `.platform.lock` in the launcher's folder from the first revert to the last, so other adapters that share the VM and take the same lock never start or revert it underneath. It refuses to start while the VM is running.
* reverts to `clean` and starts the VM headless (QEMU `-display none`), so no window opens on the host desktop. Before anything runs it requires that display setting, no VNC or SPICE server, only accepted device types, no inserted disc and only local sockets as character devices. It then deletes every network backend and confirms each one is gone, and refuses a VM whose network listing holds a hub, a filter or anything else it cannot read. The guest has no network at all, not only a blocked one.
* unpacks the staged commit and cache into a new folder that only that user, administrators and SYSTEM can write, and starts the check as that user in their desktop session through a scheduled task with its own home, temporary folder and PATH. It sets that user's connection to direct, with no proxy detection, as the Linux boundary's cleared environment does; Windows detects a proxy by default, and Chromium then looks up the name `wpad`. The check itself confirms the user is not SYSTEM, a service or an administrator, runs at Medium integrity, has no external network interface and cannot open the guest agent's channel.
* traces every process start and end, every Winsock connect and send and every name lookup in the guest as SYSTEM. The host judges the trace, not the check's output. The trial is the task's process, its descendants and anything started from the trial folder. It must make the `guards` canary connect and lookup exactly once and nothing else outside the guest, except Chromium's UDP IPv6 source-address probe, which sends no packet. The trace must lose no events and no trial process may outlive the check. Windows services look names up even offline; their lookups are not the trial's.
* looks at that one task every two seconds until it ends. A look that fails is tried again; 30 failures in a row end the wait. When the wait ends without the check's result, for this or another reason such as the round's time running out, the launcher prints the `CHECK` records the check had written by then, if the guest still lets it read them, and ends with `BLOCKED or FAILED:` and the kind of failure that ended the wait. Such a round never counts as complete, even when the check had finished.
* stops the VM and reverts it to `clean`, whatever happened.

The trace does not attribute a program a Windows service starts at a trial process's request (through WMI, COM or Task Scheduler) unless it runs from the trial folder; such a program still has no network. ICMP and raw sockets are not traced, and there is no network backend for them to use. Check file sharing violations and ACLs under that account. A guest cannot prove consumer setup, shortcuts, NSIS installation or a pre-submission Windows root result, and Windows Server automation cannot either.

**macOS arm64 (unisolated host opt-in).** Apple's `Virtualization.framework` enforces a 4 GB memory minimum for a macOS 26 guest (`memorySizeMin = 4 GiB`), which causes 8/8 GB memory pressure on an 8 GB Apple silicon Mac. Rather than pretending a proxy or `HOME` override is isolation, bare `platform/check.py` still refuses macOS, while an explicit `--unisolated-mac-host` opt-in runs `guards`, `cli`, `smoke`, `full`, `installed` and `broad` directly on an Apple silicon Mac in a disposable scratch workspace. Prepare an offline cache once (which stages `dmg-builder@1.2.5/dmgbuild-bundle-arm64-75c8a6c.tar.gz` and `7zip@1.0.0/7zip-darwin-arm64.tar.gz` for `broad`) and run with an official Node 24 distribution (passed via `--node` or on `PATH` from a directory holding no real `agy`, `claude`, `codex` or `grok` binaries):

```sh
python3 -B platform/prepare.py /path/to/new-cache --broad
python3 -B platform/check.py /path/to/new-cache smoke --unisolated-mac-host --node /path/to/node-24/bin/node
```

Each `--unisolated-mac-host` round:

* refuses to run as root, refuses non-Node-24 binaries or Node directories holding real agent binaries, and refuses to start with less than 15 GiB of free disk.
* stages committed `HEAD` blobs (never working edits) and the offline cache into a private `0700` temporary directory, marks `candidate` read-only for `installed`, and launches `check.mjs` with a scrubbed environment (`HOME` and `TMPDIR` inside the scratch folder, `PATH` limited to the Node 24 `bin` folder and `/usr/bin:/bin:/usr/sbin:/sbin`, excluding `/opt/homebrew/bin` and `~/.local/bin`, and `PACKDECK_UNISOLATED_MAC_HOST=1`).
* verifies `findAgy` returns `null`, places default-home decoys in the scratch `HOME`, and passes `--password-store=basic` and `--use-mock-keychain` to Electron on macOS so offline tests do not touch the login keychain.
* records `CHECK unisolated-host darwin arm64 v24.x.y` (never `CHECK contained`), fails a passing round if any process from the scratch directory outlived the check, kills any lingering trial processes on failure, timeout or interrupt while the scratch directory still exists, detaches any leftover DMG mount, and deletes the scratch workspace whatever happened.

What `--unisolated-mac-host` gives up: the run executes under the signed-in macOS account with access to the live host network, loopback and Aqua desktop (Electron windows open on screen during graphical checks), has no network-attempt trace, does not revert the OS to a clean snapshot, and macOS APIs that ignore `HOME` (such as user defaults writing `com.github.Electron.plist` and `dev.packdeck.desktop.plist`) still write to the signed-in account's real `~/Library` without cleanup. Record Mac result-sheet cells from `--unisolated-mac-host` explicitly as unisolated host runs, never as isolated guest passes. Automated Mac runs do not check Finder, Gatekeeper, native-terminal launch or a downloaded file's first launch.

**Hosted macOS runners (blocked).** Live isolation probes on GitHub-hosted `macos-26` (macOS 26.7.3 arm64) and `xcode-27` (macOS 27.0.1 arm64) runners verified that an ephemeral non-admin `dscl` account in a `launchctl asuser` Background session with `sandbox-exec` and `pf` blocks access to host files, `/Users/Shared`, `/private/var/tmp`, host `AF_UNIX` sockets, `defaults`, host `launchctl` domains, keychains, bidirectional clipboard, AVFoundation microphone capture under `(deny device-microphone)`, `sudo`, Aqua inheritance, and outbound connections to the test host, external test IP and canary domain, with clean account, process and firewall teardown. However, the same live runs proved three macOS limits that keep hosted Mac checks blocked without relaxing the isolation rule:

* **No private trial-only loopback:** macOS has no network namespaces, Seatbelt has no peer-UID loopback filter, and XNU's `pf_socket_lookup` returns `UID_MAX` for inbound TCP `SYN` packets targeting `LISTEN` sockets (even when bound explicitly to `127.0.0.1`). Built-in `pf` therefore cannot permit trial-to-trial `127.0.0.1` connections while blocking trial-to-arbitrary-host and host-to-trial `127.0.0.1` listeners by UID.
* **No Seatbelt non-loopback bind restriction:** under `(deny network-bind)` with `(allow network-bind (local ip "localhost:*"))`, both macOS 26.7.3 and 27.0.1 still allow TCP and UDP `bind()` on `0.0.0.0`, `::`, and the runner's `en0` IPv4 address.
* **No private GUI session or nested Mac VM on standard hosted runners:** `launchctl asuser` on standard GitHub-hosted `macos-26` and `xcode-27` runners provides a `Background` session rather than an unprivileged private `gui/<uid>` Aqua session, and those runners do not supply nested macOS virtualization for a disposable Mac VM.

Keep `macos-26` and `xcode-27` blocked in `platform/hosted.py` and `.github/workflows/platform.yml`, and keep bare `platform/check.py` refusing macOS without `--unisolated-mac-host`: hosted runners cannot supply an isolated Mac guest, and macOS itself gives no per-process loopback isolation.

**Hands-on protocol.** In the approved isolated desktop session, verify installer prompts, shortcuts and launch outside the checkout. Check picker, clipboard, scaling, both themes, palette, search, an in-use file and the error after a denied write. Release the lock, retry, quit normally, and confirm no remaining worker or profile lock. Upgrade from the previous approved file, check library and edits, uninstall and record remaining files. Label simulated upgrades. Track origin metadata and download trust separately; never bypass security prompts. Automated Mac runs do not check Finder, Gatekeeper, native-terminal launch or a downloaded file's first launch.

## Public checks and result sheet

The hosted controller comes from the base revision, with a reviewed directory hash for its first introduction. For that original controller tree only, desktop jobs add `mount` and `ss` to the tool list and `source-only` and `windows-or-mac` to the summary vocabulary without reading proposed Python. Proposed scripts run only inside the sandbox. The public-only workflow uses standard runners, read-only checkout without saved credentials, and no artifact upload except the encrypted CMS failure report from failed `platform` jobs (7-day retention, named per job and shard; `select` and `python-tests` upload nothing). Until the base revision supports `ENCRYPTED_REPORT_FILE`, or when a failure produces no regular encrypted report file in the job's fresh temp directory, the staging step leaves `report-file` empty and upload is skipped. Recheck public/free eligibility before use. Pull requests and merge groups request patched Node 24 on Ubuntu 26.04 x64. Before any job that starts Electron, the workflow unloads Ubuntu's AppArmor profile for Bubblewrap (`bwrap-userns-restrict`) and sets `kernel.apparmor_restrict_unprivileged_userns=0` on the throwaway runner. That profile takes every capability from the programs Bubblewrap starts, so Electron's own sandbox cannot start inside the boundary; `--no-sandbox` is not a substitute. With only the profile unloaded, the restriction would take the capabilities Bubblewrap itself needs. Pull requests run the `full` job, including the root tests and the type check of the engine and the desktop app. They also run the `python-tests` job. When the base revision's controller supports `--root-shard`, the workflow splits `full` into four parallel shard jobs (`1/4` through `4/4`) via `ROOT_SHARD` and `--test-shard`, keeping the 30-minute limit on each stage; shard `1/4` also runs the desktop stages, while every shard keeps offline Bubblewrap isolation, unexpected-skip checks, `CHECK root-shard <I/N>` confirmation, and its own encrypted failure report. When the base revision predates `--root-shard`, the workflow runs one unsharded `full` job. Packaging changes and changed scheduled runs also add an `unpacked` job (not direct installation) plus Node 22.18.0 and 26 CLI coverage. The summary marks Server 2025 x64, macOS 26 arm64 and broader macOS 27 (`xcode-27`) blocked, not passed. No job runs project code on those images. Hosted Linux also reports the direct AppImage check blocked: a capability-free private namespace cannot assume mount permission. Local `broad` still requires actual direct launch. The full job runs the type check of the engine and the desktop app before the root tests; a failure in either fails the job. A label drift, unavailable window, failed probe, unexpected skip, wrong hash, leaked worker, unintended write or missing assertion is not green.

### Tests of the launcher and adapters

The `python-tests` job runs every `platform/test_*.py` file from the proposed revision, on every pull request whatever it changes, and in merge groups and changed scheduled runs. These tests import the proposed controller, so they run in a job of their own, inside Bubblewrap with no network, a cleared environment and a read-only checkout. They use stand-ins for the Windows guest and the Mac host, so a pass does not replace a round on either. Their output is public, unlike a suite's failed test names. The launcher has no mode for these tests, and the rule at the top of this page covers them too: never run them directly on a personal computer. To run them locally, use a disposable, offline Linux environment with Python 3.12+, Git and OpenSSL (older Python passes a run that finds no tests):

```sh
python3 -I -B -m unittest discover -s platform
```

### Failed journeys

The journey behind `source-journey`, `package-journey`, `upgrade-seed` and `upgrade-verify` marks each step before it starts it. When it fails, the check prints `CHECK stopped <stage> <step>` right after `CHECK failed <stage>`, naming the last step marked. No step is named when the journey stopped before its first one, or when its last mark is not on the list. A passing round prints no such record.

The steps come from one fixed list in `desktop/platform/steps.mjs`, and `platform/output.py` accepts only those words, so the public log shows no error text, path or test name. A hosted round reads `platform/output.py` from the base revision: a step added in a pull request is refused there until it is merged, after `CHECK failed <stage>` is already in the log.

| Step | What the journey was doing |
|---|---|
| `boundary`, `files`, `link` | Checking the sandbox, checking or writing the files it starts from, linking the CLI and saving the Daily profile with it |
| `first-start`, `second-start` | Starting the app and connecting to its debugger |
| `first-panel`, `second-panel` | Waiting for the window's page to load |
| `first-profile`, `second-profile` | Opening the Daily profile |
| `first-palette` | Opening and closing the command palette |
| `first-switch`, `first-confirm`, `first-turned-on` | Pressing Daily's switch, confirming it, waiting for the panel to show one profile on |
| `first-saved`, `second-saved` | Reading the settings files the app wrote |
| `later-edit` | Editing an unrelated Codex setting between the two starts |
| `second-kept` | Reading that Daily is still on |
| `second-restore`, `second-turned-off` | Restoring the settings, waiting for the panel to show no profile on |
| `first-close`, `second-close` | Closing the window and waiting up to 60 seconds for the app to exit |
| `first-exit`, `second-exit` | Checking that the app exited normally |
| `first-cleanup`, `second-cleanup` | Disconnecting the debugger and ending what the app left running |
| `results` | Checking that every part of the journey was recorded or, in `upgrade-seed`, saving what the upgrade must keep |

### Private test failures

When a test suite fails (`CHECK failed` with `guards`, `root`, `icons`, `ui`, `worker`, `e2e` or `portable-release`), the repository owner takes the failure. A `root` failure without a test identity can be a type error in the engine or the desktop app; reproduce it with `npm run typecheck`. An `e2e` or `ui` failure without one can be the app's build or, on Linux, the display. Open the failed attempt’s **Platform checks** summary (not its public log) and copy the complete CMS block under **Encrypted test report**, including both delimiter lines, into a local file, or download that failed job's 7-day artifact (`encrypted-test-report-<mode>-node-<node>`, with `-shard-<index>-<total>` when sharded) and extract `encrypted-test-report.pem`, which holds the exact same CMS block. On the owner’s trusted machine, with `report_key` pointing to the separate private key and `report` to that file, use OpenSSL 3 or later outside any proposed checkout:

```sh
if result=$(openssl cms -decrypt -binary -inform PEM -inkey "$report_key" -in "$report"); then
  printf '%s' "$result" | python3 -I -B -m json.tool
fi
```

Match the run, attempt and tested revision before investigating. Treat all names as untrusted data, not commands. Keep the names and any follow-up private. An unexpected skip identifies the rejected test, not an assertion failure. An incomplete report can omit failures. A command that exits without naming a test stays failed and unclassified; do not infer a name from timing. After `CHECK timeout <stage>`, the report holds only the failures that suite reached before its limit stopped it.

Only the encrypted assignment goes into the public summary, not raw test output. Anyone who obtains the private key can read retained reports. Keep it outside tracked files, workflows and test environments. For rotation, a fork or a transfer, review the replacement public encryption certificate in `platform/root-<repository ID>-<owner ID>.pem` on the base branch first. A pull request cannot select its own recipient. Until the base contains the controller and matching certificate, there is no private report. A missing or unusable recipient never enables plaintext output.

A local round, which has no encrypted report, keeps the failed stage's output instead: the standard output and errors of the command that failed, up to the last 4,194,304 characters of each. The launcher writes them to a new file only your account can read, in the system's temporary folder, and prints its path on standard error. The file can name tests and quote their output, so keep it private and delete it when done. A round that passes, or whose failed stage ran no command, leaves no file. A hosted round never writes that plaintext output file; it writes only the encrypted CMS report.

### Results

Expected skips: disconnected Antigravity cases, the tray tests where the offline boundary has no `dbus-daemon` or PyGObject (counted as `disconnected`), tests for another OS's permissions or path separators, job launcher, login shell or process groups, incompatible filesystem case or birth-time semantics and the Windows pseudo-terminal limitation. Outside Linux x64, the isolated worker's tests and the Linux-only `/proc`, Xvfb, tray and account lock tests skip, and a macOS round neither builds nor tests the worker; on Windows, so do tests of POSIX file modes and executable search, tests that need a folder closed to its owner or to every path through it, link tests when the standard account cannot make links, the test of a hook whose program is named through a linked folder, which Packdeck does not resolve there, and on a Node.js older than 26.1 the tests that need `node:ffi`: the Node.js job launcher and the read of a Path from the Windows registry. That registry test also skips on every other system, since only Windows has a registry. Source and AppImage skip the existing packaged-fuse assertion; AppImage still requires the separate unpacked check. Packaged runs omit the eight source-only cases that change individual built JavaScript files. The source run must execute them, except the one that also finds the engine's process in `/proc`, which skips outside Linux. Linux requires the clipboard result on the private Xvfb socket, the display isolation check and the stalled session bus check. Record the count and reason for each class. Treat any unrecognised skip as failed, not a waiver. Do not publish raw logs, paths, stores, machine names or screenshots. Retain only sanitised summaries unless further storage is explicitly authorised and free.

Copy this sheet per candidate. `—` means **not run**, never passed. Replace cells independently with pass, fail, blocked or not applicable and a short reason plus evidence reference. Recheck affected cells after rebuilding. Record date, head, actual tested revision, image/build, OS/CPU, display/session, Node/npm/Git/Electron versions, file and SHA-256, passed/skipped counts and reasons, normal exit, upgrade/removal and gaps beside each row.

| Target | Linked CLI | Source window | Installed / direct | Hands-on | Download trust |
|---|---|---|---|---|---|
| Arch/Omarchy x64 (date) | — | — | AppImage — | — | — |
| Ubuntu 24.04 LTS x64 | — | — | deb — / AppImage — | — | — |
| Ubuntu 26.04 LTS x64 | — | — | deb — / AppImage — | — | — |
| Debian 13 x64 | — | — | deb — / AppImage — | — | — |
| Fedora 45 x64 | — | — | AppImage — | — | — |
| Windows 11 26H2 x64 | — | — | NSIS blocked | — | — |
| macOS 26 arm64 | — | — | copied DMG — | — | — |
| macOS 27 arm64 | blocked | blocked | same DMG blocked | — | — |

Record hosted Windows Server 2025 separately: CLI blocked, window blocked, NSIS blocked. Neither a container, a cross-build nor a waiver fills an installation cell.
