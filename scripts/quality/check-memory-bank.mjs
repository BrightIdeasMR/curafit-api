#!/usr/bin/env node
/**
 * CuraFit Backend Memory Bank & Harness Auditor (Zero-Token Deterministic Gate)
 *
 * Audits `.agent/project-context/{HANDOFF,current-status,decision-log,budgets-and-slas}.md`,
 * `.agent/rules/*.md`, and `.agent/skills/<name>/SKILL.md` for:
 *  - Missing required memory-bank or skill files (MISSING_MEMORY_FILE)
 *  - Accidental Arabic text inside backend agent docs/rules (ARABIC_TEXT_IN_AGENT_DOC)
 *  - Retired legacy worker/DB/package/catalog tokens (STALE_LEGACY_IDENTIFIER)
 *  - Unfilled template placeholders (UNFILLED_PLACEHOLDER)
 *  - Missing required structural sections (MISSING_SECTION)
 *  - Stale repo-relative file paths (STALE_PATH)
 *  - Duplicate or near-duplicate bullets across memory files and rules (DUPLICATE_BULLET)
 *  - Git repository metadata & canonical `dev`/`main` branch guard (NON_CANONICAL_BRANCH)
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ARABIC_RE = /[\u0600-\u06FF]/;

const REQUIRED_MEMORY_FILES = [
  'HANDOFF.md',
  'current-status.md',
  'decision-log.md',
  'budgets-and-slas.md',
];

const RETIRED_LEGACY_TOKENS = [
  'egypt-nutrition-coach.workers.dev',
  '90fa62f1-7866-4156-ac29-f0aec4814bab',
  '0a6b8bf6-8491-4ca1-95fd-e1c00430e3d0',
  'com.curafit.app',
  'catalog-v5.sqlite.gz',
];

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'into',
  'only', 'use', 'via', 'all', 'are', 'must', 'keep', 'curafit', 'api',
]);

const REPO_SCOPED_PATH_RE = /(?<![A-Za-z0-9_:\\/.-])((?:server|contracts|docs|scripts|tests|drizzle|data|types|db|\.agent|\.github)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:mjs|js|ts|sql|json|jsonc|yaml|yml|md))(?![A-Za-z0-9_.*{}-])/g;

function normalizeAuditTokens(text) {
  const cleaned = text
    .toLowerCase()
    .replace(/[`'"()[\]{}*_]/g, ' ')
    .replace(/[^a-z0-9./:+-]+/g, ' ')
    .trim();
  const tokens = new Set(
    cleaned
      .split(/\s+/)
      .filter(tok => tok.length >= 3 && !STOPWORDS.has(tok)),
  );
  return { norm: cleaned, tokens };
}

function jaccard(a, b) {
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function walkMarkdownFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) results.push(...walkMarkdownFiles(full));
    else if (ent.name.endsWith('.md')) results.push(full);
  }
  return results.sort();
}

function readGitMetadata(rootDir) {
  const execGit = args => {
    try {
      return execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  const branch = execGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const headSha = execGit(['rev-parse', '--short', 'HEAD']);
  const porcelain = execGit(['status', '--porcelain']);
  const uncommittedCount = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
  return {
    branch: branch || null,
    head_sha: headSha || null,
    uncommitted_count: uncommittedCount,
  };
}

/**
 * Audits the backend `.agent/` memory bank, rules, and skills deterministically.
 * @param {string} [rootDir]
 */
