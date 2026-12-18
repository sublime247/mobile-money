#!/usr/bin/env node
/**
 * Broken internal link & MDX frontmatter checker for docs-portal/ and developer-portal/.
 *
 * Checks:
 *  1. Every .md/.mdx file under docs-portal/ and developer-portal/ has valid YAML frontmatter
 *     with at least a non-empty `title` field (excluding README.md files).
 *  2. Every relative internal markdown link resolves to an existing file (supporting implicit
 *     .md/.mdx extensions and index files) and, when a #fragment anchor is present, resolves
 *     to a valid heading slug in the target document.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const IGNORED_DIRS = new Set([
  "node_modules",
  ".docusaurus",
  "build",
  ".git",
  "dist",
]);

/**
 * Recursively collects all .md and .mdx files under a directory.
 */
export function collectMarkdownFiles(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return [];
  }

  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath));
    } else if (entry.isFile() && /\.(md|mdx)$/i.test(entry.name)) {
      results.push(fullPath);
    }
  }

  return results;
}

/**
 * Parses YAML frontmatter delimited by `---` at the start of a markdown/MDX file.
 */
export function parseFrontmatter(content) {
  const normalized = content.replace(/^\uFEFF/, "");
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { valid: false, error: "Missing or unclosed YAML frontmatter block", data: {} };
  }

  const block = match[1];
  const data = {};
  const lines = block.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Allow indented continuation lines for YAML lists/objects
    if (/^\s+/.test(rawLine)) continue;

    const kvMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      return {
        valid: false,
        error: `Malformed frontmatter line ${i + 2}: "${rawLine}"`,
        data,
      };
    }

    const key = kvMatch[1];
    const value = kvMatch[2].replace(/^["']|["']$/g, "").trim();
    data[key] = value;
  }

  if (!data.title || data.title.length === 0) {
    return {
      valid: false,
      error: 'Frontmatter must include a non-empty "title" field',
      data,
    };
  }

  return { valid: true, error: null, data };
}

/**
 * Strips fenced code blocks and inline code spans so link/heading extraction
 * ignores code examples.
 */
