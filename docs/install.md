# Install Packdeck

How to install the desktop app or the `packdeck` command, and how to run Packdeck from source.

## Requirements

- Windows, macOS or Linux
- Only to [run from source](#run-from-source): [Node.js](https://nodejs.org/) 22.18 or newer, which runs Packdeck's TypeScript files directly, and the npm that comes with it. On a Windows PC that limits PowerShell, use Node.js 26.1 or newer; [Windows PCs that limit PowerShell](agent-commands.md#windows-pcs-that-limit-powershell) says why
- [Git](https://git-scm.com/)

## Download the app

Download the desktop app from the [latest release](https://github.com/albertc71/packdeck/releases/latest) on GitHub:

- **Windows x64:** `Packdeck-Setup-<version>.exe` installs it, and `Packdeck-<version>-win.zip` runs without installing. See [Windows x64 downloads](#windows-x64-downloads).
- **Mac with Apple silicon:** `Packdeck-<version>-arm64.dmg`. See [Install the app on a Mac](#install-the-app-on-a-mac).
- **Linux x64:** `packdeck-desktop_<version>_amd64.deb` for Debian and Ubuntu, or `Packdeck-<version>.AppImage`. The release notes say what each needs.

### Get the packdeck command

To get the `packdeck` command with one of these downloads, without Node.js or a clone of this repository, open **Settings → Advanced → Command line** in the app and press **Install command**. It installs or removes a small `packdeck` launcher for your user account, which runs the desktop app in its headless `--cli` mode. On Windows it also adds the launcher's folder to your user PATH; new terminals are sure to find it once you sign in to Windows again. On macOS and Linux the app shows the line to add if that folder is not on your PATH. Electron's `runAsNode` fuse stays off. [The packdeck command](#the-packdeck-command) lists what to run next; skip its two `npm` lines, which are for a clone.

The Microsoft Store package for Windows 11 brings the `packdeck` command with it, so it has no setup under Command line and leaves your PATH alone. [The Microsoft Store package](windows-store.md) says what else differs.

## Windows x64 downloads

Use the NSIS installer, or extract the whole of `Packdeck-<version>-win.zip` to a folder and open `Packdeck.exe` there without installing. Keep the other files beside the executable. You need not install Node.js for either; releases after 0.3.0 carry Node.js's own signed `node.exe`, which runs agent commands. The ZIP uses the same user-profile data, `~/.packdeck` library and agent settings as the installed app, so your data does not travel with it. Unsigned builds can trigger SmartScreen warnings, and Smart App Control can block them.

The release workflow also builds an unsigned [Microsoft Store package](windows-store.md) for Windows 11. It is for the Store to sign, not for installing by hand.

## Install the app on a Mac

A release with a Mac download has `Packdeck-<version>-arm64.dmg`, for Macs with Apple silicon, and its SHA-256 in `SHA256SUMS`. Releases up to 0.2.0 have none.

1. Download both files from the [releases page](https://github.com/albertc71/packdeck/releases).
2. In Terminal, in the folder that holds them, run `shasum -a 256 --check --ignore-missing SHA256SUMS`. Go on only if it prints `OK` for the disk image.
3. Open the disk image and drag **Packdeck** to **Applications**.

The app is not signed with an Apple Developer ID or notarized, so macOS blocks it the first time. To let it open:

1. Open Packdeck from Applications. macOS warns that it was not opened. Click **Done**, not **Move to Bin** (**Move to Trash** on some Macs). Done only closes the warning; the app does not open yet.
2. Choose Apple menu > **System Settings**, click **Privacy & Security** and go to **Security**.
3. Click **Open Anyway**. The button stays for about an hour after you try to open the app.
4. If macOS warns you again, confirm that you want to open the app. Then enter your login password and click **OK**. Packdeck opens, and from then on it opens like any other app.

Apple explains this in [Open a Mac app from an unknown developer](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac). A Mac managed by an organisation may not allow it.

Local code views stay off on macOS. [Local code plugins](plugins.md#local-code-plugins) can be approved only in the Linux x64 desktop app.

## Run from source

Use this on a system with no download, such as a Mac with an Intel chip, or to work on Packdeck. Get the source:

```text
git clone https://github.com/albertc71/packdeck.git
cd packdeck
```

### The packdeck command

```text
npm ci --omit=dev                           # installs the SVG and TOML readers for the command
npm link                                    # puts the packdeck command on your PATH
packdeck scan                               # lists the skills your agents already have
packdeck add <github-link-or-folder>        # adds a pack of skills and prints its id
packdeck profile create <profile>
packdeck profile add <profile> --pack <id>
packdeck on <profile>                       # switches the profile's skills on
packdeck restore --dry-run                  # lists what restore would do, and changes nothing
packdeck restore --agent <id> --dry-run     # lists what restoring one agent would do
packdeck restore --switched-off --dry-run   # lists switched-off items to return
packdeck restore                            # restores agent settings; reports entries it could not verify
```

If you ran `npm link` in an earlier copy, run it again so the command starts faster.

### The desktop app

```text
cd desktop
npm install
npm start
```

The app and the command share one library, so a profile you make in one shows up in the other. [desktop/README.md](../desktop/README.md) explains how to build the installers and the Windows ZIP.
