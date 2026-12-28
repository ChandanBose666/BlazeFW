/**
 * Strings that are hardly ever meant for a browser. Only formats that name
 * themselves: guessing from randomness would flag hashes and ids. Publishable
 * keys (`pk_live_`, Firebase's `AIza...`) are left out on purpose.
 */
const PATTERNS: [kind: string, pattern: RegExp][] = [
  ["a password in an address", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/"'`$]*:[^\s@/"'`${}]+@[^\s"'`]+/gi],
  ["a private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g],
  ["a Stripe secret key", /\b[sr]k_(?:live|test)_[0-9A-Za-z]{10,}/g],
  ["a webhook secret", /\bwhsec_[0-9A-Za-z+/=]{16,}/g],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["a GitHub token", /\b(?:gh[pousr]_[0-9A-Za-z]{36,}|github_pat_\w{22,})/g],
  ["an npm token", /\bnpm_[0-9A-Za-z]{36}\b/g],
  ["a Slack token", /\bxox[abeoprs]-[0-9A-Za-z-]{10,}/g],
  ["an AI provider key", /\bsk-(?:ant|proj|or)-[\w-]{16,}/g],
  ["a SendGrid key", /\bSG\.[\w-]{16,}\.[\w-]{16,}/g],
];

/** Everything in `code` that looks like a secret, with most of it hidden. */
export function findSecrets(code: string): { kind: string; shown: string }[] {
  const found = new Map<string, string>();
  for (const [kind, pattern] of PATTERNS) {
    for (const [text] of code.matchAll(pattern)) found.set(`${text.slice(0, 8)}...`, kind);
  }
  return [...found].map(([shown, kind]) => ({ kind, shown }));
}
