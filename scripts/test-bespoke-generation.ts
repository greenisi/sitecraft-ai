/**
 * Drives runGenerationPipeline down the bespoke path (no credits, no DB
 * writes) and writes the generated files to GEN_OUT for inspection.
 *
 *   GEN_OUT=/some/dir npx tsx --env-file=.env.local scripts/test-bespoke-generation.ts roofing
 *
 * The briefs are deliberately thin, the way real owners write them, so the run
 * also shows what the hidden brief-reading step makes of a one-line prompt.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runGenerationPipeline } from '../src/lib/ai/pipeline';
import type { GenerationConfig } from '../src/types/project';

const OUT = process.env.GEN_OUT || '/private/tmp/gen-bespoke';
const preset = process.argv[2] || 'roofing';

const base = {
  siteType: 'local-service',
  modelTier: process.env.GEN_TIER || 'pro-build',
  branding: {
    primaryColor: '#1f2937',
    secondaryColor: '#6b7280',
    accentColor: '#f59e0b',
    fontHeading: 'Inter',
    fontBody: 'Inter',
    style: 'modern',
  },
  sections: [
    { id: 'hero', type: 'hero', order: 0 },
    { id: 'services', type: 'features', order: 1 },
    { id: 'about', type: 'about', order: 2 },
    { id: 'cta', type: 'cta', order: 3 },
  ],
  navigation: { navbarStyle: 'light', navbarPosition: 'fixed', footerStyle: 'multi-column' },
};

const PRESETS: Record<string, Partial<GenerationConfig>> = {
  roofing: {
    business: {
      name: 'Ridgeline Roofing',
      description: 'Roof repair and replacement in Savannah.',
      industry: 'Roofing',
      targetAudience: 'Homeowners',
    },
    aiPrompt: 'website for my roofing company',
  },
  tailor: {
    business: {
      name: 'Thimble & Chalk',
      description: 'Alterations and made-to-measure tailoring.',
      industry: 'Tailoring',
      targetAudience: 'Local customers',
    },
    aiPrompt: 'i do alterations and custom suits, need a site',
  },
};

const config = { ...base, ...(PRESETS[preset] ?? PRESETS.roofing) } as unknown as GenerationConfig;

async function main() {
  const started = Date.now();
  const at = () => `[${Math.round((Date.now() - started) / 1000)}s]`;
  const collected = new Map<string, string>();

  for await (const event of runGenerationPipeline(config)) {
    if (event.type === 'stage-start') console.log(`${at()} -> ${event.stage}`);
    if (event.type === 'component-start') console.log(`${at()}    start ${event.componentName}`);
    if (event.type === 'error') console.error(`[ERROR] ${event.stage}: ${event.error}`);
    if (event.type === 'quality-report') console.log(`${at()} quality ${event.score}`, event.issues);
    if (event.type === 'component-complete' && event.file) {
      if (!collected.has(event.file.path)) console.log(`${at()}    file  ${event.file.path}`);
      collected.set(event.file.path, event.file.content);
    }
    if (event.type === 'generation-complete') {
      for (const [path, content] of collected) {
        const target = join(OUT, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, 'utf8');
      }
      console.log(`\nWROTE ${collected.size} files to ${OUT}`);
    }
  }
  console.log(`DONE in ${Math.round((Date.now() - started) / 1000)}s`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
