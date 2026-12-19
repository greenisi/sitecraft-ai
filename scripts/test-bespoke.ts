/**
 * Unit tests for the pure logic behind bespoke generation. No network, no keys.
 *
 *   npx tsx scripts/test-bespoke.ts
 */
import assert from 'node:assert/strict';
import { fontsUsedInCss, googleFontsHref, resolveFont, resolveFontOr } from '../src/lib/ai/bespoke/fonts';
import { isBespokeBuild } from '../src/lib/ai/bespoke/mode';
import { pageFilePath, pagePrefix } from '../src/lib/ai/bespoke/prompts';
import { makeRevealsFailOpen, sanitizeSiteCss } from '../src/lib/ai/bespoke/site-css';
import { extractProjectId, HONESTY_CHECKED, honestyIssues, parseDirection, prefixBlueprintSections, scrubFreeOffers, tidyDoubleHyphens } from '../src/lib/ai/bespoke/pipeline';
import { buildVerifiedGallery, collectPhotos, parseDescribedVerdicts, parsePexelsResults, parseVerdicts, replaceRejectedPhotos, stripPhotos, verifiedGalleryBlock } from '../src/lib/ai/bespoke/photo-check';
import { extractCopy, parseClaimAudit } from '../src/lib/ai/bespoke/fact-check';
import { generateDynamicsRuntimeComponent } from '../src/lib/templates/base/dynamics-runtime';
import { parseIconImport } from '../src/lib/preview/icon-imports';
import { generateGlobalsCss } from '../src/lib/templates/base/globals-css';
import { generateRootLayout } from '../src/lib/templates/base/root-layout';
import type { DesignSystem, GenerationConfig, PageBlueprint } from '../src/types/project';

let passed = 0;
function test(name: string, run: () => void) {
  try {
    run();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    throw err;
  }
}

const blueprint = {
  pages: [
    { path: '/', title: 'Home', sections: [{ componentName: 'Hero' }, { componentName: 'HomeProof' }] },
    { path: '/about', title: 'About', sections: [{ componentName: 'Hero' }] },
    { path: '/get-a-quote', title: 'Quote', sections: [] },
  ],
} as unknown as PageBlueprint;

console.log('fonts');
test('resolves a family whatever the case or quoting', () => {
  assert.equal(resolveFont("'fraunces', serif"), 'Fraunces');
  assert.equal(resolveFont('  WORK SANS '), 'Work Sans');
});
test('rejects a family that is not in the catalogue', () => {
  assert.equal(resolveFont('Comic Sans MS'), null);
  assert.equal(resolveFont(undefined), null);
  assert.equal(resolveFontOr('Not A Font', 'Inter'), 'Inter');
});
test('builds one request for several families and drops unknown ones', () => {
  const href = googleFontsHref(['Fraunces', 'Work Sans', 'Fraunces', 'Made Up Font', undefined]);
  assert.ok(href);
  assert.equal(href!.match(/Fraunces/g)!.length, 1);
  assert.ok(href!.includes('Work+Sans'));
  assert.ok(!href!.includes('Made'));
  assert.ok(href!.startsWith('https://fonts.googleapis.com/css?family='));
});
test('returns no link when nothing usable was asked for', () => {
  assert.equal(googleFontsHref(['Nope', undefined]), null);
});
test('finds the families a stylesheet names', () => {
  const css = `:root { --rr-font-display: 'Staatliches', sans-serif; } .a { font-family: "Work Sans", system-ui; }`;
  const found = fontsUsedInCss(css);
  assert.ok(found.includes('Staatliches'));
  assert.ok(found.includes('Work Sans'));
});

console.log('mode');
test('paid tiers build bespoke, quick tiers do not', () => {
  assert.equal(isBespokeBuild('pro-build', undefined), true);
  assert.equal(isBespokeBuild('architect', undefined), true);
  assert.equal(isBespokeBuild('quick-build', undefined), false);
  assert.equal(isBespokeBuild(undefined, undefined), false);
});
test('the environment switch overrides the tier both ways', () => {
  assert.equal(isBespokeBuild('architect', 'off'), false);
  assert.equal(isBespokeBuild('quick-build', 'all'), true);
});

