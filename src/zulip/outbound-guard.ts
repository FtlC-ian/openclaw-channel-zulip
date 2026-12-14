import type { OpenClawConfig } from "../sdk.js";
import { DEFAULT_ACCOUNT_ID } from "../sdk.js";
import { listZulipAccountIds, resolveZulipAccount, resolveZulipRuntimeAccount } from "./accounts.js";
import { createHash } from "node:crypto";

export type OutboundCredentialRedactorCache = { hash?: string; redact?: (text: string) => string; sources?: ReadonlyMap<string, readonly string[]> };
const warnedUnresolvedAccounts = new Set<string>();

function warnUnresolvedAccount(accountId: string): void {
  if (warnedUnresolvedAccounts.has(accountId)) return;
  warnedUnresolvedAccounts.add(accountId);
  console.warn("zulip: skipping unresolved outbound credential for account", accountId);
}

function accountIds(cfg: OpenClawConfig): string[] {
  return [...new Set([DEFAULT_ACCOUNT_ID, ...listZulipAccountIds(cfg)])];
}

function gatewaySources(cfg: OpenClawConfig, previous?: ReadonlyMap<string, readonly string[]>): Map<string, readonly string[]> {
  const sources = new Map<string, readonly string[]>();
  for (const field of ["token", "password"] as const) {
    const value = cfg.gateway?.auth?.[field];
    const id = `gateway:${field}`;
    sources.set(id, typeof value === "string" ? (value.length >= (field === "password" ? 16 : 8) ? [value] : [])
      : value ? previous?.get(id) ?? [] : []);
  }
  return sources;
}

function compileRedactor(sendingApiKey: string, sources: ReadonlyMap<string, readonly string[]>, cache: OutboundCredentialRedactorCache): (text: string) => string {
  const secrets = [...new Set([...(sendingApiKey ? [sendingApiKey] : []), ...[...sources.values()].flat()])]
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  cache.sources = sources;
  const hash = createHash("sha256").update(JSON.stringify(secrets)).digest("hex");
  if (cache.hash === hash && cache.redact) return cache.redact;
  const pattern = secrets.length ? new RegExp(secrets.map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : undefined;
  cache.redact = pattern ? text => text.replace(pattern, "[redacted]") : text => text;
  cache.hash = hash;
  return cache.redact;
}

export async function createOutboundCredentialRedactor(cfg: OpenClawConfig, sendingApiKey: string, cache: OutboundCredentialRedactorCache = {}): Promise<(text: string) => string> {
  const ids = accountIds(cfg);
  const accounts = await Promise.allSettled(ids.map(async accountId => {
    try { return await resolveZulipRuntimeAccount({ cfg, accountId }); }
    catch (error) { warnUnresolvedAccount(accountId); throw error; }
  }));
  const sources = gatewaySources(cfg, cache.sources);
  accounts.forEach((result, index) => {
    const id = `account:${ids[index]!}`;
    const key = result.status === "fulfilled" ? result.value.apiKey : undefined;
    sources.set(id, result.status === "rejected" ? cache.sources?.get(id) ?? [] : key && key.length >= 8 ? [key] : []);
  });
  return compileRedactor(sendingApiKey, sources, cache);
}

export function createOutboundCredentialGuard(getConfig: () => OpenClawConfig, sendingApiKey: string): () => (text: string) => string {
  const availableCache: OutboundCredentialRedactorCache = {};
  let resolvedCache: OutboundCredentialRedactorCache = {};
  let fingerprint: string | undefined;
  let generation = 0;
  let available = compileRedactor(sendingApiKey, new Map(), availableCache);
  const current = () => {
    let cfg: OpenClawConfig;
    let nextFingerprint: string;
    try {
      cfg = getConfig();
      nextFingerprint = createHash("sha256").update(JSON.stringify([
        cfg.channels?.zulip, cfg.gateway?.auth, cfg.secrets, process.env.ZULIP_API_KEY,
      ])).digest("hex");
    } catch {
      console.warn("zulip: outbound credential refresh failed; retaining known credentials");
      return available;
    }
    if (nextFingerprint !== fingerprint) {
      fingerprint = nextFingerprint;
      const refreshGeneration = ++generation;
      const previous = resolvedCache.sources ?? availableCache.sources;
      const sources = gatewaySources(cfg, previous);
      for (const accountId of accountIds(cfg)) {
        const id = `account:${accountId}`;
        const known = previous?.get(id) ?? [];
        let keys = known;
        try {
          const account = resolveZulipAccount({ cfg, accountId });
          if (account.apiKeySource !== "secretRef") keys = account.apiKey && account.apiKey.length >= 8 ? [account.apiKey] : [];
        } catch { warnUnresolvedAccount(accountId); }
        sources.set(id, [...new Set([...known, ...keys])]);
      }
      available = compileRedactor(sendingApiKey, sources, availableCache);
      const refreshCache = { ...availableCache };
      void createOutboundCredentialRedactor(cfg, sendingApiKey, refreshCache).then(redact => {
        if (generation !== refreshGeneration) return;
        resolvedCache = refreshCache;
        available = redact;
      }).catch(() => {
        if (generation !== refreshGeneration) return;
        console.warn("zulip: outbound credential refresh failed; retaining known credentials");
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
