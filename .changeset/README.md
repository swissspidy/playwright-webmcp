# Releasing

Packages are versioned with [changesets](https://github.com/changesets/changesets). Run `pnpm changeset` in a pull request that changes a published package and pick a bump; packages in the `fixed` group of [`config.json`](config.json) move together, so one changeset covers them. CI (`scripts/check-changeset.mjs`) fails a pull request that changes a published package's `src/` without one; `pnpm changeset --empty` records that nothing user-visible changed.

How a release runs is described at the top of [`release.yml`](../.github/workflows/release.yml). What it needs that the repository cannot check:

- Each published package on npm lists this repository and `release.yml` as its trusted publisher, allowing staged publishes only. A trusted publisher configuration expires if it is not used within 48 hours of being created, so run a release within that window after creating or recreating one.
- "Allow GitHub Actions to create and approve pull requests" is enabled under Settings → Actions → General, so the action can open the "Version packages" pull request.
- A maintainer approves each staged version with 2FA, under Staged Packages on npmjs.com or with `npm stage approve <stage-id>`; the job summary lists the stage IDs. Approve or reject what a failed run staged before re-running it.