console.log('pages');
test('page prefixes and file paths', () => {
  assert.equal(pagePrefix('/'), 'Home');
  assert.equal(pagePrefix('/about'), 'About');
  assert.equal(pagePrefix('/get-a-quote'), 'GetAQuote');
  assert.equal(pageFilePath('/'), 'src/app/page.tsx');
  assert.equal(pageFilePath('/about'), 'src/app/about/page.tsx');
});
test('same-named sections on two pages get different file names', () => {
  const out = prefixBlueprintSections(blueprint);
  assert.deepEqual(out.pages[0].sections.map((s) => s.componentName), ['HomeHero', 'HomeProof']);
  assert.deepEqual(out.pages[1].sections.map((s) => s.componentName), ['AboutHero']);
  assert.equal(blueprint.pages[0].sections[0].componentName, 'Hero', 'input is not mutated');
});

console.log('brief');
test('the project id is taken off the end of the prompt', () => {
  const got = extractProjectId('website for my roofing company\n\nprojectId: "abc-123"');
  assert.deepEqual(got, { projectId: 'abc-123', prompt: 'website for my roofing company' });
  assert.deepEqual(extractProjectId('just a prompt'), { projectId: 'PROJECT_ID', prompt: 'just a prompt' });
  assert.deepEqual(extractProjectId(undefined), { projectId: 'PROJECT_ID', prompt: '' });
});
test('a direction is read out of a fenced, chatty answer', () => {
  const raw = 'Here you go:\n```json\n' + JSON.stringify({
    reading: { customer: 'Homeowners after a storm', contentAngles: ['How a tear-off works'], customerQuestions: ['How long?'] },
    concept: 'Job-site paperwork',
    fonts: { display: 'staatliches', body: 'Work Sans', accent: 'Not Real' },
    motion: ['a'], devices: ['b'],
    phoneTabs: [
      { label: 'Home', icon: 'Home', href: '/' },
      { label: 'About', icon: 'bad icon!', href: '/about' },
      { label: 'Ghost', icon: 'Ghost', href: '/nowhere' },
      { label: 'More', icon: 'Menu', href: '#more' },
    ],
  }) + '\n```';
  const direction = parseDirection(raw, blueprint);
  assert.equal(direction.fonts.display, 'Staatliches');
  assert.equal(direction.fonts.accent, 'JetBrains Mono', 'unknown family falls back');
  assert.equal(direction.reading.customer, 'Homeowners after a storm');
  assert.ok(direction.reading.worry.length > 0, 'missing fields get a safe default');
  assert.deepEqual(direction.phoneTabs.map((tab) => tab.href), ['/', '/about', '#more'], 'tab to a missing page is dropped');
  assert.equal(direction.phoneTabs[1].icon, 'Circle');
});
test('a direction with no usable tabs gets one per page', () => {
  const direction = parseDirection('{"concept":"x"}', blueprint);
  assert.deepEqual(direction.phoneTabs.map((tab) => tab.href), ['/', '/about', '/get-a-quote']);
});
test('an answer with no JSON is an error, so the build can fall back', () => {
  assert.throws(() => parseDirection('sorry, no', blueprint));
});

console.log('fact check');
test('covers section components and page files, not scaffolding', () => {
  for (const path of ['src/components/HomeHero.tsx', 'src/app/page.tsx', 'src/app/about/page.tsx']) assert.ok(HONESTY_CHECKED.test(path), path);
  for (const path of ['src/app/layout.tsx', 'src/app/site.css', 'src/components/kit/Thing.tsx', 'src/lib/x.tsx']) assert.ok(!HONESTY_CHECKED.test(path), path);
});
test('flags a claim the owner never made, in a page description too', () => {
  const art = { industry: 'roofing' } as never;
  const file = { path: 'src/app/page.tsx', type: 'page' as const, content: "export const metadata = { description: 'Licensed, insured roofers.' };\nexport default function Page() { return <main /> }" };
  const found = honestyIssues(file, art, 'Ridgeline Roofing roof repair');
  assert.ok(found.some((issue) => /licensed/.test(issue)), JSON.stringify(found));
  assert.deepEqual(honestyIssues({ ...file, content: file.content.replace('Licensed, insured roofers.', 'Roof repair and replacement.') }, art, 'Ridgeline Roofing roof repair'), []);
});

