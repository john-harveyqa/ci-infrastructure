#!/usr/bin/env node
// CLI entry for @harvieux/verify-guard: `verify-guard <command> [args...]`.
//
// Deliberately nothing but a call. The implementation lives in src/guard.mjs so this file never needs
// an "am I the main module?" check — that check (comparing import.meta.url to process.argv[1]) is
// false when the bin is reached through pnpm's node_modules symlinks, and a guard that silently does
// nothing and exits 0 would turn `pnpm verify` into a no-op. See docs/LOCK-CONTRACT.md.
import { run } from "./src/guard.mjs";

run(process.argv.slice(2)).then((code) => process.exit(code));
