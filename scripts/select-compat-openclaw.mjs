import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export function selectCompatOpenClaw(registry, tag, now = Date.now()) {
  const head = registry["dist-tags"]?.[tag];
  if (!/^\d{4}\.\d+\.\d+$/.test(head ?? "")) throw new Error(`Missing stable OpenClaw tag: ${tag}`);
  const line = head.split(".").slice(0, 2).join(".");
  const cutoff = now - 24 * 60 * 60 * 1000;
  const eligible = Object.keys(registry.versions ?? {}).filter(version =>
    /^\d{4}\.\d+\.\d+$/.test(version) && version.startsWith(`${line}.`) &&
    Number(version.split(".")[2]) <= Number(head.split(".")[2]) &&
    Date.parse(registry.time?.[version]) <= cutoff,
  ).sort((a, b) => Number(b.split(".")[2]) - Number(a.split(".")[2]));
  if (!eligible.length) throw new Error(`No eligible OpenClaw release on ${tag} line ${line}`);
  return eligible[0];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const response = await fetch("https://registry.npmjs.org/openclaw");
  if (!response.ok) throw new Error(`npm registry returned ${response.status}`);
  const version = selectCompatOpenClaw(await response.json(), process.argv[2]);
  console.log(`Selected ${process.argv[2]}: ${version}`);
  await appendFile(process.env.GITHUB_OUTPUT, `version=${version}\n`);
}