export function runMemoryBankAudit(rootDir = DEFAULT_ROOT) {
  const root = path.resolve(rootDir);
  const agentDir = path.join(root, '.agent');
  const ctxDir = path.join(agentDir, 'project-context');
  const rulesDir = path.join(agentDir, 'rules');
  const skillsDir = path.join(agentDir, 'skills');

  /** @type {Array<Record<string, unknown>>} */
  const errors = [];
  /** @type {Array<Record<string, unknown>>} */
  const warnings = [];
  /** @type {Record<string, { exists: boolean, bytes: number, content_lines: number, has_placeholders: boolean }>} */
  const files = {};

  /** @type {Array<{ source: string, norm: string, tokens: Set<string> }>} */
  const memoryBullets = [];
  /** @type {Array<{ source: string, norm: string, tokens: Set<string> }>} */
  const ruleBullets = [];

  for (const fname of REQUIRED_MEMORY_FILES) {
    const fp = path.join(ctxDir, fname);
    if (!fs.existsSync(fp)) {
      files[fname] = { exists: false, bytes: 0, content_lines: 0, has_placeholders: false };
      errors.push({
        code: 'MISSING_MEMORY_FILE',
        file: fname,
        detail: `Missing required memory-bank file .agent/project-context/${fname}.`,
      });
      continue;
    }

    const raw = fs.readFileSync(fp, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    let contentLines = 0;
    let hasPlaceholders = false;
    const seenStalePaths = new Set();

    const lines = raw.split(/\r?\n/);
    lines.forEach((rawLine, idx) => {
      const lineNo = idx + 1;
      const ln = rawLine.trim();
      if (!ln) return;
      if (/template placeholder/i.test(ln) || ln === '- TBD' || ln === '- None yet') {
        hasPlaceholders = true;
        return;
      }
      if (ln.startsWith('<!--') || ln.startsWith('#')) return;
      contentLines++;

      if (ARABIC_RE.test(rawLine)) {
        errors.push({
          code: 'ARABIC_TEXT_IN_AGENT_DOC',
          file: fname,
          line: lineNo,
          detail: `.agent/project-context/${fname}:${lineNo} contains Arabic characters; backend memory bank must be pure English.`,
        });
      }

      for (const tok of RETIRED_LEGACY_TOKENS) {
        if (rawLine.includes(tok)) {
          errors.push({
            code: 'STALE_LEGACY_IDENTIFIER',
            file: fname,
            line: lineNo,
            token: tok,
            detail: `.agent/project-context/${fname}:${lineNo} references retired identifier "${tok}".`,
          });
        }
      }

      REPO_SCOPED_PATH_RE.lastIndex = 0;
      for (const m of rawLine.matchAll(REPO_SCOPED_PATH_RE)) {
        const cand = m[1];
        if (cand.includes('..') || seenStalePaths.has(cand)) continue;
        if (!fs.existsSync(path.join(root, cand))) {
          seenStalePaths.add(cand);
          warnings.push({
            code: 'STALE_PATH',
            file: fname,
            line: lineNo,
            path: cand,
            detail: `${fname}:${lineNo} references missing repo path \`${cand}\`.`,
          });
        }
      }

      if ((ln.startsWith('- ') || ln.startsWith('* ')) && ln.length >= 28) {
        const { norm, tokens } = normalizeAuditTokens(ln.slice(2).trim());
        if (tokens.size >= 5) {
          memoryBullets.push({ source: `${fname}:${lineNo}`, norm, tokens });
        }
      }
    });

    if (hasPlaceholders && contentLines > 0) {
      warnings.push({
        code: 'UNFILLED_PLACEHOLDER',
        file: fname,
        detail: `${fname} contains unfilled template placeholders.`,
      });
    }

    if (fname === 'HANDOFF.md') {
      if (!/^##\s+Repository\s*&\s*Environments/m.test(raw) || !/^##\s+Verification\s+Commands/m.test(raw)) {
        warnings.push({
          code: 'MISSING_SECTION',
          file: fname,
          detail: 'HANDOFF.md should include `## Repository & Environments` and `## Verification Commands` headings.',
        });
      }
    } else if (fname === 'current-status.md') {
      if (!/^##\s+Active\s+Phase/m.test(raw)) {
        warnings.push({
          code: 'MISSING_SECTION',
          file: fname,
          detail: 'current-status.md should include an `## Active Phase` heading.',
        });
      }
    } else if (fname === 'budgets-and-slas.md') {
      if (!raw.includes('|')) {
        warnings.push({
          code: 'MISSING_SECTION',
          file: fname,
          detail: 'budgets-and-slas.md should contain a markdown SLA table.',
        });
      }
    }

    files[fname] = {
      exists: true,
      bytes,
      content_lines: contentLines,
      has_placeholders: hasPlaceholders,
    };
  }

  // Audit `.agent/rules/*.md` and `.agent/skills/**/SKILL.md`
  const skillHandoffPath = path.join(skillsDir, 'session-handoff', 'SKILL.md');
  if (!fs.existsSync(skillHandoffPath)) {
    errors.push({
      code: 'MISSING_SKILL_FILE',
      file: '.agent/skills/session-handoff/SKILL.md',
      detail: 'Missing required backend workflow skill `.agent/skills/session-handoff/SKILL.md`.',
    });
  }

  for (const mdPath of [...walkMarkdownFiles(rulesDir), ...walkMarkdownFiles(skillsDir)]) {
    const rel = path.relative(root, mdPath).replace(/\\/g, '/');
    const raw = fs.readFileSync(mdPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    lines.forEach((rawLine, idx) => {
      const lineNo = idx + 1;
      if (ARABIC_RE.test(rawLine)) {
        errors.push({
          code: 'ARABIC_TEXT_IN_AGENT_DOC',
          file: rel,
          line: lineNo,
          detail: `${rel}:${lineNo} contains Arabic characters; backend harness docs must be pure English.`,
        });
      }
      for (const tok of RETIRED_LEGACY_TOKENS) {
        if (rawLine.includes(tok)) {
          errors.push({
            code: 'STALE_LEGACY_IDENTIFIER',
            file: rel,
            line: lineNo,
            token: tok,
            detail: `${rel}:${lineNo} references retired identifier "${tok}".`,
          });
        }
      }
      if (rel.startsWith('.agent/rules/') && (rawLine.trim().startsWith('- ') || rawLine.trim().startsWith('* '))) {
        const stripped = rawLine.trim().slice(2).trim();
        if (stripped.length >= 28) {
          const { norm, tokens } = normalizeAuditTokens(stripped);
          if (tokens.size >= 5) {
            ruleBullets.push({ source: `${rel}:${lineNo}`, norm, tokens });
          }
        }
      }
    });
  }

  // Duplicate / near-duplicate bullet detection (cross-file and against rules)
  const reportedDups = new Set();
  for (let i = 0; i < memoryBullets.length; i++) {
    const a = memoryBullets[i];
    for (let j = i + 1; j < memoryBullets.length; j++) {
      const b = memoryBullets[j];
      const sim = a.norm === b.norm ? 1 : jaccard(a.tokens, b.tokens);
      if (sim >= 0.78) {
        const key = `${a.source}->${b.source}`;
        if (!reportedDups.has(key)) {
          reportedDups.add(key);
          warnings.push({
            code: 'DUPLICATE_BULLET',
            source: a.source,
            matches: b.source,
            similarity: Number(sim.toFixed(2)),
            detail: `${a.source} duplicates/overlaps ${b.source} (similarity ${sim.toFixed(2)}).`,
          });
        }
      }
    }
    for (const r of ruleBullets) {
      const sim = a.norm === r.norm ? 1 : jaccard(a.tokens, r.tokens);
      if (sim >= 0.78) {
        const key = `${a.source}->${r.source}`;
        if (!reportedDups.has(key)) {
          reportedDups.add(key);
          warnings.push({
            code: 'DUPLICATE_OF_RULE',
            source: a.source,
            matches: r.source,
            similarity: Number(sim.toFixed(2)),
            detail: `${a.source} duplicates/overlaps rule ${r.source} (similarity ${sim.toFixed(2)}).`,
          });
        }
      }
    }
  }

  const git = readGitMetadata(root);
  if (git.branch && git.branch !== 'dev' && git.branch !== 'main') {
    warnings.push({
      code: 'NON_CANONICAL_BRANCH',
      branch: git.branch,
      detail: `Active branch "${git.branch}" violates the two-branch contract (dev / main only).`,
    });
  }

  const status = errors.length > 0 ? 'ERRORS' : warnings.length > 0 ? 'WARNINGS' : 'CLEAN';
  return {
    status,
    error_count: errors.length,
    warning_count: warnings.length,
    errors,
    warnings,
    files,
    git,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has('--json');
  const strict = args.has('--strict');
  const report = runMemoryBankAudit();

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Backend memory audit: ${report.status} (${report.error_count} error(s), ${report.warning_count} warning(s), branch=${report.git.branch || 'unknown'}@${report.git.head_sha || 'none'}, uncommitted=${report.git.uncommitted_count}).`,
    );
    for (const item of [...report.errors, ...report.warnings]) {
      console.log(`  - [${item.code}] ${item.detail}`);
    }
  }

  if (report.error_count > 0 || (strict && report.warning_count > 0)) {
    process.exit(1);
  }
}
