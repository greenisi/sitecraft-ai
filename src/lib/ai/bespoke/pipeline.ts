import type { GenerationConfig, DesignSystem, PageBlueprint } from '@/types/project';
import type { GenerationEvent, VirtualFile } from '@/types/generation';
import { completeGenerationText, streamGenerationText, withRetry } from '../client';
import { getModelConfig, DEFAULT_PRO_TIER, type ModelConfig } from '../models';
import { extractCompletedBlocks } from '../parsers';
import { createGalleryContext } from '../image-guard';
import { buildGalleryPromptBlock, getIndustryGallery } from '../image-gallery';
import { enforceLinkIntegrity } from '../link-guard';
import { injectBookingForm } from '../booking-injector';
import { scrubFabricatedContacts } from '../fabrication-scrub';
import { scrubFormulaicHeadings } from '../heading-scrub';
import { evaluateDesignQuality } from '../design-quality-gate';
import type { ArtDirectionContract } from '../art-direction';
import { finalizeGeneratedFile } from '../pipeline';
import { generateGlobalsCss } from '@/lib/templates/base/globals-css';
import { generateRootLayout } from '@/lib/templates/base/root-layout';
import { generatePageFile } from '@/lib/export/file-tree';
import { resolveFontOr } from './fonts';
import {
  buildVerifiedGallery,
  collectPhotos,
  findWrongPhotos,
  keepLivePhotos,
  replaceRejectedPhotos,
  stripPhotos,
  verifiedGalleryBlock,
} from './photo-check';
import { sanitizeSiteCss } from './site-css';
import { auditClaims } from './fact-check';
import {
  buildDirectionPrompts,
  buildFoundationPrompts,
  buildPagePrompts,
  pageFilePath,
  pagePrefix,
  type BespokeDirection,
  type PhoneTab,
} from './prompts';

type GeneratedFile = { path: string; content: string; type: VirtualFile['type'] };
type BespokeEvent = GenerationEvent & { _files?: GeneratedFile[] };

/** Thrown when the foundation pass yields nothing a page could be built on. */
export class BespokeFoundationError extends Error {}

const SITE_CSS_PATH = 'src/app/site.css';
const TOKENS = { direction: 6000, foundation: 40000, page: 40000 } as const;
/** How many page passes run at once. */
const PAGE_CONCURRENCY = 4;
/** Files the fact check reads: every section component and every page file. */
export const HONESTY_CHECKED = /^src\/(?:components\/[^/]+|app\/(?:.+\/)?page)\.tsx$/;
/** Most files the fact check will rewrite in one build. */
const MAX_HONESTY_REPAIRS = 14;
/** A site with more pages than this builds the first ones bespoke and stops. */
const MAX_PAGES = 6;

function inferFileType(filePath: string): VirtualFile['type'] {
  if (filePath.includes('/app/') && /(page|layout)\.tsx$/.test(filePath)) return 'page';
  if (filePath.endsWith('.css')) return 'style';
  if (filePath.endsWith('.json')) return 'config';
  return 'component';
}

function componentNameOf(filePath: string): string {
  return filePath.match(/\/([^/]+)\.(tsx?|jsx?|css)$/)?.[1] ?? filePath;
}

/** The stream route appends `projectId: "..."` to the owner's prompt. */
export function extractProjectId(aiPrompt: string | undefined): { projectId: string; prompt: string } {
  const source = aiPrompt ?? '';
  const match = source.match(/\n*projectId:\s*"([^"]+)"\s*$/);
  if (!match) return { projectId: 'PROJECT_ID', prompt: source };
  return { projectId: match[1], prompt: source.slice(0, match.index).trimEnd() };
}

