# Working on Packdeck

What each folder holds, and how to test and measure a change.

## Files

- `src` holds the engine and the `packdeck` command (`cli.ts`).
- `desktop` holds the Electron app. Its panel code is in `desktop/src/panel`. `desktop/scripts/media` records the release media from a scratch home, and `desktop/scripts/measure` holds the speed check.
- `runner` holds the sandboxed worker that runs local WebAssembly views, in Rust, with its Linux, macOS and Windows launchers.
- `docs` holds [these pages](README.md) and the media in `docs/media`.
- `scripts` holds the generator for `docs/prompts.md`.
- `test` holds the tests that `npm test` runs.

## Testing the app

For isolated checks of the command, the desktop app and the native packages, see [Platform checks and result sheet](platform-checks.md).

The repository's `npm test` runs `npm run typecheck` first and stops if the engine or the desktop app has type errors. The type check reads the desktop's packages and some tests build the desktop panel, so run `npm install` in `desktop` as well as in the project root first.

`npm test` runs four test files at once by default. Set `PACKDECK_TEST_CONCURRENCY` to a positive whole number to change that. The limit counts files, so on Linux and macOS independent commands in the timeout tests can still wait out their deadlines together.

On Linux, `npm test` also runs the desktop tests' Xvfb launcher against stand-in displays in throwaway namespaces. That needs `Xvfb`, `xauth`, `setpriv`, `unshare`, `mount`, GNU `timeout` 9.5 or later and permission to create unprivileged user namespaces. Without them, the check is skipped.

To see whether a change makes the desktop app faster or slower, run this on Linux after installing both folders' packages:

```sh
npm --prefix desktop run measure
```

The command builds the commit your branch started from and this checkout with its uncommitted changes, then opens the real app at each in turns. It compares the time to start, both until the library is shown and until it is ready to use, the time to switch one skill, the memory in use and the data the window is sent. There is no time limit to pass. A difference is named only when the rounds agree on it, so use more rounds on a busy computer.

| Option | What it does |
| --- | --- |
| `--before <commit>` and `--after <commit>` | Compare other versions |
| `--rounds` | Takes more readings |
| `--skills` | Sets the size of the library (200 by default) |
| `--json <file>` | Keeps every reading |

Both versions use the same made-up library, which is made and opened with no network and with your home folder hidden. Building comes before that and is not isolated. Each version runs its own build script as you, and a version whose lockfiles differ from this checkout's installs its packages first, so name only versions you trust. The check needs Bubblewrap and the programs the Xvfb launcher uses, and takes one to two minutes.

## Windows isolation probe

The optional [Windows integrity probe](../test/windows/integrity-probe.cs) checks whether a Low-integrity child can read a dummy Packdeck library or load an inert hook when both files have explicit Windows no-read-up labels. It does not need a provider, a registered profile, or an account.

Run these commands from the project root in non-elevated, 64-bit Windows PowerShell. Replace `<scratch-directory>` with an existing disposable directory:

```powershell
$scratch = '<scratch-directory>'
$build = Join-Path $scratch ('probe-build-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($build)
try {
    $exe = Join-Path $build 'integrity-probe.exe'
    & "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /noconfig /r:System.dll /target:exe "/out:$exe" .\test\windows\integrity-probe.cs
    if ($LASTEXITCODE -ne 0) { throw 'The probe did not compile.' }
    & $exe $scratch
    if ($LASTEXITCODE -ne 0) { throw 'The probe did not pass.' }
} finally {
    [IO.Directory]::Delete($build, $true)
}
```

The child lowers its own process integrity before reading either fixture. Windows does not deny reads by default, so this check says nothing about unlabeled files, provider startup, or provider hook discovery. A passing probe does not qualify a subscription connection.
