// Electron tries to fetch a spelling dictionary on every fresh profile, even with background networking off.
// Refuse that lookup inside Chromium before it can reach the resolver; leave every other hostname observable.
// On macOS, keep Chromium's cookie encryption off the person's login keychain during offline test runs.
export const offlineArgs = process.env.PACKDECK_OFFLINE_CHECK === "1"
  ? ["--host-resolver-rules=MAP redirector.gvt1.com ~NOTFOUND", ...(process.platform === "darwin" ? ["--password-store=basic", "--use-mock-keychain"] : [])]
  : [];