test('double hyphens between words become a comma, code is untouched', () => {
  assert.equal(tidyDoubleHyphens('no pressure -- no runaround'), 'no pressure, no runaround');
  const code = "let i = 3; i--; const a = 'var(--rr-ink)'; // -- note\nstyle={{ '--x': 1 }}";
  assert.equal(tidyDoubleHyphens(code), code);
});

console.log('photos');
const photoFiles = [
  { path: 'src/components/A.tsx', content: '<img src="https://images.unsplash.com/photo-111-aaa?w=1200&q=80" alt="roofer on a pitched roof" />\n<img src="https://images.unsplash.com/photo-222-bbb?w=800" alt="plate of food" />' },
  { path: 'src/components/B.tsx', content: '<img src="https://images.unsplash.com/photo-111-aaa?w=600" alt="again" />' },
  { path: 'src/lib/x.json', content: 'https://images.unsplash.com/photo-999-zzz' },
];
test('each photo is collected once, with its alt text', () => {
  assert.deepEqual(collectPhotos(photoFiles), [
    { id: 'photo-111-aaa', alt: 'roofer on a pitched roof' },
    { id: 'photo-222-bbb', alt: 'plate of food' },
  ]);
});
test('verdicts are read leniently and bad answers reject nothing', () => {
  const batch = collectPhotos(photoFiles);
  assert.deepEqual(parseVerdicts('Sure: [{"n":1,"ok":true},{"n":2,"ok":false},{"n":9,"ok":false}]', batch), ['photo-222-bbb']);
  assert.deepEqual(parseVerdicts('no idea', batch), []);
  assert.deepEqual(parseVerdicts('[oops', batch), []);
});
test('a rejected photo is swapped for an accepted one, sizing kept', () => {
  const out = replaceRejectedPhotos(photoFiles, ['photo-222-bbb'], ['photo-111-aaa']);
  assert.ok(out[0].content.includes('photo-111-aaa?w=800'));
  assert.ok(!out[0].content.includes('photo-222-bbb'));
  assert.equal(out[1], photoFiles[1], 'untouched files are returned as they were');
  assert.equal(replaceRejectedPhotos(photoFiles, ['photo-222-bbb'], []), photoFiles, 'nothing to swap in means no change');
});

test('search results become bare image URLs from the photo host only', () => {
  const urls = parsePexelsResults({ photos: [
    { src: { original: 'https://images.pexels.com/photos/1/pexels-photo-1.jpeg?x=1' } },
    { src: { original: 'https://evil.test/a.jpg' } },
    { src: {} },
  ] });
  assert.deepEqual(urls, ['https://images.pexels.com/photos/1/pexels-photo-1.jpeg']);
  assert.deepEqual(parsePexelsResults({ error: 'nope' }), []);
});
test('only photos a reviewer accepted make the set, with what they show', () => {
  const urls = ['https://images.pexels.com/a.jpeg', 'https://images.pexels.com/b.jpeg'];
  const kept = parseDescribedVerdicts('[{"n":1,"ok":true,"shows":"roofer on a roof"},{"n":2,"ok":false,"shows":"pasta"},{"n":7,"ok":true}]', urls);
  assert.deepEqual(kept, [{ url: urls[0], shows: 'roofer on a roof' }]);
  const block = verifiedGalleryBlock(kept);
  assert.ok(block.includes(`- ${urls[0]} : roofer on a roof`) && !block.includes('b.jpeg'));
});

console.log('runtime');
test('the motion kit is in the runtime and authored reveals are observed', () => {
  const runtime = generateDynamicsRuntimeComponent();
  for (const part of ['[data-progress]', "setProperty('--p'", '[data-magnetic],[data-tilt]', "querySelectorAll<HTMLElement>('[data-reveal]')", 'prefers-reduced-motion']) {
    assert.ok(runtime.includes(part), `runtime is missing ${part}`);
  }
});

