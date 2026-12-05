/**
 * Fails when a change to a published package's source carries no changeset.
 *
 *   node scripts/check-changeset.mjs [base-ref]     (default: origin/main)
 *
 * "Published" is every packages/* manifest that is neither private nor at
 * 0.0.0 (not released yet, as in release.yml). Only files
 * under a package's src/ count: tests, docs and dependency bumps ship nothing
 * a changelog needs to mention. A change that really needs no release note
 * says so with an empty changeset: `pnpm changeset --empty`.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const base = process.argv[2] ?? "origin/main";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

let range;
try {
  range = `${git("merge-base", base, "HEAD")}...HEAD`;
} catch {
  console.error(`Cannot find a merge base with ${base}. Fetch it first (actions/checkout needs fetch-depth: 0).`);
  process.exit(1);
}

const published = readdirSync("packages")
  .filter((dir) => {
    try {
      const manifest = JSON.parse(readFileSync(`packages/${dir}/package.json`, "utf8"));
      return !manifest.private && manifest.version !== "0.0.0";
    } catch {
      return false;
    }
  })
  .map((dir) => `packages/${dir}/src/`);

// One entry per change: its status letter and every path it involves, so a
// deletion and both ends of a rename count as source changes too.
const changes = git("diff", "--name-status", "-M", range)
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const [status, ...paths] = line.split("\t");
    return { status: status[0], paths };
  });
const source = [...new Set(changes.flatMap((c) => c.paths).filter((f) => published.some((p) => f.startsWith(p))))];
// Only a changeset this change adds counts; editing a pending one is not a new release note.
const changesets = changes
  .filter((c) => c.status === "A")
  .map((c) => c.paths[0])
  .filter((f) => /^\.changeset\/[^/]+\.md$/.test(f) && f !== ".changeset/README.md");

if (source.length && !changesets.length) {
  console.error("This change touches published source but adds no changeset:");
  for (const f of source) console.error(`  ${f}`);
  console.error("\nRun `pnpm changeset` and pick a bump, or `pnpm changeset --empty` if nothing user-visible changed.");
  process.exit(1);
}
console.log(source.length ? `Changeset present (${changesets.join(", ")}).` : "No published source changed.");
