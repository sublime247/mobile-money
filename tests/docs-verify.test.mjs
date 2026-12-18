import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkDocsIntegrity,
  parseFrontmatter,
  extractInternalLinks,
  extractHeadingSlugs,
} from "../docs-portal/scripts/check-docs-links.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("Provider integration guide exists at docs/provider_integration_guide.md", () => {
  const guidePath = path.resolve(__dirname, "../docs/provider_integration_guide.md");
  assert.ok(fs.existsSync(guidePath), "docs/provider_integration_guide.md must exist");

  const content = fs.readFileSync(guidePath, "utf-8");
  assert.ok(content.length > 1000, "Guide must be comprehensive");
});

test("Guide documents core interface requirements", () => {
  const guidePath = path.resolve(__dirname, "../docs/provider_integration_guide.md");
  const content = fs.readFileSync(guidePath, "utf-8");

  assert.ok(content.includes("initiateCollection"), "Must document initiateCollection()");
  assert.ok(content.includes("initiateDisbursement"), "Must document initiateDisbursement()");
  assert.ok(content.includes("verifyWebhook"), "Must document verifyWebhook()");
  assert.ok(content.includes("Status Normalization"), "Must document status normalization");
});

test("Guide contains sample provider code class", () => {
  const guidePath = path.resolve(__dirname, "../docs/provider_integration_guide.md");
  const content = fs.readFileSync(guidePath, "utf-8");

  assert.ok(content.includes("class WaveSenegalProvider"), "Must provide sample provider class");
  assert.ok(content.includes("extends BaseProvider"), "Sample class must extend BaseProvider");
  assert.ok(content.includes("implements MobileMoneyProvider"), "Sample class must implement MobileMoneyProvider");
  assert.ok(content.includes("timingSafeEqual"), "Must use timing safe equal for signatures");
});

test("Guide includes Mermaid sequence diagrams", () => {
  const guidePath = path.resolve(__dirname, "../docs/provider_integration_guide.md");
  const content = fs.readFileSync(guidePath, "utf-8");

  const mermaidOccurrences = (content.match(/```mermaid/g) || []).length;
  assert.ok(mermaidOccurrences >= 2, `Must include multiple Mermaid sequence diagrams (found ${mermaidOccurrences})`);
  assert.ok(content.includes("sequenceDiagram"), "Must declare sequenceDiagram");
});

test("Guide includes step-by-step developer runbook and checklist", () => {
  const guidePath = path.resolve(__dirname, "../docs/provider_integration_guide.md");
  const content = fs.readFileSync(guidePath, "utf-8");

  assert.ok(content.includes("Step-by-Step Integration Runbook"), "Must contain step-by-step runbook");
  assert.ok(content.includes("Operational Checklist"), "Must contain operational checklist");
  assert.ok(content.includes("Rollback Strategy"), "Must explain rollback strategy");
});

test("parseFrontmatter validates YAML frontmatter and rejects missing title", () => {
  const valid = parseFrontmatter("---\ntitle: Quickstart\ndescription: Start fast\n---\n# Hello\n");
  assert.equal(valid.valid, true);
  assert.equal(valid.data.title, "Quickstart");

  const missing = parseFrontmatter("# No frontmatter here\n");
  assert.equal(missing.valid, false);

  const noTitle = parseFrontmatter("---\ndescription: Missing title\n---\n# Hello\n");
  assert.equal(noTitle.valid, false);
});

test("extractInternalLinks and extractHeadingSlugs parse relative links and anchors", () => {
  const md = [
    "---",
    "title: Sample",
    "---",
    "# Getting Started",
    "See [Auth](./authentication.mdx#api-keys) and [External](https://example.com).",
    "## API Keys",
  ].join("\n");

  const links = extractInternalLinks(md);
  assert.deepEqual(links, ["./authentication.mdx#api-keys"]);

  const slugs = extractHeadingSlugs(md);
  assert.ok(slugs.has("getting-started"));
  assert.ok(slugs.has("api-keys"));
});

test("All docs-portal/ and developer-portal/ markdown files have valid frontmatter and zero broken internal links", () => {
  const result = checkDocsIntegrity();
  assert.ok(result.filesChecked > 0, "Expected at least one markdown/MDX file to be checked");
  assert.deepEqual(
    result.errors,
    [],
    `Found broken docs links or invalid frontmatter:\n${result.errors
      .map((e) => `  [${e.type}] ${e.file}: ${e.message}`)
      .join("\n")}`,
  );
});