console.log('stylesheet');
test('build-time directives are removed and layer contents kept', () => {
  const css = sanitizeSiteCss(`@import url('https://x.test/a.css');\n@tailwind base;\n@layer components { .a { color: red; @apply p-4; } }\n.b { color: blue; }</style><script>`);
  assert.ok(!/@import|@tailwind|@apply|@layer|<\/style|<script/.test(css));
  assert.ok(css.includes('.a { color: red;'));
  assert.ok(css.includes('.b { color: blue; }'));
});
test('a reveal rule cannot hide content unless the runtime is running', () => {
  const css = makeRevealsFailOpen(`/* reveals */\n[data-reveal] { opacity: 0; }\n[data-reveal="left"],\n.card { transform: none; }\n@keyframes x { from { opacity: 0; } }`);
  assert.ok(css.includes('html[data-motion] [data-reveal] { opacity: 0; }'));
  assert.ok(css.includes('html[data-motion] [data-reveal="left"],'));
  assert.ok(css.includes('\n.card { transform: none; }'), 'unrelated selectors are untouched');
  assert.ok(css.includes('/* reveals */'));
  assert.ok(css.includes('@keyframes x { from { opacity: 0; } }'));
});
test('other "revealed" class names are mapped to the one the runtime sets', () => {
  const css = makeRevealsFailOpen(`[data-reveal].is-revealed .u { width: 100%; }\n[data-reveal="up"].in-view { opacity: 1; }`);
  assert.ok(css.includes('html[data-motion] [data-reveal].is-in .u { width: 100%; }'));
  assert.ok(css.includes('html[data-motion] [data-reveal="up"].is-in { opacity: 1; }'));
});
test('running it twice changes nothing', () => {
  const once = makeRevealsFailOpen('[data-reveal] { opacity: 0; }');
  assert.equal(makeRevealsFailOpen(once), once);
});

console.log('preview icons');
test('plain, aliased and type-only icon imports', () => {
  assert.deepEqual(parseIconImport(' Hammer '), { icon: 'Hammer', local: 'Hammer' });
  assert.deepEqual(parseIconImport('Image as ImageIcon'), { icon: 'Image', local: 'ImageIcon' });
  assert.equal(parseIconImport('type LucideIcon'), null);
  assert.equal(parseIconImport(''), null);
});

console.log('templates');
const designSystem = {
  colors: { primary: { 500: '#111' }, secondary: { 500: '#222' }, accent: { 500: '#333' }, neutral: { 50: '#fff', 900: '#000' } },
  typography: { headingFont: 'Staatliches', bodyFont: 'Work Sans', accentFont: 'JetBrains Mono', scale: {} },
} as unknown as DesignSystem;
const config = { business: { name: "Ridgeline's Roofing", description: 'Roofs.' } } as unknown as GenerationConfig;
test('the bespoke layout renders the site chrome and both stylesheets', () => {
  const layout = generateRootLayout(config, designSystem, { bespoke: { footer: true, tabBar: true } });
  for (const part of ["import './globals.css';", "import './site.css';", '<Navbar />', '<Footer />', '<MobileTabBar />', '<SeoSchema />', '<DynamicsRuntime />', 'Staatliches', 'JetBrains+Mono', 'safe-area-inset-bottom']) {
    assert.ok(layout.includes(part), `layout is missing ${part}`);
  }
  assert.ok(layout.indexOf("'./globals.css'") < layout.indexOf("'./site.css'"), 'site.css loads last so it wins');
});
test('a bespoke layout without a tab bar adds no phone padding', () => {
  const layout = generateRootLayout(config, designSystem, { bespoke: { footer: false, tabBar: false } });
  assert.ok(!layout.includes('MobileTabBar') && !layout.includes('Footer') && !layout.includes('safe-area-inset-bottom'));
});
test('the standard layout is unchanged by the new option', () => {
  const layout = generateRootLayout(config, designSystem);
  assert.ok(!layout.includes('site.css') && !layout.includes('MobileTabBar'));
});
test('bespoke globals skip the font import and the per-section clip', () => {
  const bespoke = generateGlobalsCss(designSystem, { bespoke: true });
  const standard = generateGlobalsCss(designSystem);
  assert.ok(!bespoke.includes('@import url'));
  assert.ok(bespoke.includes('overflow-x: clip'));
  assert.ok(standard.includes('@import url') && standard.includes('section {'));
  assert.ok(bespoke.includes('html[data-motion] [data-reveal]'), 'the fail-open reveal rules stay');
});

