/**
 * Compile-time check keeping `@swissspidy/webmcp-lint`'s annotation allowlist
 * in sync with `webmcp-types`'s `ToolAnnotations` dictionary. Lives here
 * because this package already depends on both, keeping `webmcp-lint`
 * dependency-free and `webmcp-types` in a single Dependabot group.
 *
 * When a `webmcp-types` bump adds or removes a key, `pnpm run typecheck` fails
 * here until `SPEC_ANNOTATION_KEYS` in `packages/core/src/annotations.ts` is
 * updated (along with `CdpAnnotations` and `normalizeCdpAnnotations` if CDP
 * exposes it too).
 */
import type { SpecAnnotationKey } from "@swissspidy/webmcp-lint";
import type { WebMCP } from "webmcp-types";

type AssertNever<T extends never> = T;

export type MissingFromCore = AssertNever<Exclude<keyof WebMCP.ToolAnnotations, SpecAnnotationKey>>;
export type ExtraInCore = AssertNever<Exclude<SpecAnnotationKey, keyof WebMCP.ToolAnnotations>>;
