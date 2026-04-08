#!/usr/bin/env bun
/** Quick stats CLI for BrainDB */

import { stmts, db } from "./db.js";

const total = (stmts.total.get() as any).total;
const byType = stmts.stats.all() as any[];

console.log(`\n  BrainDB Stats`);
console.log(`  ━━━━━━━━━━━━━━━━━━━━━━━━`);
console.log(`  Total memories: ${total}`);
console.log();
for (const { type, count } of byType) {
  const bar = "█".repeat(Math.min(count, 40));
  console.log(`  ${type.padEnd(14)} ${String(count).padStart(4)}  ${bar}`);
}

const dbSize = db.prepare(`SELECT page_count * page_size as size FROM pragma_page_count(), pragma_page_size()`).get() as any;
console.log(`\n  DB size: ${Math.round((dbSize?.size || 0) / 1024)} KB`);
console.log();
