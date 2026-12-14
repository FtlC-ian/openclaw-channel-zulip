import type { OpenClawConfig } from "../sdk.js";
import { DEFAULT_ACCOUNT_ID } from "../sdk.js";
import { listZulipAccountIds, resolveZulipAccount, resolveZulipRuntimeAccount } from "./accounts.js";
import { createHash } from "node:crypto";

export type OutboundCredentialRedactorCache = { hash?: string; redact?: (text: string) => string; secrets?: readonly string[] };
const warnedUnresolvedAccounts = new Set<string>();

function warnUnresolvedAccount(accountId: string): void {
  if (warnedUnresolvedAccounts.has(accountId)) return;
  warnedUnresolvedAccounts.add(accountId);
  console.warn("zulip: skipping unresolved outbound credential for account", accountId);
}

function accountIds(cfg: OpenClawConfig): string[] {
  return [...new Set([DEFAULT_ACCOUNT_ID, ...listZulipAccountIds(cfg)])];
}

function compileRedactor(cfg: OpenClawConfig, sendingApiKey: string, apiKeys: Array<string | undefined>, cache: OutboundCredentialRedactorCache): (text: string) => string {
  const password = cfg.gateway?.auth?.password;
  const secrets = [...new Set([sendingApiKey, ...apiKeys, cfg.gateway?.auth?.token,
    typeof password === "string" && password.length >= 16 ? password : undefined]
    .filter((value): value is string => typeof value === "string" && value.length >= 8))]
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  const hash = createHash("sha256").update(JSON.stringify(secrets)).digest("hex");
  if (cache.hash === hash && cache.redact) return cache.redact;
  const pattern = secrets.length ? new RegExp(secrets.map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : undefined;
  cache.redact = pattern ? text => text.replace(pattern, "[redacted]") : text => text;
  cache.hash = hash;
  cache.secrets = secrets;
  return cache.redact;
}

export async function createOutboundCredentialRedactor(cfg: OpenClawConfig, sendingApiKey: string, cache: OutboundCredentialRedactorCache = {}): Promise<(text: string) => string> {
  const accounts = await Promise.allSettled(accountIds(cfg).map(async accountId => {
    try { return await resolveZulipRuntimeAccount({ cfg, accountId }); }
    catch (error) { warnUnresolvedAccount(accountId); throw error; }
  }));
  return compileRedactor(cfg, sendingApiKey, accounts.flatMap(result => result.status === "fulfilled" ? [result.value.apiKey] : []), cache);
}

export function createOutboundCredentialGuard(getConfig: () => OpenClawConfig, sendingApiKey: string): () => (text: string) => string {
  const availableCache: OutboundCredentialRedactorCache = {};
  let resolvedCache: OutboundCredentialRedactorCache = {};
  let fingerprint: string | undefined;
  let generation = 0;
  let available = (text: string) => text;
  const current = () => {
    const cfg = getConfig();
    const nextFingerprint = createHash("sha256").update(JSON.stringify([
      cfg.channels?.zulip, cfg.gateway?.auth, cfg.secrets, process.env.ZULIP_API_KEY,
    ])).digest("hex");
    if (nextFingerprint !== fingerprint) {
      fingerprint = nextFingerprint;
      const refreshGeneration = ++generation;
      const apiKeys = accountIds(cfg).flatMap(accountId => {
        try { return [resolveZulipAccount({ cfg, accountId }).apiKey]; }
        catch { warnUnresolvedAccount(accountId); return []; }
      });
      available = compileRedactor(cfg, sendingApiKey, [...apiKeys, ...(resolvedCache.secrets ?? [])], availableCache);
      const refreshCache = { ...(resolvedCache.redact ? resolvedCache : availableCache) };
      void createOutboundCredentialRedactor(cfg, sendingApiKey, refreshCache).then(redact => {
        if (generation !== refreshGeneration) return;
        resolvedCache = refreshCache;
        available = redact;
      });
    }
    return available;
  };
  current();
  return current;
}

export function neutralizeUntrustedZulipWildcards(text: string): string {
  return text.replace(/@(?=_?\*\*(?:all|everyone|stream|channel|topic)\*\*)/giu, "@\u200b");
}
