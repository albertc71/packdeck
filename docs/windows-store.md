# The Microsoft Store package

The Windows release also builds Packdeck as a Microsoft Store package, `Packdeck-<version>-store.appx`, for Windows 11 on x64. It is the same app as the installer's and the ZIP's. The package is unsigned: the Microsoft Store signs what it publishes, so Windows will not install the file as it comes from the release workflow.

## What differs from the installer's app

- **The `packdeck` command comes with the package.** Windows adds it as an app execution alias when the app is installed and takes it away when the app is removed. Settings has no **Command line** section, and Packdeck never changes your PATH: a PATH entry would outlast the app. Windows lets you switch an alias off under **Settings → Apps → Advanced app settings → App execution aliases**.
- **Saved accounts are kept when you remove the app.** They are in `%LOCALAPPDATA%\Packdeck\accounts`, the same folder the installer's app uses, so both versions see the same sign-ins. Delete that folder yourself to forget them.
- **Window preferences and the last library opened.** Windows normally keeps these in the Store app's private folder and deletes them when you remove the app. If you've already opened the installer's app on the same Windows account, both versions use `%APPDATA%\Packdeck` instead, and removing the Store app leaves that folder in place.

Your library in `~/.packdeck` and your agents' settings are ordinary files in your user folder, as with the installer.

## Why the app starts some programs differently

Windows redirects the new AppData folders that a Store app makes, and those of the programs it starts itself: other programs cannot see them, and removing the app deletes them. So the Store version starts agents, and the PowerShell window that **Test in terminal** opens, outside the package, through the Node.js it carries. It also makes `%LOCALAPPDATA%\Packdeck` that way before it first writes there. Packdeck does not turn this redirection off: the package asks for no capability beyond running as a full-trust desktop app.

## Building it

On Windows, with the Windows SDK 10.0.26100 and the .NET Framework that Windows includes:

```text
cd desktop
npm ci
npm run dist:store
```

The package lands in `desktop/release-store`. Set `ELECTRON_BUILDER_WINDOWS_KITS_PATH` if the SDK's `makeappx.exe` is somewhere else than `C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64`.

The name and publisher the package is built with are in [desktop/store/identity.json](../desktop/store/identity.json). They are test values until the Microsoft Store assigns the real ones. The Store pictures in `desktop/assets/appx` are made from `desktop/assets/icon.svg` by `npm run icons`.

To try a build on a test computer, sign it with a test certificate whose subject is the publisher in that file, and trust the certificate on that computer only.
