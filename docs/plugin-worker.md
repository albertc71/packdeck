# Isolated code worker

**Only [local code plugins](plugins.md#local-code-plugins) you approved and then used can call the transport:** a view you open, a skill you choose to switch, a route you choose for a request or a parser you choose for a link. Installing a pack, including one
containing a `.wasm` file, gives it no code permissions. The internal client
reports why execution is unavailable. It is not a grant API. Missing or damaged
components never select an in-process interpreter or an external command.

## What is distributed

`npm run dist` in `desktop` first builds a fresh `dist-runner`. The distribution
contains `resources/runner/client.mjs` for a trusted host (desktop or CLI),
not a renderer preload. Only native GNU/Linux x86-64 builds include the
`packdeck-worker` executable. The client contains its SHA-256 digest, not a
path or checksum supplied by a plugin. It opens a regular file without following
a final symlink, checks the digest and executes that open inode via `/proc`.
The installation, client and OS must be trusted. This is not protection against
an account owner replacing the installation, a compromised OS or side channels.

There is no public execution command. A host
must bind a desktop grant to the installation, home, exact package bytes,
origin, target, point, permissions and policy; require an enabled record; and
serialize dispatch and withdrawal across processes. Pass only the verified
in-memory module and the contract's approved input. Abort on withdrawal and
recheck the generation before accepting the untrusted object or taking any
action. A matching protocol header **does not** establish continuing consent.
Keep the library lock out of the computation. Never forward a guest result to
another plugin. No host effects, user text, credentials or paths belong in logs.

## Binary contract v1

One active invocation per client and one native execution slot per installation
(Windows: per session); no queue, reuse or retry. Linux transfers the verified
executable as descriptor 3 so the worker can acquire a nonblocking advisory
lock shared by desktop and CLI. The client retains its copy until close; the
worker closes it and every extra descriptor before readiness. An isolated
worker sends `PDL1` only after confinement. Lengths are unsigned little-endian
32-bit counts, excluding the length field. Send exactly two frames then EOF:

1. One binary module, at most 5 MiB. No text format, start function, imports
   (including WASI), threads, shared memory, memory64 or host linker bindings.
2. A message of at most 256 KiB, including its 29-byte header: `PDW1`, one
   byte for view (1), route (2), source (3) or harness (4), a fresh 16-byte
   random operation ID, and a positive little-endian 64-bit generation. The
   nonempty remainder is point-specific input, not an engine request.

Export `memory` and `packdeck_v1(i32) -> i64`. Packdeck writes the payload at
zero and calls once with its byte length. Return the unsigned address in the
high 32 bits and length in the low 32. The worker copies out one payload,
attaches the original header and emits one message frame within the same
256 KiB ceiling. Its payload must round-trip exactly through UTF-8 JSON parse
and `JSON.stringify` as an object. The client rejects duplicate frames,
noncanonical JSON, mismatches, cancellation, abnormal exit or a late result.
A point-specific host must still check the schema and allowed values.

Wasmi limits each instance to 2,000,000 fuel units, one memory of at most
32 MiB, one table of at most 4,096 elements, 128 calls and a 256 KiB value
stack. The two-second wall budget includes validation and result decoding.
On Linux, a checked real-time timer and CPU limit also bound a stalled client. The helper
caps address space at 192 MiB and process stack at 4 MiB and disables core dumps.
`PR_SET_PDEATHSIG` plus a parent PID recheck covers loss during launch. Only
stdin and stdout remain. SIGIO and a zero-time, one-descriptor poll distinguish
reply-channel loss from ordinary write readiness. An empty environment, `no_new_privs`, Landlock ABI 3+
(empty ruleset denying filesystem access) and an x86-64 seccomp allowlist
are mandatory. Only input reads, output writes, anonymous private read/write
allocation, heap management, that bounded poll, signal return and exit are allowed. The worker
checks denial of a directory open before installing seccomp and of a syscall
afterwards. Failure before readiness means no module transfer. Cancellation
kills the worker; the client waits for close. The client never prints guest
payloads or returns OS error text from guest execution.

## Build and verification

Use a trusted native Rust toolchain (tested with 1.100.1), Node 22.18+ and the
locked desktop dependencies. Prepare the caches separately from offline tests:

```sh
cargo fetch --manifest-path runner/Cargo.toml --locked
cd desktop
npm ci
npm run build:runner
```

Cargo builds release mode offline with the lockfile, archive checksums, overflow
checks and abort-on-panic. `runner/Cargo.toml` pins Wasmi 2.0.6, portable
interpreter dispatch, validation and extra checks, without default features.
The [upstream advisories](https://github.com/wasmi-labs/wasmi/security/advisories)
for GHSA-qrr7-2g7f-r9rg, GHSA-g4v2-cjqp-rfmq and GHSA-75jp-vq8x-h4cq list
patched versions including this release. Recheck advisories before shipping,
review the exact lockfile and the normal dependency tree, refresh
[notices](../THIRD_PARTY_NOTICES.md) and rebuild both resources together.
Never download a worker at runtime. Record the toolchain, lockfile and final
binary hashes with the build. A digest does not authenticate the publisher.

For validation use an ordinary account, disposable home and display, a private
network namespace and a controlled executable search path with no real provider
commands. Install dependencies first. From the repository root on Linux:

```sh
npm test
cd desktop
npm run test:e2e:xvfb
npm run build:runner
node node_modules/electron-builder/cli.js --linux --dir --publish never -c.electronDist=node_modules/electron/dist
PACKDECK_DESKTOP_EXE="$PWD/release/linux-unpacked/packdeck-desktop" npm run test:e2e:xvfb
cd ..
node runner/test/package.mjs desktop/release/linux-unpacked/resources/runner
```

The last check includes generation zero, finite recursion on either side of the limit,
post-dispatch cancellation, loss of the reply channel with a live parent and a
competing launch. It uses Python 3 for subreaper observation and missing-kernel-policy
cases. Native probes are independent of the guest: they cannot invoke Wasmi and
use the same confinement function. Expect no readiness without each required
control, a killed orphan with its pipe still open and no file, socket, extra
descriptor or child access. A passing guest alone says nothing about OS denial.

## Targets still blocked

Neither of these native candidates is compiled or distributed by the product
build. For a separate local verification package on a native host only,
`npm run dist:runner:validation` in `desktop` selects the native Rust target,
uses the compiler-reported artifact and puts its client and helper together in
`release/validation` under the app's `resources/runner` (Mac: `Contents/Resources/runner`).
Run `node runner/test/package.mjs <that runner directory>` from the repository
root. A refusal, failed native probe or missing executable is not a pass.
The validation package is not for release; it does not expose a plugin command.
The normal build does not read its directory or configuration. The source does
not establish OS enforcement. Never use a Linux test
or cross-compile as a substitute for the packaged checks below.

- **Windows:** `runner/windows/launcher.cpp` is a broker and suspended child
  entry point for a native MSVC build linked with the Rust static library
  (`cargo rustc --lib --release --locked --offline --crate-type staticlib`).
  The broker specifies only two pipe handles, a fresh per-call capability-free LPAC with
  all-applications-packages opt-out and an atomic one-process kill-on-close
  job. It pins the broker file and compares the suspended image file ID.
  Use an x64 MSVC developer shell with the Windows SDK. Check the actual
  child token, loaded image, handle list, process memory,
  parent death and job closure under an ordinary account. The unsigned per-user
  NSIS install may not provide LPAC read/execute access to runtime files.
  Do not grant access to a user folder to make this work. Native compilation,
  installation ACLs and enforcement remain unverified.
- **macOS:** `runner/macos` supplies a private client and service candidate.
  The macOS 14.4+ validation build uses Clang. Its private client app contains `Contents/XPCServices/dev.packdeck.worker.xpc`
  with the supplied Info.plist, a service linked to the Rust static library
  and only `service.entitlements`. Seal the service first; the client needs
  its final executable digest as the `WORKER_SHA256` string. Both desktop
  and CLI must use that same bundled client, not a global Mach service.
  The client constrains the connection to the service code-directory hash,
  watches its exit status and locks its own executable. The service requires
  a same-team client identifier, clears the launch environment and requires a
  second computation-only sandbox in addition to the exact entitlement set.
  The validation script stages unsealed components only. It does not apply the
  entitlements. Under this build the service must refuse; a differently sealed
  service requires regenerating the client pin before any positive check.
  The current distribution has no signing identity or notarization and only
  resets the outer ad hoc signature. That does not demonstrate a sealed,
  independently sandboxed service. Verify actual entitlements, peer identity,
  container isolation, process limits, denied file/network/process canaries,
  disconnect and one-use termination before integrating. App Sandbox alone
  does not imply no access to its own container. No credential lookup, signing
  or entitlement expansion is part of this build.

For either platform, run independent native and guest journeys on the actual
package, including tamper, missing protections and parent loss, before a
reviewed change can enable that target. No grant or capability is inferred.

**Rollback:** remove the worker and client together by returning to a previously
trusted distribution. Never retain a mismatched pair or reuse grants from a
newer policy. This worker creates no settings, approvals, history or backups;
ordinary packs require no migration.
