import type { OpenClawConfig } from "../sdk.js";
import { DEFAULT_ACCOUNT_ID } from "../sdk.js";
import { listZulipAccountIds, resolveZulipRuntimeAccount } from "./accounts.js";

export async function createOutboundCredentialRedactor(cfg: OpenClawConfig, sendingApiKey: string): Promise<(text: string) => string> {
  const accounts = await Promise.all([...new Set([DEFAULT_ACCOUNT_ID, ...listZulipAccountIds(cfg)])]
    .map(accountId => resolveZulipRuntimeAccount({ cfg, accountId })));
  const secrets = [...new Set([sendingApiKey, ...accounts.map(account => account.apiKey), cfg.gateway?.auth?.token, cfg.gateway?.auth?.password]
    .filter((value): value is string => typeof value === "string" && value.length >= 8))]
    .sort((a, b) => b.length - a.length);
  if (!secrets.length) return text => text;
  const pattern = new RegExp(secrets.map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text => text.replace(pattern, "[redacted]");
}

export function neutralizeUntrustedZulipWildcards(text: string): string {
  return text.replace(/@(?=_?\*\*(?:all|everyone|stream|channel|topic)\*\*)/giu, "@\u200b");
}
