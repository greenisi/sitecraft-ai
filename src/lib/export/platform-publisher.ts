import { parse as babelParse } from '@babel/parser';
import { swapWordmarkForLogo } from '@/lib/export/logo-swap';
import { createAdminClient } from '@/lib/supabase/admin';
import { deployToVercel } from '@/lib/export/vercel-deployer';
import { buildScaffoldingTree } from '@/lib/export/file-tree';
import { addDomainToProject, getVercelProject, waitForDeploymentReady } from '@/lib/export/vercel-domains';
import { GenerationError, NotFoundError, ValidationError } from '@/lib/utils/errors';
import type { PublishResult } from '@/types/api';
import type { DesignSystem } from '@/types/project';
import { VirtualFileTree } from '@/types/generation';

const PLATFORM_TOKEN = process.env.VERCEL_PLATFORM_TOKEN!;
const TEAM_ID = process.env.VERCEL_TEAM_ID!;
const PLATFORM_DOMAIN = process.env.PLATFORM_DOMAIN || 'innovated.site';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Does this file parse as a real TSX module?
 *
 * The regex repairs below cannot tell a broken file from a correct one, so
 * this is what decides whether they are allowed to run at all.
 */
function parsesAsModule(content: string): boolean {
  try {
    babelParse(content, { sourceType: 'module', plugins: ['jsx', 'typescript'], errorRecovery: false });
    return true;
  } catch {
    return false;
  }
}

/**
 * Attempt to repair bracket/paren imbalances at the end of a file.
 * Only fixes small imbalances (≤3 missing closers) to avoid masking truncation.
 * Skips repairing if there are excess closers (negative balance).
 */
function repairBracketBalance(content: string): string {
  // Only reached for files that already fail to parse; PASS 5 skips valid ones.
  let braces = 0;
  let parens = 0;
  let inStr = false;
  let strChar = '';
  let escaped = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && inStr) { escaped = true; continue; }
    if (inStr) {
      if (ch === strChar) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = true; strChar = ch; continue; }
    if (ch === '{') braces++;
    else if (ch === '}') braces--;
    else if (ch === '(') parens++;
    else if (ch === ')') parens--;
  }

  const missingBraces = Math.max(0, braces);
  const missingParens = Math.max(0, parens);
  if (missingBraces === 0 && missingParens === 0) return content;
  // Don't try to fix large imbalances — the file is likely severely truncated
  if (missingBraces > 3 || missingParens > 3) return content;

  return content.trimEnd() + '\n' + ')'.repeat(missingParens) + '}'.repeat(missingBraces) + '\n';
}

/**
 * Check if a TSX/TS file appears to be truncated or incomplete.
 */
function isFileTruncated(content: string): boolean {
  const trimmed = content.trimEnd();
  if (!trimmed) return true;
  const lastLine = trimmed.split('\n').pop()?.trim() || '';
  const validEndings = ['}', ')', ';', '/>', 'export default'];
  const looksComplete = validEndings.some(
    (e) => lastLine.endsWith(e) || lastLine.startsWith(e)
  );
  if (!looksComplete) return true;
  let braceCount = 0;
  for (const ch of trimmed) {
    if (ch === '{') braceCount++;
    if (ch === '}') braceCount--;
  }
  if (braceCount > 0) return true;

  // Check paren balance
  let parenCount = 0;
  for (const ch of trimmed) {
    if (ch === '(') parenCount++;
    if (ch === ')') parenCount--;
  }
  if (parenCount > 0) return true;

  // Must have an export (default or named)
  if (!trimmed.includes('export ')) return true;
  return false;
}

// ─── Pre-deploy validation system ────────────────────────────────────────────
// Validates and auto-fixes the file tree BEFORE uploading to Vercel.
// Core strategy: stub missing files instead of deleting references.

interface ImportRecord {
  importedNames: string[];
  fromPath: string;
  resolvedPath: string | null;
  isDefault: boolean;
}

/**
 * Generate a minimal stub component that renders nothing but exports properly.
 */
function generateComponentStub(name: string): string {
  return `export default function ${name}() {\n  return null;\n}\n`;
}

/**
 * Generate a stub for missing utility modules.
 */
function generateUtilityStub(name: string, isDefault: boolean): string {
  if (isDefault) {
    return `export default function ${name}(...args: any[]) { return ''; }\n`;
  }
  return `export function ${name}(...args: any[]) { return ''; }\n`;
}

/**
 * Resolve an import path like '@/components/Hero' to a real file path in the tree.
 * Tries: exact, .tsx, .ts, /index.tsx, /index.ts
 */
function resolveImportPath(
  importPath: string,
  fromFile: string,
  tree: VirtualFileTree
): string | null {
  let normalized = importPath.replace(/^@\//, 'src/');

  // Handle relative paths
  if (importPath.startsWith('./') || importPath.startsWith('../')) {
    const fromDir = fromFile.substring(0, fromFile.lastIndexOf('/'));
    const parts = (fromDir + '/' + importPath).split('/');
    const resolved: string[] = [];
    for (const p of parts) {
      if (p === '..') resolved.pop();
      else if (p !== '.') resolved.push(p);
    }
    normalized = resolved.join('/');
  }

  if (tree.getFile(normalized)) return normalized;
  for (const ext of ['.tsx', '.ts', '.jsx', '.js']) {
    if (tree.getFile(normalized + ext)) return normalized + ext;
  }
  for (const ext of ['.tsx', '.ts']) {
    if (tree.getFile(normalized + '/index' + ext)) return normalized + '/index' + ext;
  }
  return null;
}

/**
 * Parse import clause to extract imported names.
 * Handles: `Name`, `{ A, B }`, `Name, { A, B }`, `* as Name`
 */
function parseImportNames(clause: string): string[] {
  const names: string[] = [];
  const defaultMatch = clause.match(/^(\w+)/);
  if (defaultMatch && !clause.startsWith('{') && !clause.startsWith('*')) {
    names.push(defaultMatch[1]);
  }
  const namedMatch = clause.match(/\{([^}]+)\}/);
  if (namedMatch) {
    namedMatch[1].split(',').forEach((n) => {
      const trimmed = n.trim().split(/\s+as\s+/).pop()?.trim();
      if (trimmed) names.push(trimmed);
    });
  }
  return names;
}

/**
 * Build an import graph for all files in the tree.
 * Returns a map from file path to its import records.
 */
function buildImportGraph(tree: VirtualFileTree): Map<string, ImportRecord[]> {
  const graph = new Map<string, ImportRecord[]>();

  for (const [filePath, file] of tree.entries()) {
    if (!filePath.endsWith('.tsx') && !filePath.endsWith('.ts')) continue;

    const imports: ImportRecord[] = [];
    const importRegex = /^import\s+(?:type\s+)?(.+?)\s+from\s+['"]([^'"]+)['"]/gm;
    let m;
    while ((m = importRegex.exec(file.content)) !== null) {
      const importClause = m[1];
      const fromPath = m[2];

      // Skip external packages
      if (
        !fromPath.startsWith('@/') &&
        !fromPath.startsWith('./') &&
        !fromPath.startsWith('../')
      ) {
        continue;
      }
      // Skip type-only imports (don't affect build)
      if (m[0].includes('import type')) continue;

      const isDefault = /^\w+/.test(importClause) && !importClause.startsWith('{');
      const resolvedPath = resolveImportPath(fromPath, filePath, tree);

      imports.push({
        importedNames: parseImportNames(importClause),
        fromPath,
        resolvedPath,
        isDefault,
      });
    }

    graph.set(filePath, imports);
  }

  return graph;
}

/**
 * Insert an import statement after 'use client' directive (if present)
 * or at the top of the file.
 */
