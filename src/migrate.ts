#!/usr/bin/env bun
/**
 * BrainDB Migrator — Import existing MD memory files into SQLite
 *
 * Usage: bun run src/migrate.ts [--input DIR] [--dry-run]
 */

import { readdirSync, readFileSync } from "fs";
import { join, basename } from "path";
import matter from "gray-matter";
import { db, stmts } from "./db.js";

const MEMORY_DIR = process.argv.includes("--input")
  ? process.argv[process.argv.indexOf("--input") + 1]
  : "./memory";

const DRY_RUN = process.argv.includes("--dry-run");

// Type inference from filename prefix or frontmatter
function inferType(filename: string, frontmatter: Record<string, any>): string {
  if (frontmatter.type) {
    const typeMap: Record<string, string> = {
      project: "project",
      feedback: "feedback",
      reference: "reference",
      user: "user",
    };
    return typeMap[frontmatter.type] || "note";
  }

  const name = filename.toLowerCase();
  if (name === "credentials.md") return "credential";
  if (name === "services.md") return "service";
  if (name.startsWith("feedback_") || name.startsWith("feedback-")) return "feedback";
  if (name.startsWith("projekt_") || name.startsWith("projekt-")) return "project";
  if (name.startsWith("issue_")) return "issue";
  if (name.startsWith("reference_")) return "reference";
  if (name.startsWith("osint")) return "reference";
  if (name.includes("fehler") || name.includes("error") || name === "aus-fehlern-lernt-man.md") return "lesson";
  if (name === "known_issues.md") return "issue";
  if (name === "schimpfwort-db.md") return "feedback";
  if (name.startsWith("workflow")) return "reference";
  if (name.startsWith("api-")) return "reference";
  return "note";
}

// Extract importance from content/context
function inferImportance(type: string, content: string): number {
  if (type === "credential") return 5;
  if (type === "service") return 4;
  if (type === "feedback") return 4;
  if (type === "lesson") return 4;
  if (type === "issue") return 3;
  if (type === "project") return 3;
  if (content.includes("KRITISCH") || content.includes("WICHTIG") || content.includes("PFLICHT")) return 5;
  return 3;
}

// Extract tags from content
function extractTags(filename: string, content: string): string[] {
  const tags: string[] = [];
  const name = basename(filename, ".md");

  // From filename parts
  const parts = name.split(/[_-]/).filter(p => p.length > 2);
  tags.push(...parts.slice(0, 3));

  // From common keywords in content
  const keywords = ["brain", "docker", "unraid", "claude", "mistral", "grafana", "security",
    "osint", "irm", "gpu", "ollama", "pihole", "npm"];
  for (const kw of keywords) {
    if (content.toLowerCase().includes(kw) && !tags.includes(kw)) {
      tags.push(kw);
    }
  }

  return tags.slice(0, 8);
}

// Split large files by ## sections (for credentials.md, services.md)
function shouldSplit(filename: string): boolean {
  return ["credentials.md", "services.md", "known_issues.md"].includes(filename);
}

function splitBySections(content: string, baseType: string, filename: string): Array<{ title: string; content: string; type: string }> {
  const sections: Array<{ title: string; content: string; type: string }> = [];
  const lines = content.split("\n");
  let currentTitle = "";
  let currentContent: string[] = [];

  for (const line of lines) {
    const h2Match = line.match(/^##\s+(.+)/);
    const h3Match = line.match(/^###\s+(.+)/);

    if (h2Match || h3Match) {
      // Save previous section
      if (currentTitle && currentContent.length > 0) {
        const text = currentContent.join("\n").trim();
        if (text.length > 10) {
          sections.push({ title: currentTitle, content: text, type: baseType });
        }
      }
      currentTitle = (h3Match || h2Match)![1].replace(/[*_`]/g, "").trim();
      currentContent = [];
    } else {
      currentContent.push(line);
    }
  }

  // Last section
  if (currentTitle && currentContent.length > 0) {
    const text = currentContent.join("\n").trim();
    if (text.length > 10) {
      sections.push({ title: currentTitle, content: text, type: baseType });
    }
  }

  return sections;
}

// ─── Main ───────────────────────────────────────────────────────
console.log(`\nBrainDB Migrator`);
console.log(`Input: ${MEMORY_DIR}`);
console.log(`Dry run: ${DRY_RUN}\n`);

const files = readdirSync(MEMORY_DIR).filter(f => f.endsWith(".md") && !f.includes("sync-conflict") && f !== "MEMORY.md");

let imported = 0;
let skipped = 0;
let split = 0;

const insertMemory = stmts.insertRaw;

const transaction = db.transaction(() => {
  for (const file of files) {
    const fullPath = join(MEMORY_DIR, file);
    const raw = readFileSync(fullPath, "utf-8");

    // Skip empty/tiny files
    if (raw.trim().length < 20) {
      console.log(`  SKIP ${file} (too short)`);
      skipped++;
      continue;
    }

    // Parse frontmatter
    let data: Record<string, any> = {};
    let content: string;
    try {
      const parsed = matter(raw);
      data = parsed.data;
      content = parsed.content.trim();
    } catch {
      content = raw.trim();
    }

    // Skip session journals (too large, handled by cascade)
    if (file.includes("session-journal") || file.includes("session-backup")) {
      console.log(`  SKIP ${file} (session data, handled by cascade)`);
      skipped++;
      continue;
    }

    const type = inferType(file, data);
    const importance = inferImportance(type, content);

    if (shouldSplit(file)) {
      const sections = splitBySections(content, type, file);
      for (const section of sections) {
        const tags = extractTags(file, section.content);
        if (!DRY_RUN) {
          insertMemory.run(section.type, section.title, section.content, JSON.stringify(tags), importance, `migration/${file}#${section.title}`);
        }
        console.log(`  + ${section.type.padEnd(12)} ${section.title.slice(0, 50).padEnd(52)} [${file}]`);
        split++;
      }
    } else {
      const title = data.name || data.title || basename(file, ".md").replace(/[_-]/g, " ").replace(/^(projekt|feedback|issue|reference)\s*/i, "");
      const tags = extractTags(file, content);

      if (!DRY_RUN) {
        insertMemory.run(type, title, content, JSON.stringify(tags), importance, `migration/${file}`);
      }
      console.log(`  + ${type.padEnd(12)} ${title.slice(0, 50).padEnd(52)} [${file}]`);
      imported++;
    }
  }
});

transaction();

console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
console.log(`Imported: ${imported} files`);
console.log(`Split:    ${split} sections`);
console.log(`Skipped:  ${skipped} files`);
console.log(`Total:    ${imported + split} memories`);
if (DRY_RUN) console.log(`\n⚠ DRY RUN — nothing written to DB.`);
console.log();