/** Reads the direction JSON, tolerating a fenced block or stray prose around it. */
export function parseDirection(raw: string, blueprint: PageBlueprint): BespokeDirection {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('direction: no JSON object in the response');
  const data = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;

  const text = (value: unknown, fallback: string) =>
    typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const list = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];

  const fonts = (data.fonts ?? {}) as Record<string, unknown>;
  const routes = new Set(blueprint.pages.map((page) => page.path));
  const tabs: PhoneTab[] = (Array.isArray(data.phoneTabs) ? data.phoneTabs : [])
    .map((tab) => tab as Record<string, unknown>)
    .filter((tab) => typeof tab.label === 'string' && typeof tab.href === 'string')
    .map((tab) => ({
      label: String(tab.label).slice(0, 14),
      icon: /^[A-Z][A-Za-z0-9]+$/.test(String(tab.icon)) ? String(tab.icon) : 'Circle',
      href: String(tab.href),
    }))
    // A tab that points at a page this site does not have is a dead button.
    .filter((tab) => tab.href === '#more' || routes.has(tab.href))
    .slice(0, 5);

  const reading = (data.reading ?? {}) as Record<string, unknown>;

  return {
    reading: {
      customer: text(reading.customer, 'Local customers comparing a few options on their phone.'),
      worry: text(reading.worry, 'Paying for work that turns out worse than promised.'),
      proof: text(reading.proof, 'A clear account of how the work is done and what is included.'),
      pricePoint: text(reading.pricePoint, 'Mid-market.'),
      primaryAction: text(reading.primaryAction, 'Get in touch to book or ask for a quote.'),
      contentAngles: list(reading.contentAngles).slice(0, 10),
      customerQuestions: list(reading.customerQuestions).slice(0, 8),
    },
    concept: text(data.concept, 'A site built from the materials and habits of this trade.'),
    source: text(data.source, 'The business itself.'),
    fonts: {
      display: resolveFontOr(fonts.display, 'Fraunces'),
      body: resolveFontOr(fonts.body, 'Inter'),
      accent: resolveFontOr(fonts.accent, 'JetBrains Mono'),
    },
    shape: text(data.shape, 'Square corners, hairline rules, images cropped tight.'),
    motion: list(data.motion).slice(0, 5),
    devices: list(data.devices).slice(0, 4),
    voice: text(data.voice, 'Plain and specific.'),
    photoQueries: list(data.photoQueries).slice(0, 6),
    hero: text(data.hero, 'An enormous headline that fills the first screen, one line in the accent colour, over a full-bleed dark surface.'),
    centerpiece: text(data.centerpiece, 'A which-service-do-I-need chooser: the visitor picks what they are seeing, and it names the job, what happens on the day and what to have ready, then offers the booking form.'),
    phoneTabs: tabs.length >= 2 ? tabs : defaultTabs(blueprint),
  };
}

function defaultTabs(blueprint: PageBlueprint): PhoneTab[] {
  const icons = ['Home', 'LayoutGrid', 'Info', 'Mail', 'Circle'];
  return blueprint.pages.slice(0, 5).map((page, index) => ({
    label: page.path === '/' ? 'Home' : page.title.slice(0, 14),
    icon: icons[index] ?? 'Circle',
    href: page.path,
  }));
}

/**
 * Two pages can plan a section with the same name. Section files are flat in
 * src/components, so the second would overwrite the first; the page prompt
 * tells the model to prefix, and this makes the plan say the same thing.
 */
export function prefixBlueprintSections(blueprint: PageBlueprint): PageBlueprint {
  return {
    ...blueprint,
    pages: blueprint.pages.map((page) => {
      const prefix = pagePrefix(page.path);
      return {
        ...page,
        sections: page.sections.map((section) => ({
          ...section,
          componentName: section.componentName.startsWith(prefix)
            ? section.componentName
            : `${prefix}${section.componentName}`,
        })),
      };
    }),
  };
}

/**
 * Only a couple of trades have a photo set a person has looked at. For every
 * other trade the model recalls photo IDs from memory, and a share of those
 * resolve to something unrelated: the first test build put a plate of food on
 * a roofing site. The generic fallback pool is no better for a trade it was
 * not picked for. Until there is a real image source, a site in one of those
 * trades may use a single hero photograph and makes the rest of its visuals
 * from type and CSS, which also happens to be how the hand-built sites work.
 */
export const NO_GALLERY_BLOCK = `
=== PHOTOGRAPHY: ONE HERO IMAGE AT MOST ===
There is no checked photo set for this site, and photo ids recalled from memory are usually dead or show the wrong subject. So:
1. The whole site may use ONE photograph, in the home page hero, and only if you are certain both that the id exists and that it shows this trade's work. If you are not certain, use none.
2. Every other visual is made, not found: oversized type, numerals, ruled tables, diagrams and illustrations drawn with CSS or inline SVG, textures and patterns, and the signature devices from the direction. Draw the trade: a roof section, a jacket pattern, a floor plan, a tool.
3. Do not build photo galleries, portfolio grids, before/after sliders, team photos or image cards. Where the page plan asks for one, present the same content as a typographic list, a specification table or a drawn diagram.
4. Pages other than the home page contain no <img> elements.
`;