function stripCodeBlocks(content) {
  return content
    .replace(/^---[\s\S]*?---\r?\n/, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/~~~[\s\S]*?~~~/g, "")
    .replace(/`[^`\n]+`/g, "");
}

/**
 * Converts a markdown heading into a GitHub/Docusaurus/Mintlify-compatible anchor slug.
 */
export function slugifyHeading(heading) {
  return heading
    .replace(/<[^>]+>/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Extracts all heading slugs (including explicit {#custom-id} anchors) from markdown content.
 */
export function extractHeadingSlugs(content) {
  const cleaned = stripCodeBlocks(content);
  const slugs = new Set();
  const counts = new Map();
  const headingRegex = /^#{1,6}\s+(.+?)\s*$/gm;

  let match;
  while ((match = headingRegex.exec(cleaned)) !== null) {
    let rawHeading = match[1].replace(/\s+#+\s*$/, "").trim();
    const explicitIdMatch = rawHeading.match(/\{#([A-Za-z0-9_-]+)\}\s*$/);
    if (explicitIdMatch) {
      slugs.add(explicitIdMatch[1].toLowerCase());
      rawHeading = rawHeading.replace(/\{#[A-Za-z0-9_-]+\}\s*$/, "").trim();
    }

    const baseSlug = slugifyHeading(rawHeading);
    if (!baseSlug) continue;

    const count = counts.get(baseSlug) ?? 0;
    counts.set(baseSlug, count + 1);
    slugs.add(count === 0 ? baseSlug : `${baseSlug}-${count}`);
  }

  return slugs;
}

/**
 * Extracts markdown link targets `[text](target)` excluding images and external URLs.
 */
export function extractInternalLinks(content) {
  const cleaned = stripCodeBlocks(content);
  const links = [];
  const linkRegex = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

  let match;
  while ((match = linkRegex.exec(cleaned)) !== null) {
    const rawTarget = match[1].trim();
    if (
      !rawTarget ||
      /^(https?:|mailto:|tel:|javascript:|data:)/i.test(rawTarget)
    ) {
      continue;
    }
    links.push(rawTarget);
  }

  return links;
}

/**
 * Resolves a relative or portal-root markdown link target to an actual file on disk.
 */
export function resolveLinkTarget(sourceFile, targetPath, portalRoot) {
  const [rawPathPart, anchorPart] = targetPath.split("#");
  const pathPart = rawPathPart.split("?")[0];

  if (!pathPart) {
    return {
      resolvedFile: sourceFile,
      anchor: anchorPart ? decodeURIComponent(anchorPart).toLowerCase() : null,
    };
  }

  const baseDir = pathPart.startsWith("/")
    ? portalRoot
    : path.dirname(sourceFile);
  const cleanedPath = pathPart.startsWith("/") ? pathPart.slice(1) : pathPart;
  const candidateBase = path.resolve(baseDir, cleanedPath);

  const candidates = [
    candidateBase,
    `${candidateBase}.mdx`,
    `${candidateBase}.md`,
    path.join(candidateBase, "index.mdx"),
    path.join(candidateBase, "index.md"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return {
        resolvedFile: candidate,
        anchor: anchorPart ? decodeURIComponent(anchorPart).toLowerCase() : null,
      };
    }
  }

  return {
    resolvedFile: null,
    anchor: anchorPart ? decodeURIComponent(anchorPart).toLowerCase() : null,
  };
}

/**
 * Validates frontmatter and internal links across the given documentation portal roots.
 */
export function checkDocsIntegrity(
  portalDirs = [
    path.join(REPO_ROOT, "docs-portal"),
    path.join(REPO_ROOT, "developer-portal"),
  ],
) {
  const errors = [];
  const headingCache = new Map();
  let filesChecked = 0;

  const getHeadings = (filePath) => {
    if (!headingCache.has(filePath)) {
      const text = fs.readFileSync(filePath, "utf-8");
      headingCache.set(filePath, extractHeadingSlugs(text));
    }
    return headingCache.get(filePath);
  };

  for (const portalDir of portalDirs) {
    const files = collectMarkdownFiles(portalDir);
    for (const filePath of files) {
      filesChecked += 1;
      const relFile = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
      const content = fs.readFileSync(filePath, "utf-8");

      // Require valid YAML frontmatter for all docs pages (skip helper README.md files)
      if (path.basename(filePath).toLowerCase() !== "readme.md") {
        const fm = parseFrontmatter(content);
        if (!fm.valid) {
          errors.push({
            file: relFile,
            type: "frontmatter",
            message: fm.error,
          });
        }
      }

      const links = extractInternalLinks(content);
      for (const link of links) {
        // Only validate relative links and root-relative doc links
        const { resolvedFile, anchor } = resolveLinkTarget(
          filePath,
          link,
          portalDir,
        );

        if (!resolvedFile) {
          errors.push({
            file: relFile,
            type: "broken-link",
            target: link,
            message: `Broken internal link "${link}" (target file not found)`,
          });
          continue;
        }

        if (anchor && /\.(md|mdx)$/i.test(resolvedFile)) {
          const headings = getHeadings(resolvedFile);
          if (!headings.has(anchor)) {
            errors.push({
              file: relFile,
              type: "broken-anchor",
              target: link,
              message: `Broken anchor "#${anchor}" in link "${link}"`,
            });
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    filesChecked,
    errors,
  };
}

const isCliRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCliRun) {
  const result = checkDocsIntegrity();
  if (!result.ok) {
    console.error(
      `Docs check failed with ${result.errors.length} issue(s) across ${result.filesChecked} file(s):`,
    );
    for (const err of result.errors) {
      console.error(`  [${err.type}] ${err.file}: ${err.message}`);
    }
    process.exit(1);
  }
  console.log(
    `Docs check passed: ${result.filesChecked} file(s) verified with valid frontmatter and zero broken internal links.`,
  );
}