function insertImport(content: string, importLine: string): string {
  const trimmed = content.trimStart();
  if (trimmed.startsWith("'use client'") || trimmed.startsWith('"use client"')) {
    return content.replace(/(['"]use client['"];?\s*\n)/, '$1' + importLine + '\n');
  }
  return importLine + '\n' + content;
}

/**
 * Comprehensive pre-deploy validation and auto-fix.
 * Runs 5 passes to ensure the file tree will build on Vercel.
 */
function validateAndFixFileTree(tree: VirtualFileTree): void {
  const stubbed: string[] = [];
  const fixed: string[] = [];

  // PASS 1: Replace truncated component files with stubs
  for (const [path, file] of tree.entries()) {
    if (!path.endsWith('.tsx') && !path.endsWith('.ts')) continue;
    if (!path.startsWith('src/components/')) continue;
    const componentName = path.match(/\/([^/]+)\.tsx$/)?.[1];
    if (!componentName) continue;
    // Skip critical components that have dedicated fallback logic
    if (['Navbar', 'Footer', 'ClientLayout', 'FormAutoWire'].includes(componentName)) continue;

    if (isFileTruncated(file.content)) {
      tree.addFile(path, generateComponentStub(componentName), 'component');
      stubbed.push(componentName);
    }
  }

  // PASS 2: Build import graph and stub all missing internal imports
  const importGraph = buildImportGraph(tree);

  for (const [, imports] of importGraph) {
    for (const imp of imports) {
      if (imp.resolvedPath !== null) continue; // Already exists

      // Convert to expected file path
      let targetPath = imp.fromPath.replace(/^@\//, 'src/');
      if (!targetPath.match(/\.\w+$/)) targetPath += '.tsx';

      // Don't create stubs for paths that already exist (double-check)
      if (tree.getFile(targetPath)) continue;

      const name =
        imp.importedNames[0] || targetPath.match(/\/([^/]+)\.\w+$/)?.[1] || 'Component';

      if (targetPath.startsWith('src/components/')) {
        tree.addFile(targetPath, generateComponentStub(name), 'component');
        stubbed.push(name);
      } else if (targetPath.startsWith('src/lib/') || targetPath.startsWith('src/utils/')) {
        tree.addFile(targetPath, generateUtilityStub(name, imp.isDefault), 'data');
        stubbed.push(name);
      }
    }
  }

  // PASS 3: Fix missing utility imports (cn, clsx)
  for (const [path, file] of tree.entries()) {
    if (!path.endsWith('.tsx') && !path.endsWith('.ts')) continue;
    // Skip the utils file itself to prevent circular self-imports
    if (path === 'src/lib/utils.ts' || path === 'src/lib/utils.tsx') continue;
    let content = file.content;
    let modified = false;

    if (/\bclsx\s*\(/.test(content) && !/import\s.*clsx/.test(content)) {
      content = insertImport(content, "import clsx from 'clsx';");
      modified = true;
    }
    if (/\bcn\s*\(/.test(content) && !/import\s.*\bcn\b.*from/.test(content)) {
      content = insertImport(content, "import { cn } from '@/lib/utils';");
      modified = true;
    }

    if (modified) {
      tree.addFile(path, content, file.type);
      fixed.push(path);
    }
  }

  // PASS 4: Fix missing 'use client' directives
  const clientIndicators = [
    /\buseState\b/, /\buseEffect\b/, /\buseRef\b/, /\buseCallback\b/,
    /\buseMemo\b/, /\buseContext\b/, /\buseReducer\b/, /\buseLayoutEffect\b/,
    /\bwindow\.\b/, /\bdocument\.\b/, /\blocalStorage\b/, /\bsessionStorage\b/,
    /\bonClick\s*[={]/, /\bonChange\s*[={]/, /\bonSubmit\s*[={]/,
    /\bonScroll\s*[={]/, /\bonKeyDown\s*[={]/,
  ];

  for (const [path, file] of tree.entries()) {
    if (!path.endsWith('.tsx') && !path.endsWith('.ts')) continue;
    const content = file.content;
    const trimmed = content.trimStart();
    if (trimmed.startsWith("'use client'") || trimmed.startsWith('"use client"')) continue;
    // Skip config/utility files
    if (path.includes('/lib/') || path.includes('/utils/') || path.endsWith('.config.ts')) continue;

    if (clientIndicators.some((rx) => rx.test(content))) {
      tree.addFile(path, "'use client';\n" + content, file.type);
      fixed.push(path + ' (use client)');
    }
  }

  // PASS 5: Fix common AI syntax errors
  //
  // Every repair below is a regex heuristic, and a heuristic that runs on a
  // file which is already correct can only make it worse. That is not
  // hypothetical: these passes silently gutted a valid ContactForm on a live
  // site, and the contact form simply stopped rendering. So a file that
  // already parses is left alone, and any repair that stops a file parsing is
  // reverted -- the same parse-then-revert contract the booking injector uses.
  for (const [path, file] of tree.entries()) {
    if (!path.endsWith('.tsx') && !path.endsWith('.ts')) continue;
    let content = file.content;
    const before = content;

    if (parsesAsModule(before)) continue;

    // Fix 1: Duplicate array/object literals: `[] []` → `[]`, `{} {}` → `{}`
    content = content.replace(/\[\]\s*\[\]/g, '[]');
    content = content.replace(/\{\}\s*\{\}/g, '{}');

    // Fix 2: Double assignment operator `= =`
    content = content.replace(/=\s+=\s+/g, '= ');

    // Fix 3: Double semicolons
    content = content.replace(/;;+/g, ';');

    // Fix 4: Trailing comma immediately before a JSX self-close `/>` — invalid in JSX
    // e.g. `<Comp prop={val}, />` → `<Comp prop={val} />`
    // Only targets `/>` (JSX self-close), not `>` (could be inside a generic type).
    content = content.replace(/,(\s*)\/>/g, '$1/>');

    // Fix 5: Missing commas in named import blocks that have no commas at all.
    // e.g. `import { A B C } from '...'` → `import { A, B, C } from '...'`
    // Only applied when the inner clause has zero commas (all-or-nothing heuristic).
    content = content.replace(/import\s*\{([^}]+)\}\s*from/g, (match, inner) => {
      if (inner.includes(',')) return match; // already has commas
      const names = inner.trim().split(/\s+/).filter(Boolean);
      if (names.length <= 1) return match;  // single name — no change needed
      // Guard against `as` aliases being mis-split (e.g. `Foo as Bar`)
      if (inner.includes(' as ')) return match;
      return `import { ${names.join(', ')} } from`;
    });

    // Fix 6: Balance braces and parentheses — append missing closers at end of file.
    content = repairBracketBalance(content);

    if (content !== before) {
      // Only keep the repair if it actually produced something parseable.
      // Trading one broken file for a differently broken file gains nothing
      // and hides the real failure.
      if (!parsesAsModule(content)) {
        continue;
      }
      tree.addFile(path, content, file.type);
      fixed.push(path + ' (syntax)');
    }
  }

  // PASS 6: Fix Image component issues — add unoptimized prop for non-whitelisted sources
  for (const [path, file] of tree.entries()) {
    if (!path.endsWith('.tsx')) continue;
    if (!file.content.includes('next/image')) continue;

    let content = file.content;
    let modified = false;

    // Add unoptimized to all Image tags that don't already have it
    content = content.replace(/<Image\b([^>]*?)(\/?>)/g, (full, attrs, close) => {
      if (/\bunoptimized\b/.test(attrs)) return full;
      modified = true;
      return `<Image unoptimized${attrs}${close}`;
    });

    if (modified) {
      tree.addFile(path, content, file.type);
      fixed.push(path + ' (images)');
    }
  }

  // PASS 7: Validation logging — flag files that still look syntactically suspect after all fixes.
  // This does NOT modify any files; it only emits warnings to aid debugging.
  const syntaxWarnings: string[] = [];
  for (const [path, file] of tree.entries()) {
    if (!path.endsWith('.tsx') && !path.endsWith('.ts')) continue;
    const content = file.content;
    const issues: string[] = [];

    // Ask the parser rather than counting characters. Bracket counting cannot
    // tell JSX text from expression context -- an apostrophe in "We'll" reads
    // as a string open -- and it reported a perfectly valid ContactForm as
    // broken, which is what got it rewritten and removed from a live site.
    if (!parsesAsModule(content)) issues.push('does not parse');

    // Odd number of unescaped backticks → likely unclosed template literal
    const backticks = (content.match(/(?<!\\)`/g) || []).length;
    if (backticks % 2 !== 0) issues.push('unclosed template literal (odd backtick count)');

    if (issues.length > 0) {
      syntaxWarnings.push(`  ${path}: ${issues.join(', ')}`);
    }
  }
  if (syntaxWarnings.length > 0) {
    console.warn(
      `[validateAndFixFileTree] Unfixable syntax issues detected — these files may cause build errors:\n${syntaxWarnings.join('\n')}`
    );
  }

  console.log(
    `[validateAndFixFileTree] Stubbed ${stubbed.length} missing files: ${stubbed.join(', ') || 'none'}. ` +
      `Fixed ${fixed.length} files: ${fixed.join(', ') || 'none'}.`
  );
}

/**
 * Generate a custom not-found page for graceful 404 handling.
 */
function generateNotFoundPage(): string {
  return `export default function NotFound() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50">
      <div className="text-center px-6">
        <h1 className="text-6xl font-bold text-gray-900 mb-4">404</h1>
        <h2 className="text-2xl font-semibold text-gray-700 mb-2">Page Not Found</h2>
        <p className="text-gray-500 mb-8 max-w-md mx-auto">
          The page you are looking for does not exist or has been moved.
        </p>
        <a href="/" className="inline-flex items-center px-6 py-3 rounded-lg bg-gray-900 text-white font-medium hover:bg-gray-800 transition-colors">
          Back to Home
        </a>
      </div>
    </div>
  );
}
`;
}

/**
 * Generate a fallback Navbar component when the AI-generated one is truncated or missing.
 */
function generateFallbackNavbar(config: any): string {
  const name = config?.businessName || config?.name || 'My Website';
  const pages = config?.pages || ['Home', 'About', 'Services', 'Contact'];
  const navLinks = pages.map((p: string) => {
    const href = p.toLowerCase() === 'home' ? '/' : '/' + p.toLowerCase().replace(/\s+/g, '-');
    return `          <a href="${href}" className="text-gray-300 hover:text-white transition-colors">${p}</a>`;
  }).join('\n');

  return `'use client';
import { useState } from 'react';

export default function Navbar() {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <nav className="fixed top-0 w-full z-50 bg-gray-900/95 backdrop-blur-sm border-b border-gray-800">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between h-16">
          <a href="/" className="text-xl font-bold text-white">${name}</a>
          <div className="hidden md:flex items-center space-x-8">
${navLinks}
          </div>
          <button
            onClick={() => setIsOpen(!isOpen)}
            className="md:hidden text-gray-300 hover:text-white"
            aria-label="Toggle menu"
          >
            <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              {isOpen ? (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
              )}
            </svg>
          </button>
        </div>
      </div>
      {isOpen && (
        <div className="md:hidden bg-gray-900 border-t border-gray-800 px-4 py-4 space-y-3">
${navLinks.replace(/hidden md:flex/g, 'flex flex-col')}
        </div>
      )}
    </nav>
  );
}
`;
}

/**
 * Generate a fallback Footer component when the AI-generated one is truncated or missing.
 */
function generateFallbackFooter(config: any): string {
  const name = config?.businessName || config?.name || 'My Website';
  const year = new Date().getFullYear();
  const pages = config?.pages || ['Home', 'About', 'Services', 'Contact'];
  const footerLinks = pages.map((p: string) => {
    const href = p.toLowerCase() === 'home' ? '/' : '/' + p.toLowerCase().replace(/\s+/g, '-');
    return `            <a href="${href}" className="text-gray-400 hover:text-white transition-colors">${p}</a>`;
  }).join('\n');

  return `export default function Footer() {
  return (
    <footer className="bg-gray-900 text-gray-300 pt-12 pb-8">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-8 pb-8 border-b border-gray-800">
          <div>
            <h3 className="text-xl font-bold text-white mb-2">${name}</h3>
          </div>
          <div className="flex flex-wrap gap-6">
${footerLinks}
          </div>
        </div>
        <div className="mt-8 flex flex-col md:flex-row justify-between items-center gap-4 text-sm text-gray-500">
          <p>&copy; ${year} ${name}. All rights reserved.</p>
          <div className="flex gap-6">
            <a href="#" className="hover:text-gray-300 transition-colors">Privacy Policy</a>
            <a href="#" className="hover:text-gray-300 transition-colors">Terms of Service</a>
          </div>
        </div>
      </div>
    </footer>
  );
}
`;
}



/**
 * Generate the build-retry.js script content.
 * Uses stub-first recovery: replace broken files with stubs instead of deleting.
 * Only deletes as a last resort on final retries.
 */
function generateBuildRetryScript(): string {
  const L: string[] = [];
  const add = (s: string) => L.push(s);

  add("const { execSync } = require('child_process');");
  add("const fs = require('fs');");
  add("const path = require('path');");
  add("");
  add("const MAX_RETRIES = 5;");
  add("");
  // Enhanced error detection with multiple patterns
  add("function findErrors(output) {");
  add("  var errors = [];");
  add("  var m;");
  add("  // Pattern 1: Component file");
  add("  m = output.match(/\\.?\\/src\\/components\\/(\\w+)\\.tsx/);");
  add("  if (m) errors.push({ type: 'component', name: m[1] });");
  add("  // Pattern 2: Page/layout file");
  add("  m = output.match(/\\.?\\/src\\/app\\/([\\w\\/\\[\\]\\-]+)\\.tsx/);");
  add("  if (m) errors.push({ type: 'page', path: 'src/app/' + m[1] + '.tsx' });");
  add("  // Pattern 3: Module not found");
  add("  m = output.match(/Module not found.*['\"]([^'\"]+)['\"]/);");
  add("  if (m) errors.push({ type: 'module', name: m[1] });");
  add("  // Pattern 4: Cannot find module");
  add("  m = output.match(/Cannot find module\\s+['\"]([^'\"]+)['\"]/);");
  add("  if (m) errors.push({ type: 'module', name: m[1] });");
  add("  // Pattern 5: Not exported from");
  add("  m = output.match(/'(\\w+)' is not exported from ['\"]([^'\"]+)['\"]/);");
  add("  if (m) errors.push({ type: 'missing_export', name: m[1], from: m[2] });");
  add("  return errors;");
  add("}");
  add("");
  // Stub a component file instead of deleting it
  add("function stubComponent(name) {");
  add("  var fp = path.join(__dirname, 'src', 'components', name + '.tsx');");
  add("  fs.writeFileSync(fp, 'export default function ' + name + '() { return null; }\\n');");
  add("  console.log('Stubbed component: ' + name);");
  add("}");
  add("");
  // Stub a module at an arbitrary internal path
  add("function stubModule(modPath) {");
  add("  var fsPath = modPath.replace(/^@\\//, 'src/');");
  add("  if (!fsPath.endsWith('.tsx') && !fsPath.endsWith('.ts')) fsPath += '.tsx';");
  add("  var fullPath = path.join(__dirname, fsPath);");
  add("  var dir = path.dirname(fullPath);");
  add("  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });");
  add("  var name = path.basename(fsPath, path.extname(fsPath));");
  add("  fs.writeFileSync(fullPath, 'export default function ' + name + '() { return null; }\\n');");
  add("  console.log('Stubbed module: ' + modPath);");
  add("}");
  add("");
  // Last resort: remove component and clean references from pages
  add("function removeComponentFromPages(name) {");
  add("  var appDir = path.join(__dirname, 'src', 'app');");
  add("  if (!fs.existsSync(appDir)) return;");
  add("  function walk(dir) {");
  add("    fs.readdirSync(dir, { withFileTypes: true }).forEach(function(f) {");
  add("      var fp = path.join(dir, f.name);");
  add("      if (f.isDirectory()) return walk(fp);");
  add("      if (!f.name.endsWith('.tsx') && !f.name.endsWith('.ts')) return;");
  add("      var content = fs.readFileSync(fp, 'utf8');");
  add("      var re1 = new RegExp('import\\\\s+' + name + '\\\\s+from\\\\s+[\\'\"][^\\'\"]+[\\'\"];?\\\\s*\\\\n?', 'g');");
  add("      var re2 = new RegExp('\\\\s*<' + name + '[^>]*/?>',  'g');");
  add("      var re3 = new RegExp('\\\\s*</' + name + '>', 'g');");
  add("      var next = content.replace(re1, '').replace(re2, '').replace(re3, '');");
  add("      if (next !== content) { fs.writeFileSync(fp, next); console.log('Cleaned ' + name + ' from ' + fp); }");
  add("    });");
  add("  }");
  add("  walk(appDir);");
  add("}");
  add("");
  // Main retry loop
  add("for (var attempt = 0; attempt < MAX_RETRIES; attempt++) {");
  add("  try {");
  add("    console.log('Build attempt ' + (attempt + 1) + '...');");
  add("    execSync('npx next build', { stdio: 'pipe', maxBuffer: 10 * 1024 * 1024 });");
  add("    console.log('Build succeeded!');");
  add("    process.exit(0);");
  add("  } catch (err) {");
  add("    var output = ((err.stdout || '') + '\\n' + (err.stderr || '')).toString();");
  add("    console.error('Build failed (attempt ' + (attempt + 1) + '). Output tail:');");
  add("    console.error(output.slice(-3000));");
  add("    var errors = findErrors(output);");
  add("    if (errors.length === 0) {");
  add("      console.error('Could not identify problematic file.');");
  add("      if (attempt >= MAX_RETRIES - 1) { console.error('All retries exhausted.'); process.exit(1); }");
  add("      continue;");
  add("    }");
  add("    for (var i = 0; i < errors.length; i++) {");
  add("      var info = errors[i];");
  add("      if (info.type === 'component') {");
  // Stub-first on early retries, delete as last resort
  add("        if (attempt < 3) { stubComponent(info.name); }");
  add("        else {");
  add("          var cp = path.join(__dirname, 'src', 'components', info.name + '.tsx');");
  add("          if (fs.existsSync(cp)) fs.unlinkSync(cp);");
  add("          removeComponentFromPages(info.name);");
  add("        }");
  add("      } else if (info.type === 'module') {");
  add("        if (info.name.startsWith('@/') || info.name.startsWith('./')) {");
  add("          stubModule(info.name);");
  add("        }");
  add("      } else if (info.type === 'missing_export') {");
  // If a named export is missing, stub the source module
  add("        if (info.from && (info.from.startsWith('@/') || info.from.startsWith('./'))) {");
  add("          stubModule(info.from);");
  add("        }");
  add("      } else if (info.type === 'page' && attempt >= 3) {");
  add("        var pp = path.join(__dirname, info.path);");
  add("        if (fs.existsSync(pp)) fs.unlinkSync(pp);");
  add("      }");
  add("    }");
  add("  }");
  add("}");
  add("console.error('All build attempts failed.');");
  add("process.exit(1);");

  return L.join('\n');
}

/**
 * Publish a project to a temporary subdomain: <slug>.innovated.site
 */
export async function publishToSubdomain(
  projectId: string,
  userId: string,
  opts: { versionId?: string } = {}
): Promise<PublishResult> {
  const admin = createAdminClient();

  // 1. Fetch project
  const { data: project, error: projectError } = await admin
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .single();

  if (projectError || !project) {
    throw new NotFoundError('Project');
  }

  // 2. Resolve the generation_version to publish.
  //    If opts.versionId is provided (rollback path) use it; otherwise pick
  //    the latest 'complete' version.
  let version: { id: string } | null = null;
  if (opts.versionId) {
    const { data: pinned } = await admin
      .from('generation_versions')
      .select('id')
      .eq('id', opts.versionId)
      .eq('project_id', projectId)
      .eq('status', 'complete')
      .maybeSingle();
    if (!pinned) {
      throw new NotFoundError('Generation version (must be complete and belong to this project)');
    }
    version = pinned;
  } else {
    const { data: latest } = await admin
      .from('generation_versions')
      .select('id')
      .eq('project_id', projectId)
      .eq('status', 'complete')
      .order('version_number', { ascending: false })
      .limit(1)
      .single();
    version = latest;
  }

  if (!version) {
    throw new ValidationError('Generate a website before publishing.');
  }

  // The logo the owner uploaded after the site was generated, if any. Nothing
  // has ever read business_info.logo_url: the follow-up flow could store one
  // but no UI asked, and publishing never looked for it.
  const { data: ownerInfo } = await admin
    .from('business_info')
    .select('logo_url')
    .eq('project_id', projectId)
    .maybeSingle();
  const ownerLogoUrl = (ownerInfo as { logo_url?: string | null } | null)?.logo_url || '';
  const businessDisplayName =
    (project as { generation_config?: { business?: { name?: string } }; name?: string })
      .generation_config?.business?.name ||
    (project as { name?: string }).name ||
    'Home';

  // 3. Get generated files
  const { data: files } = await admin
    .from('generated_files')
    .select('file_path, content, file_type')
    .eq('version_id', version.id);

  if (!files || files.length === 0) {
    throw new ValidationError('Generate a website before publishing.');
  }

  // 4. Build file tree
  const defaultDesignSystem: DesignSystem = {
    colors: { primary: {}, secondary: {}, accent: {}, neutral: {} },
    typography: { headingFont: 'Inter', bodyFont: 'Inter', scale: {} },
    spacing: {},
    borderRadius: {},
    shadows: {},
  };

  const tree = buildScaffoldingTree(
    project.generation_config,
    project.design_system || defaultDesignSystem
  );

    // 4a. Validate files: detect truncated components
    const availableComponents = new Set<string>();
    const truncatedFiles = new Set<string>();

    for (const file of files) {
      if (file.file_path.startsWith('src/components/') && file.file_path.endsWith('.tsx')) {
        const componentName = file.file_path.match(/\/([^/]+)\.tsx$/)?.[1];
        if (componentName) {
          const isCritical = componentName === 'Navbar' || componentName === 'Footer';
          if (isFileTruncated(file.content) && !isCritical) {
            truncatedFiles.add(file.file_path);
          } else {
            availableComponents.add(componentName);
          }
        }
      }
    }


  // 4a-i.5. Inject the platform-provided BeforeAfterSlider whenever the AI's
  // output mentions it. The trade-tuned prompt tells the model to import this
  // component instead of re-implementing it (which it does badly + truncates),
  // so we ship a known-good copy here.
  const referencesSlider = files.some((f: any) =>
    typeof f.content === 'string' && /BeforeAfterSlider/.test(f.content));
  if (referencesSlider) {
    const sliderPath = 'src/components/BeforeAfterSlider.tsx';
    const existingSlider = files.find((f: any) => f.file_path === sliderPath);
    if (!existingSlider) {
      const { BEFORE_AFTER_SLIDER_TSX } = await import('@/lib/templates/components/before-after-slider');
      files.push({ file_path: sliderPath, content: BEFORE_AFTER_SLIDER_TSX, file_type: 'component' });
      availableComponents.add('BeforeAfterSlider');
    }
  }

  // 4a-ii. Ensure critical components (Navbar & Footer) always exist
  const criticalComponents = ['Navbar', 'Footer'];
  for (const comp of criticalComponents) {
    const filePath = `src/components/${comp}.tsx`;
    const existingFile = files.find((f: any) => f.file_path === filePath);
    if (!existingFile || isFileTruncated(existingFile.content)) {
      // Generate fallback component
      const fallbackContent = comp === 'Navbar'
        ? generateFallbackNavbar(project.generation_config)
        : generateFallbackFooter(project.generation_config);
      if (existingFile) {
        existingFile.content = fallbackContent; // Replace truncated content
      } else {
        files.push({ file_path: filePath, content: fallbackContent, file_type: 'component' });
      }
      availableComponents.add(comp);
    }
  }

  
  // 4a-iii. Fix navbar: use inline styles for reliable theme-colored sticky header
    const navbarFile = files.find((f: any) => f.file_path === 'src/components/Navbar.tsx');
    if (navbarFile) {
      try {
        // Tailwind color map for converting classes to real CSS colors
        const twColors: Record<string, string> = {
          'slate-900': '15,23,42', 'slate-800': '30,41,59',
          'gray-900': '17,24,39', 'gray-800': '31,41,55',
          'zinc-900': '24,24,27', 'zinc-800': '39,39,42',
          'neutral-900': '23,23,23', 'neutral-800': '38,38,38',
          'stone-900': '28,25,23', 'stone-800': '41,37,36',
          'red-900': '127,29,29', 'red-800': '153,27,27', 'red-700': '185,28,28',
          'orange-900': '124,45,18', 'orange-800': '154,52,18', 'orange-700': '194,65,12',
          'amber-900': '120,53,15', 'amber-800': '146,64,14', 'amber-700': '180,83,9',
          'amber-600': '217,119,6', 'amber-500': '245,158,11',
          'yellow-900': '113,63,18', 'yellow-800': '133,77,14',
          'green-900': '20,83,45', 'green-800': '22,101,52', 'green-700': '21,128,61',
          'emerald-900': '6,78,59', 'emerald-800': '6,95,70', 'emerald-700': '4,120,87',
          'teal-900': '19,78,74', 'teal-800': '17,94,89',
          'cyan-900': '22,78,99', 'cyan-800': '21,94,117',
          'sky-900': '12,74,110', 'sky-800': '7,89,133',
          'blue-900': '30,58,138', 'blue-800': '30,64,175', 'blue-700': '29,78,216',
          'indigo-900': '49,46,129', 'indigo-800': '55,48,163', 'indigo-700': '67,56,202',
          'violet-900': '76,29,149', 'violet-800': '91,33,182', 'violet-700': '109,40,217',
          'purple-900': '88,28,135', 'purple-800': '107,33,168', 'purple-700': '126,34,206',
          'purple-600': '147,51,234', 'purple-500': '168,85,247',
          'fuchsia-900': '112,26,117', 'fuchsia-800': '134,25,143',
          'pink-900': '131,24,67', 'pink-800': '157,23,77',
          'rose-900': '136,19,55', 'rose-800': '159,18,57',
          'black': '0,0,0', 'white': '255,255,255',
        };
        // --- Parse custom theme colors from generated tailwind.config.js ---
        // The AI generates a tailwind.config.js with custom colors (primary, secondary, accent).
        // We need to add these to twColors so the standard scanning in STEPs 1-3 can resolve them.
        const twGenFile = files.find((f: any) => f.file_path === 'tailwind.config.js' || f.file_path.endsWith('/tailwind.config.js'));
        const twConfigContent = twGenFile?.content || tree.getFile('tailwind.config.js')?.content || '';
        if (twConfigContent) {
          const themeGroups = ['primary', 'secondary', 'accent'];
          for (const tg of themeGroups) {
            // Find the block: primary: { "50": "#hex", ... }
            // Use a regex that matches the theme name followed by a colon and opening brace
            const blockStartIdx = twConfigContent.indexOf(tg + ':');
            if (blockStartIdx === -1) continue;
            const braceStart = twConfigContent.indexOf('{', blockStartIdx);
            if (braceStart === -1 || braceStart > blockStartIdx + 50) continue;
            // Find matching closing brace
            let depth = 0;
            let braceEnd = braceStart;
            for (let ci = braceStart; ci < twConfigContent.length; ci++) {
              if (twConfigContent[ci] === '{') depth++;
              if (twConfigContent[ci] === '}') depth--;
              if (depth === 0) { braceEnd = ci; break; }
            }
            const block = twConfigContent.substring(braceStart, braceEnd + 1);
            // Extract "shade": "#hex" pairs
            const shadeRe = /["']?(\d+)["']?\s*:\s*["']#([0-9a-fA-F]{6})["']/g;
            let sm;
            while ((sm = shadeRe.exec(block)) !== null) {
              const shade = sm[1];
              const hex = sm[2];
              const r = parseInt(hex.slice(0,2), 16);
              const g = parseInt(hex.slice(2,4), 16);
              const b = parseInt(hex.slice(4,6), 16);
              twColors[tg + '-' + shade] = r + ',' + g + ',' + b;
            }
          }
        }


        // STEP 1: Look at the homepage hero section for the dominant theme color.
        // This is more reliable than the navbar's own scrolled-state color, because
        // the navbar often uses an accent color for its scrolled state while the
        // hero/page uses the actual theme color.
        let heroThemeColor = '';
        // Scan Hero component and page files for the dominant theme gradient color
        const heroFile = files.find((f: any) => f.file_path === 'src/components/Hero.tsx');
        const homepageFile = files.find((f: any) =>
          f.file_path === 'src/app/page.tsx' || f.file_path === 'src/app/(main)/page.tsx'
        );
        // Build a combined text from Hero + homepage + all component files to find theme colors
        const colorScanText = [
          heroFile?.content || '',
          homepageFile?.content || '',
          ...files.filter((f: any) => f.file_path.startsWith('src/components/') && f.file_path.endsWith('.tsx')).map((f: any) => f.content)
        ].join('\n');

        // Look for gradient 'from-' colors (strongest indicator of theme)
        const heroSectionMatch = colorScanText.match(/from-((?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+)/);
        if (heroSectionMatch && twColors[heroSectionMatch[1]]) {
          heroThemeColor = heroSectionMatch[1];
        }
        // Also check bg-COLOR patterns if no gradient found
        if (!heroThemeColor) {
          const bgMatch = colorScanText.match(/bg-((?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+)/);
          if (bgMatch && twColors[bgMatch[1]]) {
            heroThemeColor = bgMatch[1];
          }
        }

        // STEP 1b: If still no color, check for custom theme colors (primary/secondary/accent)
        // These are defined in the project's design_system and won't be in twColors
        if (!heroThemeColor) {
          const customColorMatch = colorScanText.match(/from-((?:primary|secondary|accent)-\d+)/);
          if (customColorMatch) {
            heroThemeColor = customColorMatch[1]; // e.g. "primary-600"
          }
        }
        if (!heroThemeColor) {
          const customBgMatch = colorScanText.match(/bg-((?:primary|secondary|accent)-\d+)/);
          if (customBgMatch) {
            heroThemeColor = customBgMatch[1];
          }
        }

        // STEP 2: If no hero color found, check the navbar's scrolled-state ternary
        let navbarOwnColor = '';
        const ternaryPatterns = [
          /\$\{\w+\s*\?\s*['"]([^'"]*bg-[\w-]+[^'"]*)['"]\s*:\s*['"][^'"]*bg-transparent[^'"]*['"]/,
          /\$\{\w+\s*\?\s*['"][^'"]*bg-transparent[^'"]*['"]\s*:\s*['"]([^'"]*bg-[\w-]+[^'"]*)['"]\}/,
        ];
        for (const pat of ternaryPatterns) {
          const m = navbarFile.content.match(pat);
          if (m && m[1]) {
            const colorMatch = m[1].match(/bg-((?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+)/);
            if (colorMatch) {
              navbarOwnColor = colorMatch[1];
              break;
            }
          }
        }

        // STEP 3: If neither found, scan for the most prominent bg color in the navbar file
        if (!navbarOwnColor) {
          const allBgColors = navbarFile.content.match(/bg-((?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+)/g) || [];
          const colorCounts: Record<string, number> = {};
          for (const c of allBgColors) {
            const name = c.replace('bg-', '');
            if (name !== 'transparent') {
              colorCounts[name] = (colorCounts[name] || 0) + 1;
            }
          }
          const sorted = Object.entries(colorCounts).sort((a, b) => b[1] - a[1]);
          if (sorted.length > 0) navbarOwnColor = sorted[0][0];
        }

        // STEP 4: Pick the best color — prefer hero theme, darken it for the navbar
        // For dark themes (900/800), use directly. For lighter ones, bump to 900 variant.
        let chosenColor = heroThemeColor || navbarOwnColor;
        if (chosenColor) {
          // Prefer the darkest variant of the hue for a navbar (looks professional)
          const hueMatch = chosenColor.match(/^(\w+)-\d+$/);
          if (hueMatch) {
            const hue = hueMatch[1];
            const dark900 = hue + '-900';
            const dark800 = hue + '-800';
            if (twColors[dark900]) chosenColor = dark900;
            else if (twColors[dark800]) chosenColor = dark800;
          }
        }

        // Convert to RGB or use a dark fallback
        // Resolve the chosen color to RGB values
        let rgb = twColors[chosenColor] || '';
        
        // Custom theme colors are pre-populated in twColors above.
            // If still not resolved, fall through to navbarOwnColor and branding fallbacks.

            // Try 2b: If custom theme color couldn't be resolved, fall back to navbar's own standard color
            if (!rgb && navbarOwnColor && twColors[navbarOwnColor]) {
              // Prefer darkest variant of the navbar's own color
              const navHue = navbarOwnColor.match(/^(\w+)-\d+$/)?.[1];
              if (navHue) {
                const nDark = navHue + '-900';
                if (twColors[nDark]) { rgb = twColors[nDark]; chosenColor = nDark; }
                else if (twColors[navbarOwnColor]) { rgb = twColors[navbarOwnColor]; }
              } else {
                rgb = twColors[navbarOwnColor];
              }
            }

            // Try 3: Use branding colors from generation_config (most reliable source)
            if (!rgb && project.generation_config?.branding) {
              const branding = project.generation_config.branding as any;
              // chosenColor tells us which theme key we want (primary/secondary/accent)
              const themeKey = chosenColor?.match(/^(primary|secondary|accent)/)?.[1] || 'primary';
              const colorMap: Record<string, string> = {
                primary: branding.primaryColor,
                secondary: branding.secondaryColor,
                accent: branding.accentColor,
              };
              let hexColor = colorMap[themeKey] || branding.primaryColor || '';
              if (hexColor && hexColor.startsWith('#') && hexColor.length >= 7) {
                const h = hexColor.slice(1);
                // Darken the color by 40% for navbar (professional look)
                const r = Math.round(parseInt(h.slice(0,2), 16) * 0.6);
                const g = Math.round(parseInt(h.slice(2,4), 16) * 0.6);
                const b = Math.round(parseInt(h.slice(4,6), 16) * 0.6);
                rgb = r + ',' + g + ',' + b;
              }
            }
            if (!rgb) rgb = '17,24,39';

                // STEP 5: Remove scroll-based bg ternaries
        navbarFile.content = navbarFile.content.replace(/\$\{\w+\s*\?\s*['"][^'"]*bg-[^'"]*['"]\s*:\s*['"][^'"]*['"]}\}/g, '');
        navbarFile.content = navbarFile.content.replace(/\$\{\w+\s*\?\s*"[^"]*bg-[^"]*"\s*:\s*"[^"]*"\}/g, '');

        // STEP 6: Strip all bg-transparent and any bg-XYZ/opacity classes from the nav className
        navbarFile.content = navbarFile.content.replace(/bg-transparent/g, '');
        navbarFile.content = navbarFile.content.replace(/bg-[\w-]+\/\d+/g, '');
        navbarFile.content = navbarFile.content.replace(/bg-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+/g, '');

        // STEP 7: Inject inline style on the <nav element for guaranteed background color
        const navStyleStr = `style={{ backgroundColor: 'rgba(${rgb}, 0.95)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)' }}`;
        // Add style to the <nav element (handles <nav className=... pattern)
        if (!navbarFile.content.includes('backgroundColor')) {
          navbarFile.content = navbarFile.content.replace(
            /<nav\s+className=/,
            `<nav ${navStyleStr} className=`
          );
        }
      // STEP 8: Fix mobile menu dropdown — backdrop-filter on nav creates a
      // containing block, so fixed children with bottom-0 get 0 height.
      // Remove bottom-0 and add explicit height via inline style.
      navbarFile.content = navbarFile.content.replace(
        /className="([^"]*?)\bbottom-0\b([^"]*?)"/g,
        'className="$1$2" style={{ height: "calc(100vh - 4rem)" }}'
      );
} catch (navFixError) {
        // Silently continue — don't break publishing if navbar fix fails
        console.error('Navbar color fix error:', navFixError);
      }
    }

      // Ensure cn utility exists
      const cnUtility = "import { clsx, type ClassValue } from 'clsx';\nimport { twMerge } from 'tailwind-merge';\n\nexport function cn(...inputs: ClassValue[]) {\n  return twMerge(clsx(inputs));\n}\n";
      tree.addFile('src/lib/utils.ts', cnUtility, 'config');

  // 4b. Add files to tree (validation & stub generation happens later via validateAndFixFileTree)
    for (const file of files) {
      if (truncatedFiles.has(file.file_path)) continue;

      let fileContent = file.content;
      // Replace PROJECT_ID placeholder with actual project ID
      fileContent = fileContent.replace(/PROJECT_ID/g, projectId);

      // Swap the generated wordmark for the owner's logo, for the same reason
      // PROJECT_ID is substituted here: the logo does not exist when the site
      // is generated, only once the owner has uploaded one.
      if (ownerLogoUrl && /\/(Navbar|Header|Footer)\.tsx$/.test(file.file_path)) {
        const swapped = swapWordmarkForLogo(fileContent, ownerLogoUrl, businessDisplayName);
        if (swapped.changed) {
          fileContent = swapped.content;
          console.log('[logo-swap] replaced wordmark in', file.file_path);
        } else if (swapped.reason && swapped.reason !== 'no brand link found') {
          console.warn('[logo-swap]', file.file_path, swapped.reason);
        }
      }

      if (
        (file.file_path.endsWith('page.tsx') || file.file_path.endsWith('page.ts')) &&
        !fileContent.includes('force-dynamic')
      ) {
        if (
          fileContent.trimStart().startsWith("'use client'") ||
          fileContent.trimStart().startsWith('"use client"')
        ) {
          fileContent = fileContent.replace(
            /(['"]use client['"];?\s*\n)/,
            "$1export const dynamic = 'force-dynamic';\n"
          );
        } else {
          fileContent = "export const dynamic = 'force-dynamic';\n" + fileContent;
        }
      }

      tree.addFile(file.file_path, fileContent, file.file_type);
    }

    // 4c. Add not-found page for graceful 404 handling
    tree.addFile('src/app/not-found.tsx', generateNotFoundPage(), 'page');

  // Force-inject overflow prevention CSS for mobile devices
  const OVERFLOW_FIX_CSS = [
    '',
    '/* Mobile overflow prevention — injected by publisher */',
    'html, body { overflow-x: hidden !important; max-width: 100vw !important; }',
    'section { overflow-x: hidden; max-width: 100vw; }',
    'img, video, iframe { max-width: 100%; height: auto; }',
    '',
    '/* Sticky navbar enforcement — injected by publisher */',
    'nav { position: fixed !important; top: 0 !important; left: 0 !important; right: 0 !important; width: 100% !important; z-index: 9999 !important; backdrop-filter: blur(12px) !important; -webkit-backdrop-filter: blur(12px) !important; }',

    '',
    '/* Fix mobile menu dropdown inside backdrop-filter nav */',
    'nav > div[class*="fixed"], nav > div[class*="absolute"] { bottom: auto !important; height: calc(100vh - 4rem) !important; min-height: calc(100vh - 4rem) !important; }',  ].join('\n');
  const globalsFile = files.find((f: any) => f.file_path.endsWith('globals.css'));
  // A bespoke site has its own stylesheet, with a designed top bar and a phone
  // tab bar. The forced nav rules below would pin and blur both, so such a
  // site gets only the overflow guard.
  const hasSiteStylesheet = files.some((f: any) => f.file_path === 'src/app/site.css');
  if (globalsFile && hasSiteStylesheet) {
    const pubMarker = '/* Mobile overflow prevention';
    const mIdx = globalsFile.content.indexOf(pubMarker);
    if (mIdx >= 0) globalsFile.content = globalsFile.content.substring(0, mIdx).trimEnd();
    globalsFile.content += [
      '',
      '/* Mobile overflow prevention — injected by publisher */',
      'html, body { overflow-x: hidden !important; max-width: 100vw !important; }',
      'img, video, iframe { max-width: 100%; }',
      '',
    ].join('\n');
  } else if (globalsFile) {
    {
        // Always strip old publisher CSS and re-inject with latest rules
        const pubMarker = '/* Mobile overflow prevention';
        const mIdx = globalsFile.content.indexOf(pubMarker);
        if (mIdx >= 0) {
          globalsFile.content = globalsFile.content.substring(0, mIdx).trimEnd();
        }
        globalsFile.content += OVERFLOW_FIX_CSS;
      }
  }

    
  // Force-inject Navbar & Footer into root layout if components exist and the
  // generated layout does not already render them. ClientLayout still carries
  // FormAutoWire, but must not duplicate generated chrome.
  const hasNavbar = availableComponents.has('Navbar');
  const hasFooter = availableComponents.has('Footer');
  const generatedLayoutContent = tree.getFile('src/app/layout.tsx')?.content || '';
  const injectNavbar = hasNavbar && !/<Navbar\b/.test(generatedLayoutContent);
  const injectFooter = hasFooter && !/<Footer\b/.test(generatedLayoutContent);
  if (hasNavbar || hasFooter) {
    const navImport = injectNavbar ? "import Navbar from '@/components/Navbar';" : '';
    const footerImport = injectFooter ? "import Footer from '@/components/Footer';" : '';
    const navJsx = injectNavbar ? '      <Navbar />' : '';
    const footerJsx = injectFooter ? '      <Footer />' : '';
    const clientLayout = [
      "'use client';",
      navImport,
      "import FormAutoWire from '@/components/FormAutoWire';",
      footerImport,
      '',
      'export default function ClientLayout({ children }: { children: React.ReactNode }) {',
      '  return (',
      '    <>',
      navJsx,
      `      <FormAutoWire projectId="${projectId}" />`,
      '      <main style={{ flex: 1 }}>{children}</main>',
      footerJsx,
      '    </>',
      '  );',
      '}',
      '',
    ].filter(Boolean).join('\n');
    // Generate form auto-wire component that submits forms to the backend API
    const formAutoWire = [
      "'use client';",
      "import { useEffect } from 'react';",
      "",
      "export default function FormAutoWire({ projectId }: { projectId: string }) {",
      "  useEffect(() => {",
      "    const API_BASE = 'https://app.innovated.marketing/api/sites/' + projectId;",
      "    const wired = new WeakSet<HTMLFormElement>();",
      "",
      "    // A generated page often writes its own onSubmit that already posts",
      "    // here, and it usually collects MORE than these heuristics can (the",
      "    // real service name, for one). Two handlers on one form meant one",
      "    // customer produced two leads and two owner emails, so this stands",
      "    // down when the page handles its own submit -- but only once it has",
      "    // seen the page actually send something, so a page whose handler",
      "    // does nothing useful still gets captured.",
      "    let externalPostAt = 0;",
      "    let selfPosting = false;",
      "    const nativeFetch = window.fetch.bind(window);",
      "    window.fetch = function (input: any, init?: any) {",
      "      try {",
      "        const url = typeof input === 'string' ? input : (input && input.url) || '';",
      "        const method = (init && init.method) || (input && input.method) || 'GET';",
      "        if (!selfPosting && String(method).toUpperCase() === 'POST' && String(url).indexOf(API_BASE) === 0) {",
      "          externalPostAt = Date.now();",
      "        }",
      "      } catch {}",
      "      return nativeFetch(input as any, init as any);",
      "    } as typeof window.fetch;",
      "",
      "    /** True when React has an onSubmit bound to this form. */",
      "    function pageHandlesSubmit(form: HTMLFormElement): boolean {",
      "      for (const key in form as any) {",
      "        if (key.indexOf('__reactProps$') !== 0) continue;",
      "        const props = (form as any)[key];",
      "        if (props && typeof props.onSubmit === 'function') return true;",
      "      }",
      "      return false;",
      "    }",
      "",
      "    function wireForm(form: HTMLFormElement) {",
      "      if (wired.has(form)) return;",
      "      wired.add(form);",
      "      // Honeypot: hidden field humans never see; bots fill it and the",
      "      // server silently drops the submission.",
      "      if (!form.querySelector('input[name=website_url]')) {",
      "        const hp = document.createElement('input');",
      "        hp.type = 'text'; hp.name = 'website_url'; hp.tabIndex = -1;",
      "        hp.autocomplete = 'off'; hp.setAttribute('aria-hidden', 'true');",
      "        hp.style.cssText = 'position:absolute;left:-9999px;height:0;width:0;opacity:0';",
      "        form.appendChild(hp);",
      "      }",
      "      form.addEventListener('submit', async (e) => {",
      "        // preventDefault stops a native navigation but does NOT stop the",
      "        // page's own React handler, which still runs on this same event.",
      "        e.preventDefault();",
      "        if (pageHandlesSubmit(form)) {",
      "          const before = externalPostAt;",
      "          await new Promise((r) => setTimeout(r, 1500));",
      "          if (externalPostAt !== before) return;",
      "        }",
      "        const formData = new FormData(form);",
      "        const data: Record<string, string> = {};",
"        formData.forEach((v, k) => { if (k) data[k] = String(v); });",
      "        // Also collect inputs without name attributes using type/placeholder heuristics",
      "        form.querySelectorAll('input, textarea, select').forEach((el: Element) => {",
      "          const inp = el as HTMLInputElement;",
      "          if (inp.name && data[inp.name]) return; // already collected",
      "          const val = inp.value;",
      "          if (!val) return;",
      "          if (inp.type === 'email') data.email = val;",
      "          else if (inp.type === 'tel') data.phone = val;",
      "          else if (inp.type === 'date') data.preferred_date = data.preferred_date || val;",
      "          else if (inp.type === 'time') data.preferred_time = data.preferred_time || val;",
      "          else if (inp.type === 'text') {",
      "            const ph = (inp.placeholder || '').toLowerCase();",
      "            if (ph.includes('name')) data.name = val;",
      "            else if (ph.includes('subject')) data.service_needed = val;",
      "            else if (ph.includes('company')) data.name = data.name ? data.name + ' (' + val + ')' : val;",
      "            else if (!data.name) data.name = val;",
      "          }",
      "          else if (inp.tagName === 'TEXTAREA') data.message = val;",
      "          // A <select> on a lead form is almost always the thing the",
      "          // customer is asking for. Dropping it lost the chosen service",
      "          // on every site where this handler is the primary one.",
      "          else if (inp.tagName === 'SELECT' && !data.service_needed) data.service_needed = val;",
      "        });",
      "        // Detect form type from fields",
      "        const hasItems = !!data.items;",
      "        // A date field (or booking-flavored form) routes to the bookings API",
      "        const bookingDate = data.preferred_date || data.booking_date || data.date;",
      "        const looksLikeBooking = !!bookingDate && /^\\d{4}-\\d{2}-\\d{2}$/.test(bookingDate);",
      "        const endpoint = hasItems ? API_BASE + '/orders' : looksLikeBooking ? API_BASE + '/bookings' : API_BASE + '/submit-form';",
      "        // Add form_type if not present",
      "        if (!hasItems && !data.form_type) {",
      "          data.form_type = looksLikeBooking ? 'booking' : 'contact';",
      "          data.source_page = window.location.pathname;",
      "        }",
      "        const submitBtn = form.querySelector('button[type=submit], button:not([type])') as HTMLButtonElement | null;",
      "        const originalText = submitBtn?.textContent || '';",
      "        if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Sending...'; }",
      "        try {",
      "          selfPosting = true;",
      "          const res = await fetch(endpoint, {",
      "            method: 'POST',",
      "            headers: { 'Content-Type': 'application/json' },",
      "            body: JSON.stringify(data),",
      "          }).finally(() => { selfPosting = false; });",
      "          if (res.ok) {",
      "            form.reset();",
      "            if (submitBtn) { submitBtn.textContent = 'Sent!'; submitBtn.classList.add('bg-green-600'); }",
      "            setTimeout(() => { if (submitBtn) { submitBtn.textContent = originalText; submitBtn.disabled = false; submitBtn.classList.remove('bg-green-600'); } }, 3000);",
      "          } else {",
      "            if (submitBtn) { submitBtn.textContent = 'Error - Try Again'; submitBtn.disabled = false; }",
      "            setTimeout(() => { if (submitBtn) submitBtn.textContent = originalText; }, 3000);",
      "          }",
      "        } catch {",
      "          if (submitBtn) { submitBtn.textContent = 'Error - Try Again'; submitBtn.disabled = false; }",
      "          setTimeout(() => { if (submitBtn) submitBtn.textContent = originalText; }, 3000);",
      "        }",
      "      });",
      "    }",
      "",
      "    // Wire existing forms",
      "    document.querySelectorAll('form').forEach((f) => wireForm(f as HTMLFormElement));",
      "",
      "    // Watch for dynamically added forms",
      "    const observer = new MutationObserver(() => {",
      "      document.querySelectorAll('form').forEach((f) => wireForm(f as HTMLFormElement));",
      "    });",
      "    observer.observe(document.body, { childList: true, subtree: true });",
      "",

    "    // --- Checkout / Cart Wiring ---",
    "    const CART_KEY = 'sitecraft_cart_' + projectId;",
    "    function getCart(): Array<{name:string;price:number;quantity:number;image?:string}> {",
    "      try { return JSON.parse(localStorage.getItem(CART_KEY) || '[]'); } catch { return []; }",
    "    }",
    "    function saveCart(c: Array<{name:string;price:number;quantity:number;image?:string}>) {",
    "      localStorage.setItem(CART_KEY, JSON.stringify(c));",
    "      window.dispatchEvent(new CustomEvent('cart-updated', { detail: c }));",
    "    }",
    "",
    "    // Wire 'Add to Cart' buttons",
    "    function wireCartButtons() {",
    "      document.querySelectorAll('button').forEach((btn) => {",
    "        const text = (btn.textContent || '').toLowerCase();",
    "        if (!(text.includes('add to cart') || text.includes('buy now'))) return;",
    "        if (btn.dataset.cartWired) return;",
    "        btn.dataset.cartWired = 'true';",
    "        btn.addEventListener('click', (e) => {",
    "          e.preventDefault();",
    "          e.stopPropagation();",
    "          // Try to find product info from nearby elements",
    "          const card = btn.closest('[class*=card], [class*=product], article, section');",
    "          const nameEl = card?.querySelector('h2, h3, h4, [class*=title], [class*=name]');",
    "          const priceEl = card?.querySelector('[class*=price], [class*=cost]');",
    "          const imgEl = card?.querySelector('img');",
    "          const name = nameEl?.textContent?.trim() || 'Product';",
    "          const priceText = priceEl?.textContent || '$0';",
    "          const price = parseFloat(priceText.replace(/[^0-9.]/g, '')) || 0;",
    "          const image = imgEl?.src || undefined;",
    "          const cart = getCart();",
    "          const existing = cart.find(i => i.name === name);",
    "          if (existing) { existing.quantity += 1; } else { cart.push({ name, price, quantity: 1, image }); }",
    "          saveCart(cart);",
    "          const orig = btn.textContent;",
    "          btn.textContent = 'Added!';",
    "          setTimeout(() => { btn.textContent = orig; }, 1500);",
    "        });",
    "      });",
    "    }",
    "",
    "    // Wire 'Checkout' buttons",
    "    function wireCheckoutButtons() {",
    "      document.querySelectorAll('button, a').forEach((el) => {",
    "        const text = (el.textContent || '').toLowerCase();",
    "        if (!(text.includes('checkout') || text.includes('check out') || text.includes('proceed to pay'))) return;",
    "        if ((el as HTMLElement).dataset.checkoutWired) return;",
    "        (el as HTMLElement).dataset.checkoutWired = 'true';",
    "        el.addEventListener('click', async (e) => {",
    "          e.preventDefault();",
    "          e.stopPropagation();",
    "          const cart = getCart();",
    "          if (cart.length === 0) { alert('Your cart is empty'); return; }",
    "          const btn = el as HTMLElement;",
    "          const origText = btn.textContent;",
    "          btn.textContent = 'Processing...';",
    "          try {",
    "            const res = await fetch(API_BASE + '/create-checkout', {",
    "              method: 'POST',",
    "              headers: { 'Content-Type': 'application/json' },",
    "              body: JSON.stringify({ items: cart, successUrl: window.location.origin + '/?checkout=success', cancelUrl: window.location.href }),",
    "            });",
    "            const data = await res.json();",
    "            if (data.url) { saveCart([]); window.location.href = data.url; }",
    "            else { btn.textContent = data.error || 'Checkout unavailable'; setTimeout(() => { btn.textContent = origText; }, 3000); }",
    "          } catch { btn.textContent = 'Error - try again'; setTimeout(() => { btn.textContent = origText; }, 3000); }",
    "        });",
    "      });",
    "    }",
    "",
    "    wireCartButtons();",
    "    wireCheckoutButtons();",
    "",
    "    // Re-wire on DOM changes",
    "    const cartObserver = new MutationObserver(() => { wireCartButtons(); wireCheckoutButtons(); });",
    "    cartObserver.observe(document.body, { childList: true, subtree: true });",
    "",
      "    return () => { observer.disconnect(); cartObserver.disconnect(); };",
      "  }, [projectId]);",
      "",
      "  return null;",
      "}",
    ].join('\n');
    tree.addFile('src/components/FormAutoWire.tsx', formAutoWire, 'component');

    tree.addFile('src/components/ClientLayout.tsx', clientLayout, 'component');

    // Patch the root layout to wrap children with ClientLayout
    const layoutVFile = tree.getFile('src/app/layout.tsx');
    if (layoutVFile && !layoutVFile.content.includes('ClientLayout')) {
      const patched = layoutVFile.content
        .replace(
          '{children}',
          '<ClientLayout>{children}</ClientLayout>'
        )
        .replace(
          "import './globals.css';",
          "import './globals.css';\nimport ClientLayout from '@/components/ClientLayout';"
        );
      tree.addFile('src/app/layout.tsx', patched, 'page');
    }
  }

  // ─── Pre-deploy validation: stub missing files, fix imports, add 'use client' ───
  validateAndFixFileTree(tree);

// Force-override next.config.js to skip TS/ESLint errors in AI-generated code
  const NC_CONTENT = [
    "/** @type {import('next').NextConfig} */",
    "const nextConfig = {",
    "  typescript: { ignoreBuildErrors: true },",
    "  eslint: { ignoreDuringBuilds: true },",
    "  images: {",
    "    remotePatterns: [",
    "      { protocol: 'https', hostname: '**' },",
    "    ],",
    "  },",
    "};",
    "",
    "module.exports = nextConfig;",
    ""
  ].join('\n');
  tree.addFile('next.config.js', NC_CONTENT, 'config');

  // Add build-retry.js for resilient builds
  // Uses string array to avoid template literal escaping issues
  const BUILD_RETRY = generateBuildRetryScript();
  tree.addFile('build-retry.js', BUILD_RETRY, 'config');

    // Force-override package.json to make build always succeed
    const projectName = project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
    const PKG_CONTENT = JSON.stringify({
      name: projectName,
      version: "0.1.0",
      private: true,
      scripts: {
        dev: "next dev",
        build: "node build-retry.js",
        start: "next start",
        lint: "next lint"
      },
      dependencies: {
        next: "^14.2.0",
        react: "^18.3.0",
        "react-dom": "^18.3.0",
        tailwindcss: "^3.4.0",
        autoprefixer: "^10.4.0",
        postcss: "^8.4.0",
        clsx: "^2.1.0",
        "tailwind-merge": "^2.4.0",
        "lucide-react": "^0.400.0"
      },
      devDependencies: {
        "@types/node": "^20.0.0",
        "@types/react": "^18.3.0",
        "@types/react-dom": "^18.3.0",
        typescript: "^5.4.0",
        eslint: "^8.57.0",
        "eslint-config-next": "^14.2.0"
      }
    }, null, 2);
    tree.addFile('package.json', PKG_CONTENT, 'config');

  // 5. Derive Vercel project name from slug (must be unique, lowercase, alphanumeric + hyphens)
  const vercelProjectName = project.vercel_project_name || `sc-${project.slug}`;
  const subdomain = `${project.slug}.${PLATFORM_DOMAIN}`;

  // 6. Deploy to Vercel using platform token
  const deployment = await deployToVercel(tree, {
    vercelToken: PLATFORM_TOKEN,
    projectName: vercelProjectName,
    teamId: TEAM_ID,
  });

  // 7. Brief wait for Vercel to index the new project, then add domain
  // The deployment builds asynchronously — we don't need to wait for READY
  // to add the domain alias. Vercel will serve it once the build finishes.
  await sleep(2000);

  // 8. Get the actual Vercel project ID (not deployment ID)
  let vercelProjectId = deployment.deploymentId; // fallback
  try {
    const vercelProject = await getVercelProject(vercelProjectName, {
      token: PLATFORM_TOKEN,
      teamId: TEAM_ID,
    });
    if (vercelProject) {
      vercelProjectId = vercelProject.id;
    }
  } catch {
    // Use deployment ID as fallback
  }

  // 9. Add subdomain alias to the Vercel project with retry
  let domainAdded = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await addDomainToProject(vercelProjectName, subdomain, {
        token: PLATFORM_TOKEN,
        teamId: TEAM_ID,
      });
      domainAdded = true;
      break;
    } catch (domainError) {
      const msg = (domainError as Error).message || '';
      // Domain already exists on this project — that's fine
      if (msg.includes('already') || msg.includes('DOMAIN_ALREADY_EXISTS')) {
        domainAdded = true;
        break;
      }
      // Project not ready yet, wait and retry
      if (attempt < 2) {
        await sleep(2000);
      }
    }
  }

  if (!domainAdded) {
    console.error(`Failed to add domain alias ${subdomain} to project ${vercelProjectName}`);
    // Don't mark as published if domain wasn't added — the URL won't work
    throw new GenerationError(
      'Publishing failed while connecting the site domain. Please try again.'
    );
  }

    // 9b. Wait for Vercel build to complete (up to 120s)
    // This prevents DEPLOYMENT_NOT_FOUND when user visits the URL immediately
    let deploymentReady = false;
    let deploymentState = 'UNKNOWN';
    try {
      const { ready, state } = await waitForDeploymentReady(
        deployment.deploymentId,
        { token: PLATFORM_TOKEN, teamId: TEAM_ID },
        120000,  // 2 minutes max wait
        5000     // poll every 5s
      );
      deploymentReady = ready;
      deploymentState = state;
      if (!ready) {
        console.warn(`Deployment ${deployment.deploymentId} not ready after 120s (state: ${state})`);
      }
    } catch (waitError) {
      console.warn('Error waiting for deployment ready:', waitError);
    }

    // If the build failed, don't mark as published — throw error so the user knows
    if (deploymentState === 'ERROR' || deploymentState === 'CANCELED') {
      // Update project status to reflect the failure
      await admin
        .from('projects')
        .update({
          status: 'generated', // revert to generated so user can retry
          vercel_project_name: vercelProjectName,
          vercel_project_id: vercelProjectId,
        })
        .eq('id', projectId);

      console.error(
        `Website build failed on Vercel for project ${projectId} (state: ${deploymentState})`
      );
      throw new GenerationError(
        'Website build failed during publish. Try regenerating the site or editing the code, then publish again.'
      );
    }

    // If the deployment timed out (still building), mark as 'deployed' not 'published'
    // so the URL isn't shown to the user until the build actually succeeds
    if (deploymentState === 'TIMEOUT') {
      await admin
        .from('projects')
        .update({
          status: 'deployed', // intermediate state — not yet ready for users
          vercel_project_name: vercelProjectName,
          vercel_project_id: vercelProjectId,
          vercel_deployment_url: deployment.url,
        })
        .eq('id', projectId);

      console.warn(
        `Deployment ${deployment.deploymentId} timed out — marked as 'deployed' instead of 'published'. ` +
        'The site may become available once the build completes.'
      );

      return {
        domain: subdomain,
        deploymentId: deployment.deploymentId,
        vercelProjectName,
        status: 'deploying' as const,
      };
    }

  // 10. Update project in DB. published_version_id pins what's live so we can
  //     roll back deterministically without depending on "latest complete".
  await admin
    .from('projects')
    .update({
      status: 'published',
      published_url: `https://${subdomain}`,
      published_at: new Date().toISOString(),
      published_version_id: version.id,
      vercel_project_name: vercelProjectName,
      vercel_project_id: vercelProjectId,
      vercel_deployment_url: deployment.url,
    })
    .eq('id', projectId);

  // 11. Upsert domain record
  // Delete any existing temporary domain for this project first
  await admin
    .from('domains')
    .delete()
    .eq('project_id', projectId)
    .eq('domain_type', 'temporary');

  await admin.from('domains').insert({
    project_id: projectId,
    user_id: userId,
    domain: subdomain,
    domain_type: 'temporary',
    status: domainAdded ? 'active' : 'pending',
    dns_configured: domainAdded,
  });

  return {
    status: 'published' as const,
    url: `https://${subdomain}`,
    domain: subdomain,
    deploymentId: deployment.deploymentId,
    vercelProjectName,
  };
}

/**
 * Add a custom domain to an already-published project.
 */
export async function addCustomDomain(
  projectId: string,
  userId: string,
  customDomain: string,
  domainType: 'purchased' | 'external'
): Promise<{ verificationNeeded: boolean; instructions?: string[] }> {
  const admin = createAdminClient();

  // Get project's Vercel project name
  const { data: project } = await admin
    .from('projects')
    .select('vercel_project_name')
    .eq('id', projectId)
    .single();

  if (!project?.vercel_project_name) {
    throw new Error('Project must be published first');
  }

  // Add domain to Vercel
  const domainInfo = await addDomainToProject(
    project.vercel_project_name,
    customDomain,
    { token: PLATFORM_TOKEN, teamId: TEAM_ID }
  );

  // Create domain record
  const verificationToken = crypto.randomUUID();
  await admin.from('domains').insert({
    project_id: projectId,
    user_id: userId,
    domain: customDomain,
    domain_type: domainType,
    status: domainInfo.verified ? 'active' : 'pending',
    dns_configured: domainInfo.configured,
    verification_token: verificationToken,
  });

  // Update project custom_domain
  await admin
    .from('projects')
    .update({ custom_domain: customDomain })
    .eq('id', projectId);

  if (!domainInfo.verified) {
    return {
      verificationNeeded: true,
      instructions: [
        `Add a CNAME record for "${customDomain}" pointing to "cname.vercel-dns.com"`,
        `DNS propagation typically takes 5-30 minutes`,
        `Click "Verify" once you've added the DNS record`,
      ],
    };
  }

  return { verificationNeeded: false };
}