test('copy is pulled out of a component and code is left behind', () => {
  const lines = extractCopy(`'use client';
import Link from 'next/link';
const AREAS = ['Tybee Island area', 'Pooler area'];
export default function Hero() {
  return (
    <section className="rl-stage rl-stage--dark" data-progress>
      <h1 className="rl-display"><span style={{ display: 'block' }}>HOUSE FOR 30 YEARS.</span></h1>
      <p>We walk every roof in person.</p>
      <img src="https://images.unsplash.com/photo-1" alt="Roofer on a pitched roof" />
      <Link href="/quote" className="rl-btn rl-btn--accent">Request a quote</Link>
    </section>
  );
}`);
  for (const want of ['Tybee Island area', 'HOUSE FOR 30 YEARS.', 'We walk every roof in person.', 'Roofer on a pitched roof', 'Request a quote']) {
    assert.ok(lines.includes(want), `missing: ${want} in ${JSON.stringify(lines)}`);
  }
  for (const line of lines) {
    assert.ok(!/rl-|next\/link|unsplash|use client|\/quote/.test(line), `code leaked: ${line}`);
  }
});
test('a photo with no replacement is taken out', () => {
  const files = [
    { path: 'src/components/A.tsx', content: '<div className="frame">\n<img\n  src="https://images.unsplash.com/photo-111-aaa?w=1200"\n  alt="x" className="h-full" />\n<img src="https://images.unsplash.com/photo-222-bbb?w=800" alt="y" /></div>' },
    { path: 'src/app/site.css', content: ".a { background-image: url('https://images.unsplash.com/photo-111-aaa?w=1600'); }" },
  ];
  const out = stripPhotos(files, ['photo-111-aaa']);
  assert.ok(!out[0].content.includes('photo-111-aaa') && out[0].content.includes('photo-222-bbb') && out[0].content.includes('className="frame"'));
  assert.equal(out[1].content, '.a { background-image: none; }');
});
test('an offer the owner never made loses its "free"', () => {
  assert.equal(scrubFreeOffers('FREE INSPECTION', 'roofing in Savannah'), 'INSPECTION');
  assert.equal(scrubFreeOffers('Get Your Free Quote today', 'roofing'), 'Get Your Quote today');
  assert.equal(scrubFreeOffers('Book a free inspection.', 'roofing'), 'Book an inspection.');
  assert.equal(scrubFreeOffers('Request a free, written estimate', 'roofing'), 'Request a written estimate');
  assert.equal(scrubFreeOffers('Free inspection requests', 'roofing'), 'Inspection requests');
  assert.equal(scrubFreeOffers('Free inspection', 'we do free inspections'), 'Free inspection');
  assert.equal(scrubFreeOffers('lead-free solder, free of charge', 'x'), 'lead-free solder, free of charge');
});
test('the claim audit answer is parsed and bad entries dropped', () => {
  const paths = ['src/components/A.tsx', 'src/components/B.tsx'];
  const claims = parseClaimAudit('Here: [{"f":1,"text":"30 YEARS","why":"lifespan not given"},{"f":9,"text":"x"},{"f":2,"text":""},{"f":2,"text":"Savile Row"}] done', paths);
  assert.deepEqual(claims.map((c) => [c.path, c.text]), [['src/components/A.tsx', '30 YEARS'], ['src/components/B.tsx', 'Savile Row']]);
  assert.deepEqual(parseClaimAudit('nothing', paths), []);
  assert.deepEqual(parseClaimAudit('[oops', paths), []);
});
test('the runtime shrinks a headline that does not fit', () => {
  const runtime = generateDynamicsRuntimeComponent();
  assert.ok(runtime.includes("'h1, h2, h3'") && runtime.includes('scrollWidth'));
  assert.ok(runtime.includes('watchSides') && runtime.includes('paddingBottom'), 'the phone watcher is in');
});

console.log(`\n${passed} tests passed`);