/**
 * "Fast -- and tidy" reads as a typo on a finished site. Two hyphens between
 * words become a comma. Only the spaced, between-words form is touched, so
 * decrements, CSS custom properties and comment rules are left alone.
 */
export function tidyDoubleHyphens(source: string): string {
  return source.replace(/([A-Za-z0-9.)'\u2019]) -{2,3} (?=[A-Za-z])/g, '$1, ');
}

/**
 * "Free inspection" is an offer, and only the owner can make it. When nothing
 * the owner said contains the word, the offer loses its "free" and keeps its
 * noun and its capitalisation: "FREE QUOTE" becomes "QUOTE".
 */
export function scrubFreeOffers(source: string, ownerSaid: string): string {
  if (/\bfree\b/i.test(ownerSaid)) return source;
  return source.replace(
    /\b(your |a |an |our )?(free|no[- ]cost|complimentary|no[- ]obligation),? (in-home |on-site |roof |written )?(inspection|quote|estimate|consultation|fitting|assessment|measure|callout|evaluation)(s?)\b/gi,
    (_match, lead: string | undefined, _free: string, mid: string | undefined, noun: string, plural: string) => {
      const upper = _free === _free.toUpperCase();
      const capital = /^[A-Z]/.test(_free);
      let rest = `${mid ?? ''}${noun}${plural}`;
      if (upper) rest = rest.toUpperCase();
      else if (capital) rest = rest.charAt(0).toUpperCase() + rest.slice(1);
      let article = lead ?? '';
      if (/^an? $/i.test(article)) {
        const an = /^[aeiou]/i.test(rest);
        article = (/^A/.test(article) ? 'A' : 'a') + (an ? 'n ' : ' ');
        if (lead === lead?.toUpperCase() && upper) article = article.toUpperCase();
      }
      return `${article}${rest}`;
    }
  );
}

/** The gate's fabrication findings for one file, and nothing about its styling. */
export function honestyIssues(
  file: GeneratedFile,
  artDirection: ArtDirectionContract,
  knownFacts: string
): string[] {
  return evaluateDesignQuality([file], artDirection, { knownFacts }).issues.filter((issue) =>
    /^invented /.test(issue)
  );
}

async function repairHonesty(
  model: ModelConfig,
  file: GeneratedFile,
  claims: string[],
  brief: GenerationConfig
): Promise<string | null> {
  const system =
    'You edit one React/TSX file so that it stops stating things the business never said. ' +
    'Return ONLY a single fenced code block with the complete corrected file. No prose.';
  const user = [
    `File: ${file.path}`,
    `Everything the owner told us: ${[brief.business.name, brief.business.description, brief.aiPrompt].filter(Boolean).join(' | ')}`,
    `Problems found:\n${claims.map((claim) => `- ${claim}`).join('\n')}`,
    'Fix them like this:',
    '- Remove every testimonial, review, rating and customer quote. Put in their place plain copy about what a customer can expect, written from the trade itself, in the same layout and with the same class names.',
    '- Remove every claim of being licensed, insured, certified, bonded or award-winning, and any number, year, price, place or named job that the owner did not give. Reword the sentence so it still reads well without it.',
    '- For each quoted phrase above, rewrite the line it sits in so the claim is gone and the line still does its job at the same length. A headline stays a headline of about the same number of words. A quote from a person becomes a plain statement of how the work is done, with no speaker. A list of places keeps only places the owner named, or becomes kinds of work.',
    '- Change nothing else: keep the component name, the imports, the structure, the class names and the motion attributes.',
    '```tsx\n' + file.content + '\n```',
  ].join('\n\n');
  try {
    const raw = await withRetry(
      () => completeGenerationText(model, system, user, 16000, { reasoningEffort: 'low' }),
      { maxRetries: 1 }
    );
    const fenced = raw.match(/```(?:tsx|ts|jsx)?[^\n]*\n([\s\S]*?)```/);
    return fenced ? fenced[1] : null;
  } catch (err) {
    console.error(`[bespoke] honesty repair skipped for ${file.path}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** Collects completed fenced blocks from a model stream. */
async function collectBlocks(
  stream: AsyncGenerator<string>,
  onChunk?: (chunk: string, filePath: string | null) => void
): Promise<Array<{ filePath: string; content: string }>> {
  let buffer = '';
  let current: string | null = null;
  const blocks: Array<{ filePath: string; content: string }> = [];
  const seen = new Set<string>();

  const take = (found: Array<{ filePath: string; content: string }>) => {
    for (const block of found) {
      if (seen.has(block.filePath)) continue;
      seen.add(block.filePath);
      blocks.push({ filePath: block.filePath, content: block.content });
    }
  };

  for await (const chunk of stream) {
    buffer += chunk;
    const header = chunk.match(/```\w+:([^\n]+)/);
    if (header) current = header[1].trim().replace(/^\.\//, '');
    onChunk?.(chunk, current);
    const { blocks: done, remaining } = extractCompletedBlocks(buffer);
    buffer = remaining;
    take(done);
  }
  // A stream that stops mid-file still carries most of that file. Close the
  // fence and let the parse check decide whether it is usable.
  if (buffer.trim()) take(extractCompletedBlocks(`${buffer}\n\`\`\``).blocks);
  return blocks;
}

function streamOptions(model: ModelConfig) {
  return { reasoningEffort: model.reasoningEffort === 'max' ? ('high' as const) : model.reasoningEffort };
}

/**
 * The bespoke replacement for the single-pass component stage.
 *
 *   1. direction   one small JSON call: concept, typefaces, devices, phone tabs
 *   2. foundation  the site's own stylesheet plus the chrome every page shares
 *   3. pages       one call per page, in parallel, each given the foundation
 *
 * It yields the same events as the standard stage, so the stream route, the
 * live preview and file persistence need no changes.
 */
export async function* generateBespokeComponents(
  config: GenerationConfig,
  designSystem: DesignSystem,
  plannedBlueprint: PageBlueprint,
  artDirection: ArtDirectionContract
): AsyncGenerator<BespokeEvent> {
  const model = getModelConfig(config.modelTier ?? DEFAULT_PRO_TIER);
  const { projectId, prompt } = extractProjectId(config.aiPrompt);
  const brief: GenerationConfig = { ...config, aiPrompt: prompt };
  const blueprint = prefixBlueprintSections({
    ...plannedBlueprint,
    pages: plannedBlueprint.pages.slice(0, MAX_PAGES),
  });

  const galleryCtx = createGalleryContext(
    getIndustryGallery(config.business.industry, config.business.description)
  );
  const trade = `${config.business.name}, ${config.business.industry}. ${config.business.description}`;
  const curatedGallery = buildGalleryPromptBlock(config.business.industry, config.business.description);

  const allFiles: GeneratedFile[] = [];
  let completed = 0;
  const expected =
    6 + blueprint.pages.reduce((sum, page) => sum + Math.min(page.sections.length, 8) + 1, 0);

  const emit = (file: GeneratedFile): BespokeEvent => {
    const existing = allFiles.findIndex((item) => item.path === file.path);
    if (existing === -1) {
      allFiles.push(file);
      completed++;
    } else {
      allFiles[existing] = file;
    }
    return {
      type: 'component-complete',
      stage: 'components',
      componentName: componentNameOf(file.path),
      file: { path: file.path, content: file.content },
      totalFiles: Math.max(expected, completed),
      completedFiles: completed,
    };
  };

  yield { type: 'stage-start', stage: 'components', totalFiles: expected, completedFiles: 0 };

  // ── 1. Direction ────────────────────────────────────────────────────────
  yield { type: 'component-start', stage: 'components', componentName: 'Art direction' };
  let direction: BespokeDirection;
  try {
    const prompts = buildDirectionPrompts(brief, designSystem, blueprint);
    const raw = await withRetry(() =>
      completeGenerationText(model, prompts.system, prompts.user, TOKENS.direction, {
        jsonOutput: true,
        reasoningEffort: model.reasoningEffort === 'max' ? 'medium' : model.reasoningEffort,
      })
    );
    direction = parseDirection(raw, blueprint);
  } catch (err) {
    throw new BespokeFoundationError(`direction: ${err instanceof Error ? err.message : String(err)}`);
  }

  // The typefaces are part of the design system from here on: the Tailwind
  // config, the preview and the published layout all read them from it.
  designSystem.typography.headingFont = direction.fonts.display;
  designSystem.typography.bodyFont = direction.fonts.body;
  designSystem.typography.accentFont = direction.fonts.accent;

  // A trade with no hand-picked photo set gets one searched and checked for
  // it while the foundation is written.
  const photoSet = curatedGallery ? null : buildVerifiedGallery(direction.photoQueries, trade);

  // ── 2. Foundation ───────────────────────────────────────────────────────
  const foundationPrompts = buildFoundationPrompts(brief, designSystem, blueprint, direction, projectId);
  const pendingChunks: BespokeEvent[] = [];
  let announced: string | null = null;
  const foundationTask = collectBlocks(
    streamGenerationText(model, foundationPrompts.system, foundationPrompts.user, TOKENS.foundation, streamOptions(model)),
    (chunk, filePath) => {
      // A header can arrive split across chunks; wait for the whole path.
      if (!filePath || !/\.\w+$/.test(filePath)) return;
      const name = componentNameOf(filePath);
      if (name !== announced) {
        announced = name;
        pendingChunks.push({ type: 'component-start', stage: 'components', componentName: name });
      }
      pendingChunks.push({ type: 'component-chunk', stage: 'components', componentName: name, chunk });
    }
  );

  // Drain progress events while the foundation streams.
  const foundation: { blocks: Array<{ filePath: string; content: string }> | null; error: Error | null } = {
    blocks: null,
    error: null,
  };
  foundationTask.then(
    (result) => { foundation.blocks = result; },
    (err) => { foundation.error = err instanceof Error ? err : new Error(String(err ?? 'foundation stream failed')); }
  );
  while (foundation.blocks === null && foundation.error === null) {
    while (pendingChunks.length > 0) yield pendingChunks.shift()!;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  while (pendingChunks.length > 0) yield pendingChunks.shift()!;
  if (foundation.error) {
    throw new BespokeFoundationError(`foundation: ${foundation.error.message}`);
  }

  const blocks = foundation.blocks ?? [];
  const cssBlock = blocks.find((block) => block.filePath.endsWith('site.css'));
  const siteCss = cssBlock ? sanitizeSiteCss(cssBlock.content) : '';
  if (siteCss.length < 800) {
    throw new BespokeFoundationError('foundation: no usable site stylesheet');
  }

  const sharedComponents: Array<{ name: string; content: string }> = [];
  for (const block of blocks) {
    if (block.filePath.endsWith('.css')) continue;
    if (!/^src\/components\/[A-Z][A-Za-z0-9]*\.tsx$/.test(block.filePath)) continue;
    const content = await finalizeGeneratedFile(block.content, block.filePath, galleryCtx);
    if (!content) continue;
    sharedComponents.push({ name: componentNameOf(block.filePath), content });
  }
  if (!sharedComponents.some((component) => component.name === 'Navbar')) {
    throw new BespokeFoundationError('foundation: no Navbar');
  }
  const hasTabBar = sharedComponents.some((component) => component.name === 'MobileTabBar');

  yield emit({ path: SITE_CSS_PATH, content: siteCss, type: 'style' });
  yield emit({
    path: 'src/app/globals.css',
    content: generateGlobalsCss(designSystem, { bespoke: true }),
    type: 'style',
  });
  for (const component of sharedComponents) {
    yield emit({ path: `src/components/${component.name}.tsx`, content: component.content, type: 'component' });
  }
  yield emit({
    path: 'src/app/layout.tsx',
    content: generateRootLayout(config, designSystem, {
      bespoke: {
        footer: sharedComponents.some((component) => component.name === 'Footer'),
        tabBar: hasTabBar,
      },
    }),
    type: 'page',
  });

  // ── 3. Pages, in parallel ───────────────────────────────────────────────
  const sitePhotos = photoSet ? await photoSet : [];
  const galleryBlock =
    curatedGallery || (sitePhotos.length >= 4 ? verifiedGalleryBlock(sitePhotos) : NO_GALLERY_BLOCK);
  const queue: BespokeEvent[] = [];
  const pageResults = new Map<string, GeneratedFile[]>();

  const buildPage = async (page: PageBlueprint['pages'][number]) => {
    const label = page.path === '/' ? 'Home page' : `${page.title} page`;
    queue.push({ type: 'component-start', stage: 'components', componentName: label });
    const prompts = buildPagePrompts({
      config: brief,
      blueprint,
      direction,
      page,
      siteCss,
      sharedComponents,
      projectId,
      galleryBlock,
    });

    let pageBlocks: Array<{ filePath: string; content: string }> = [];
    try {
      pageBlocks = await withRetry(
        () => collectBlocks(streamGenerationText(model, prompts.system, prompts.user, TOKENS.page, streamOptions(model))),
        { maxRetries: 1 }
      );
    } catch (err) {
      console.error(`[bespoke] page ${page.path} failed:`, err instanceof Error ? err.message : err);
    }

    const reserved = new Set(sharedComponents.map((component) => `src/components/${component.name}.tsx`));
    const files: GeneratedFile[] = [];
    for (const block of pageBlocks) {
      // A page pass may not overwrite the shared chrome or the stylesheet.
      if (reserved.has(block.filePath) || block.filePath.endsWith('.css')) continue;
      if (/layout\.tsx$/.test(block.filePath)) continue;
      const content = await finalizeGeneratedFile(block.content, block.filePath, galleryCtx);
      if (!content) continue;
      const file = { path: block.filePath, content, type: inferFileType(block.filePath) };
      files.push(file);
    }

    // If the page file itself was lost, compose one from the sections that
    // did arrive so the route still exists and every link to it works.
    const target = pageFilePath(page.path);
    if (!files.some((file) => file.path === target)) {
      const sections = files
        .filter((file) => /^src\/components\/[^/]+\.tsx$/.test(file.path))
        .map((file) => componentNameOf(file.path));
      if (sections.length > 0) {
        files.push({
          path: target,
          content: generatePageFile(
            page.path,
            sections.map((name) => ({ name, path: `@/components/${name}` })),
            {
              title: page.metadata?.title ?? page.title,
              description: page.metadata?.description ?? '',
            }
          ),
          type: 'page',
        });
      }
    }
    pageResults.set(page.path, files);
    for (const file of files) queue.push({ type: 'component-complete', stage: 'components', file });
  };

  const waiting = [...blueprint.pages];
  const running = new Set<Promise<void>>();
  const launch = () => {
    while (running.size < PAGE_CONCURRENCY && waiting.length > 0) {
      const page = waiting.shift()!;
      const task: Promise<void> = buildPage(page).finally(() => running.delete(task));
      running.add(task);
    }
  };
  launch();
  while (running.size > 0 || queue.length > 0) {
    while (queue.length > 0) {
      const event = queue.shift()!;
      if (event.type === 'component-complete' && event.file) {
        yield emit({
          path: event.file.path,
          content: event.file.content,
          type: inferFileType(event.file.path),
        });
      } else {
        yield event;
      }
    }
    if (running.size > 0) {
      await Promise.race([...running, new Promise((resolve) => setTimeout(resolve, 250))]);
      launch();
    }
  }

  if (!allFiles.some((file) => file.path === 'src/app/page.tsx')) {
    throw new Error('The home page could not be generated.');
  }

  // ── 4. Honesty repair ───────────────────────────────────────────────────
  // The quality gate already knows how to spot an invented testimonial or an
  // unsupported "licensed and insured". Here its verdict is acted on: each
  // file it flags is rewritten once with the claim removed. A rewrite that
  // does not parse is discarded and the original kept, so this cannot break
  // a page; whatever is still flagged shows up in the final report below.
  const knownFacts = [
    config.business?.name,
    config.business?.tagline,
    config.business?.description,
    config.business?.industry,
    prompt,
  ]
    .filter(Boolean)
    .join(' ');
  const before = new Map(allFiles.map((file) => [file.path, file.content]));
  // Section components, and page files too: a page's search description is
  // copy the owner never sees in the preview but Google shows to customers.
  yield { type: 'component-start', stage: 'components', componentName: 'Fact check' };
  // Two rounds: the first reads everything, the second re-reads only what was
  // rewritten, because a rewrite can leave a claim behind or word a new one.
  let toCheck = allFiles.filter((file) => HONESTY_CHECKED.test(file.path));
  for (let round = 0; round < 2 && toCheck.length > 0; round++) {
    // A second reader for what patterns cannot see: a lifespan promised in a
    // headline, a quote "from the owner", a town the owner never named.
    const read = await auditClaims(toCheck, knownFacts);
    const flagged = toCheck
      .map((file) => ({
        file,
        claims: [
          ...honestyIssues(file, artDirection, knownFacts),
          ...read
            .filter((claim) => claim.path === file.path)
            .map((claim) => `the owner never said this: "${claim.text}"${claim.why ? ` (${claim.why})` : ''}`),
        ],
      }))
      .filter((entry) => entry.claims.length > 0)
      .sort((x, y) => y.claims.length - x.claims.length)
      .slice(0, MAX_HONESTY_REPAIRS);
    if (flagged.length === 0) break;
    console.log(`[bespoke] fact check round ${round + 1}: ${flagged.length} file(s) rewritten`);
    const repaired = await Promise.all(
      flagged.map(async ({ file, claims }) => {
        const rewritten = await repairHonesty(model, file, claims, brief);
        const content = rewritten ? await finalizeGeneratedFile(rewritten, file.path, galleryCtx) : null;
        return content ? { ...file, content } : null;
      })
    );
    toCheck = [];
    for (const file of repaired) {
      if (!file) continue;
      const index = allFiles.findIndex((item) => item.path === file.path);
      if (index !== -1) {
        allFiles[index] = file;
        toCheck.push(file);
      }
    }
  }

  for (let index = 0; index < allFiles.length; index++) {
    const file = allFiles[index];
    if (!/\.tsx$/.test(file.path)) continue;
    const content = scrubFreeOffers(file.content, knownFacts);
    if (content !== file.content) allFiles[index] = { ...file, content };
  }

  // ── 5. Photo check ──────────────────────────────────────────────────────
  // Every photograph is looked at before the site ships. One that shows the
  // wrong subject is swapped for one that passed.
  let files: GeneratedFile[] = allFiles.slice();
  const photos = collectPhotos(files);
  if (photos.length > 0) {
    yield { type: 'component-start', stage: 'components', componentName: 'Photo check' };
    // Photos from the site's own checked set need no second look.
    const known = new Set<string>();
    const unknown = photos.filter((photo) => !known.has(photo.id));
    const live = new Set(await keepLivePhotos(unknown.map((photo) => photo.id)));
    const wrong = await findWrongPhotos(unknown.filter((photo) => live.has(photo.id)), trade);
    const good = photos.map((photo) => photo.id).filter((id) => live.has(id) && !wrong.includes(id));
    if (wrong.length > 0) {
      console.log(`[bespoke] photo check rejected ${wrong.length} of ${photos.length}`);
      files = replaceRejectedPhotos(files, wrong, good);
    }
    // A photo that is missing or wrong and has nothing to take its place is
    // taken out: an empty frame in the site's colours beats a stranger's photo.
    const unusable = photos.map((photo) => photo.id).filter((id) => !live.has(id) || (wrong.includes(id) && good.length === 0));
    if (unusable.length > 0) files = stripPhotos(files, unusable);
  }

  // ── 6. Deterministic passes, the same guards the standard path runs ──────
  files = enforceLinkIntegrity(files).files;
  files = injectBookingForm(files).files;
  try {
    files = scrubFabricatedContacts(
      files,
      { phone: null, email: null, address: null },
      [config.business?.name, config.business?.tagline, config.business?.description].filter(Boolean).join(' ')
    ).files;
  } catch (err) {
    console.error('[bespoke] fabrication scrub skipped:', err);
  }
  try {
    files = scrubFormulaicHeadings(files, artDirection.industry, config.business?.name || '').files;
  } catch (err) {
    console.error('[bespoke] heading scrub skipped:', err);
  }
  files = files.map((file) =>
    /\.tsx$/.test(file.path) ? { ...file, content: tidyDoubleHyphens(file.content) } : file
  );
  for (const file of files) {
    if (before.get(file.path) === file.content) continue;
    yield emit(file);
  }

  const quality = evaluateDesignQuality(files, artDirection, { knownFacts });
  yield {
    type: 'quality-report',
    stage: 'components',
    score: quality.score,
    severe: quality.severe,
    issues: quality.issues,
    totalFiles: completed,
    completedFiles: completed,
  };

  yield {
    type: 'stage-complete',
    stage: 'components',
    totalFiles: completed,
    completedFiles: completed,
    _files: files,
  };
}
