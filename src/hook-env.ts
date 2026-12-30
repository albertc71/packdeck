import type { HookRecord } from "./types.ts";

// The same name policy covers host environment scrubbing and configured values in public replies.
const SENSITIVE_ENV_PATTERNS: RegExp[] = [
  /KEY/i,
  /TOKEN/i,
  /SECRET/i,
  /PASSW(?:OR)?D/i,
  /PASSPHRASE/i,
  /CREDENTIAL/i,
  /PRIVATE/i,
  /(?:^|_)AUTH(?:$|_)/i,
  /AUTHORIZATION/i,
  /COOKIE/i,
  /^AWS_/i,
  /^AZURE_/i,
  /^GCP_/i,
  /^GOOGLE_CLOUD_/i,
  /^GOOGLE_APPLICATION_/i,
  /^CLOUDSDK_/i,
  /^GROK_AUTH/i,
  /^XAI_/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE_/i,
  /^GEMINI_/i,
  /^GH_/i,
  /^GITHUB_/i,
  /^GITLAB_/i,
  /^STRIPE_/i,
  /^NPM_CONFIG_.*AUTH/i,
  /^SSH_AUTH_SOCK$/i,
  /^GPG_AGENT_INFO$/i,
  /^INFINITARY_/i,
  /^PACKDECK_JOB_/i,
  /(?:^|_)(?:DATABASE|REDIS|MONGO|POSTGRES|MYSQL|AMQP)_(?:URL|URI)$/i,
  /CONNECTION_STRING/i,
  /(?:^|_)DSN$/i,
];

export function isSensitiveEnvVar(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return SENSITIVE_ENV_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export const REDACTED_HOOK_ENV_VALUE = "[redacted: hook-config env]";

// The raw record still binds the preview hash and supplies the child environment.
export function publicHookRecord(hook: HookRecord): HookRecord {
  if (!hook.env) return hook;
  return {
    ...hook,
    env: Object.fromEntries(Object.entries(hook.env).map(([name, value]) => [
      name, isSensitiveEnvVar(name) ? REDACTED_HOOK_ENV_VALUE : value,
    ])),
  };
}
