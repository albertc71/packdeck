// Electron tries to fetch a spelling dictionary on every fresh profile, even with background networking off.
// Refuse that lookup inside Chromium before it can reach the resolver; leave every other hostname observable.
export const offlineArgs = process.env.PACKDECK_OFFLINE_CHECK === "1"
  ? ["--host-resolver-rules=MAP redirector.gvt1.com ~NOTFOUND"] : [];
