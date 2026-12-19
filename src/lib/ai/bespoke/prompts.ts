import type { DesignSystem, GenerationConfig, PageBlueprint } from '@/types/project';
import { formatFontCatalogue } from './fonts';

/**
 * Prompts for the bespoke path.
 *
 * The standard system prompt works by handing the model finished snippets to
 * copy (two hero patterns, a wave divider, a marquee strip, a dot grid). That
 * raises the floor, and it is also why the sites look related to one another.
 * These prompts go the other way: they give the model one written direction
 * for this business, room to write its own stylesheet, and the rules the
 * preview and the publisher actually enforce. They contain no layout to copy.
 */

export interface PhoneTab {
  label: string;
  icon: string;
  href: string;
}

/**
 * What the owner meant but did not type. Most prompts are one line ("website
 * for my nail salon"), and a site built from one line has nothing to say. The
 * direction pass reads the trade the way an experienced strategist would and
 * writes this down once, so every later pass builds from a full brief. The
 * owner never sees it; they see a site that seems to understand the business.
 *
 * It holds inferences about the audience and the content, never facts about
 * this particular business: nothing here may be a number, name, price, address
 * or claim the owner did not give.
 */
export interface BriefReading {
  customer: string;
  worry: string;
  proof: string;
  pricePoint: string;
  primaryAction: string;
  /** What each page should actually talk about, in the trade's own terms. */
  contentAngles: string[];
  /** Questions a real customer asks before buying, answered without invented facts. */
  customerQuestions: string[];
}

export interface BespokeDirection {
  reading: BriefReading;
  /** One sentence: the visual idea this site is built around. */
  concept: string;
  /** Where the idea comes from in the business's own world. */
  source: string;
  fonts: { display: string; body: string; accent: string };
  /** Corner radii, borders, rules, textures, how surfaces are cut. */
  shape: string;
  /** How things move, named so every pass uses the same vocabulary. */
  motion: string[];
  /** Two or three recurring visual devices only this business would have. */
  devices: string[];
  /** How the copy sounds. */
  voice: string;
  /** Stock-photo search phrases for this business, used to build its photo set. */
  photoQueries: string[];
  /** How the home page opens: the one composition a visitor remembers. */
  hero: string;
  /** A working interactive tool on the home page, specific to this trade. */
  centerpiece: string;
  /** Four or five tabs for the phone tab bar. */
  phoneTabs: PhoneTab[];
}

const HONESTY_RULES = `HONESTY. These outrank every instruction about being specific, and outrank the page plan.
- Never invent a fact. No phone number, email, street address, opening hours, price, count of jobs or customers or years, licence, certification, award, named client or piece of equipment unless that exact value is in the brief. "Licensed", "insured", "certified", "family-owned", "since" and "free" are facts too: leave them out unless the brief says them.
- Never invent a place. No city, neighbourhood, county or region unless the brief names it. A brief with no location gets copy with no location. A brief that names one town gets that town only: do not add nearby towns, islands or districts to fill a service-area list or to label example work.
- Never promise a duration or a result. No "lasts 30 years", "done in a day", "guaranteed", no warranty length and no response time unless the brief gives it. A number in a headline is a fact like any other.
- Never invent standing. No "master", "expert", "award-winning", "trusted", "leading", "family", "generations", and no famous street, school or tradition of the trade used as a credential, unless the brief says it.
- Never put words in a person's mouth. No quote from the owner, the founder, a customer or the crew, and no signature. Say it as the site, plainly.
- Never invent social proof. No testimonials, reviews, star ratings, review counts, customer quotes or "trusted by" logos, and no quote attributed to an unnamed "client" or "homeowner". A pull quote is still a testimonial.
- Never invent past work. No named projects, job addresses, dates or years on gallery items. Photos are captioned by the kind of work they show, never as a job this business did.
- The page plan may ask for a section the brief cannot fill honestly (reviews, credentials, a portfolio of named jobs, financing terms, a service-area map). Keep its place in the page and change what it holds: reviews become what a customer can expect at each step, credentials become how the work is done, a portfolio becomes a gallery of kinds of work, financing and area sections become an invitation to ask.
- Where a value is missing, write around it. No phone number means the action is the booking form. No job count means say what the work is.
- Specific copy comes from the trade itself: the method, the materials, what happens on the day, what to ask, what goes wrong when it is done badly.
- No heading may be a stock formula: "Ready to ...?", "Why choose ...", "What our customers say", "Our <trade> services", "Get in touch", "Transform your ...".
- Punctuation is plain: never two hyphens in a row as a dash.`;

const RUNTIME_RULES = `WHAT THE RUNTIME ALLOWS. The live preview compiles these files in the browser, so these are hard limits, not style advice.
- One React component per file, written as \`export default function Name() { ... }\`, in src/components/Name.tsx. The file name and the function name match exactly. Helper functions and constants used by that component live in the same file.
- A file may import only: React hooks from 'react', icons from 'lucide-react', \`Link\` from 'next/link', and other components by default import from '@/components/Name'. Nothing else exists. No framer-motion, no GSAP, no next/image, no next/font, no shared data or utility modules, no context shared between files.
- Images are plain <img> elements with a real https://images.unsplash.com URL, alt text and explicit sizing classes.
- Keep TypeScript light. Type props inline, e.g. \`function Row({ title, body }: { title: string; body: string })\`. No \`interface\` or \`type\` declarations that contain nested braces, no generics on components, no enums.
- Any component that uses state, effects, refs or event handlers starts with 'use client'.
- Tailwind utility classes work, including arbitrary values, and so do the colour tokens (primary, secondary, accent, neutral, each with shades 50 to 950, always written with the shade: \`bg-primary-700\`, never \`bg-primary\`). \`font-heading\`, \`font-body\` and \`font-accent\` are the three typefaces.
- The site's own stylesheet is src/app/site.css. It is plain CSS: no @import, no @apply, no @layer, no @tailwind. The fonts are loaded for you.
- Never leave content hidden waiting for JavaScript. For scroll reveals put \`data-reveal\` on the element (values: "up" is the default, or "left", "right", "scale"). The runtime already hides, moves and reveals these elements and leaves them visible if scripts fail, so site.css must NOT contain a rule that sets opacity, visibility or transform on \`[data-reveal]\` itself. When the element scrolls into view the runtime adds the class \`is-in\` (exactly that name). To animate something inside a revealed block, key it to that: \`[data-reveal].is-in .underline { ... }\`, and give the un-revealed state only under \`html[data-motion] [data-reveal] .underline\`. Entrance animations above the fold are CSS animations that run on load and end fully visible (\`animation-fill-mode: both\`).
- Nothing may be wider than the screen. A sheet, drawer or menu that is closed is \`visibility: hidden\` as well as moved off screen, and phone-only chrome is \`display: none\` from 768px up.
- Honour prefers-reduced-motion in site.css: one media query that turns the site's animations and transitions off.
- Internal links use <Link href="/path"> and point only at pages listed in the brief. No "#" hrefs, no dead buttons.
- Only the top navigation uses a <nav> element. The phone tab bar and any other navigation-like strip use <div role="navigation">.`;

const CRAFT_RULES = `CRAFT. The failure to avoid is a tidy, polite, forgettable page. Safe is wrong here.
- This site is designed for one business. If a section could be moved to another company's site by changing the words, redesign it until it could not.
- The headline must be readable whole. Size it by its longest line: a line of N characters needs a font-size of at most (column width / (N x 0.6)), or / (N x 0.45) in a condensed face, so a single 11-letter word cannot be set at 13vw in a column that is 85vw wide. Break lines so none is longer than about 12 characters at the largest size. No letter of the headline may be cut off by the screen edge, by an overflow:hidden box or by a layer on top of it: the headline sits in its own column and that column ends before any photo or colour layer beside it begins, at every width. Do not run the real headline underneath or across a photo. An outlined or tinted echo of a headline word may sit inside the photo or colour layer as decoration, but it is a separate aria-hidden element that never touches or overlaps the real headline's letters.
- Go big. The home headline is enormous: around clamp(3.5rem, 13vw, 13rem), leading 0.85 to 0.95, tight tracking, breaking across two to four lines, running to the edges of the screen. One word or line is set differently from the rest: the accent colour, outlined with -webkit-text-stroke, or knocked out over a photo or colour block. Section headings are large too (clamp(2.25rem, 6vw, 5.5rem)). Body copy stays 16 to 19px. The jump between the two is the design.
- Flood the screen with colour. At least three sections per page are full-bleed blocks of a strong surface: the darkest neutral, the primary and the accent each get used as a whole-section background, not as trim. No more than two pale sections in a row. A page that is mostly white or off-white with thin grey borders is a failed page.
- Build things, not card grids. No row of three or four equal bordered cards. Services are a ruled index with huge numerals and a detail that opens; process is a tall numbered sequence or a horizontal track; facts are giant numerals or words set in the display face. Use hard offset shadows, thick rules, angled section edges (clip-path), hazard or ticket or ledger patterns, rotated stamps and labels, marquee bands in the display face.
- Break the grid. Elements overlap section edges, type runs behind or across images, blocks are offset and rotated a few degrees, columns are uneven (for example 5/7 or 4/8), and the density changes sharply from one section to the next.
- Something on every screenful responds. Marquees run, numerals count, underlines draw, rows shift and invert on hover, the centrepiece reacts instantly to input, buttons press down. Motion is quick (150 to 400ms), confident, and respects prefers-reduced-motion.
- The home page has the interactive centrepiece from the direction, built as a real client component with state. It works fully in the browser, looks like an instrument (big readout, chunky controls, clear selected states), and ends by handing the visitor to the booking form.
- Contrast is not optional. Body text on its background meets WCAG AA. Light text never sits on a light surface, dark text never on a dark one, and text over a photograph always has a scrim or a solid plate behind it.
- Decoration comes from the direction's devices and the business's world. No generic blobs, glows, floating shapes, emoji, sparkles, rainbow gradients or gradient text.
- Every interactive element has a visible hover and focus state and a tap target of at least 44px.
- Write real copy for every section, short and punchy at display size. No placeholder text, no lorem ipsum.`;

const DEPTH_AND_MOTION = `DEPTH AND MOTION. A flat page of text on plain panels, with things that only fade in, is a failed page. These are the techniques; use most of them, in this site's own vocabulary. The snippets show the mechanism, not the look: never copy their names, colours or values.

DEPTH
- Layer the hero. Two stacked layers hold the same giant headline: an ink layer on the page colour, and a photo or colour layer on top of it, cut with a diagonal clip-path, in which the headline is repeated in the light colour or as an outline. The type appears to pass behind the cut.
    .stage { position: relative; overflow: hidden; --cut: polygon(58% 0, 100% 0, 100% 100%, 42% 100%); }
    .stage__photo { position: absolute; inset: 0; clip-path: var(--cut); }
    .stage__photo .word--accent { color: transparent; -webkit-text-stroke: 2px currentColor; }
- Give surfaces a material. Every large surface carries a texture drawn in CSS: ruled or grid paper (repeating-linear-gradient at 1px), hatching, hazard stripes, brickwork, weave, blueprint lines, or grain from an inline SVG feTurbulence data URI at low opacity. Dark sections get one too.
- Make things solid. Hard offset shadows with no blur (box-shadow: 7px 7px 0 var(--ink)), borders 2 to 3px thick, corner cuts and angled edges with clip-path, tabs and notches. Panels sit on top of other panels, offset.
- Cross the lines. Cards, photos, stamps and giant numerals straddle the boundary between two sections using negative margins or translate, so sections interlock instead of stacking. A panel overlaps the photo beside it.
- Put things in front of and behind the text: a giant outlined numeral or word behind a heading, a rotated stamp or label over a photo corner, a caption plate pinned to an image, a status strip docked under the hero.
- Hold something still while the rest moves: a section heading that is position: sticky beside a long list, or a tall section whose inner panel pins while its steps scroll.

MOTION (all of it must leave the page fully visible if scripts are off or motion is reduced)
- Choreograph the first second. Headline lines wipe in one after another with clip-path and a stagger (each line wrapped in a span, animation-delay rising by about 0.12s), the photo layer cuts in after them, the stamp pops in last. All CSS keyframes with animation-fill-mode: both.
    @keyframes line-in { from { clip-path: inset(0 100% 0 0); transform: translateY(18%); } to { clip-path: inset(0 0 0 0); transform: none; } }
- Tie movement to scrolling. Put data-progress on an element and the runtime sets the CSS variable --p on it, running from 0 as it enters the bottom of the screen to 1 as it leaves the top. Drive transforms from it, always with a fallback so it sits correctly without scripts:
    .band__word { transform: translateX(calc((0.5 - var(--p, 0.5)) * 40vw)); }      /* a giant word that slides sideways as you scroll */
    .frame img   { transform: scale(calc(1.25 - var(--p, 0.5) * 0.25)); }             /* a photo that settles as it rises */
    .rule        { transform: scaleX(var(--p, 1)); transform-origin: left; }          /* a rule that draws across */
  Use it at least four times per page: giant background words, photos inside frames, rules and progress tracks, numerals that drift at a different speed from their text.
- Reveal with character. Inside a [data-reveal] block, animate children when the runtime adds is-in: headings wipe in by clip-path, list rows arrive one after another (transition-delay from an inline --i), SVG lines draw (pathLength="1", stroke-dasharray: 1, stroke-dashoffset from 1 to 0), stamps rotate into place. Un-revealed states live only under html[data-motion] [data-reveal].
- Keep something always moving: a marquee band in the display face, a stamp whose ring of text rotates (SVG textPath, 20s linear infinite), a pulsing status dot, a ticker that cycles lines.
- Numbers count. A bare numeral in large display type counts up by itself when it scrolls in; give the page two or three such numerals only when the brief supplies real ones, otherwise count steps and stages (01, 02, 03).
- Make hovering feel physical. Rows fill with colour from one side (background-size transition) and their arrow slides; buttons with a hard shadow move into it when pressed (translate plus shadow to 0); data-magnetic on the main call-to-action makes it lean toward the pointer; data-tilt on a feature panel tilts it in 3D.
- Timing: entrances 500 to 950ms with cubic-bezier(.77,0,.18,1) or cubic-bezier(.16,1,.3,1); hovers 150 to 300ms. Wrap every animation and transition that moves things in @media (prefers-reduced-motion: no-preference).
- site.css defines at least eight @keyframes, and every section on every page has at least one thing that moves on entrance, scroll or hover.`;

const PHONE_RULES = `PHONES ARE A FIRST-CLASS LAYOUT, BUILT LIKE AN APP.
- Design the 390px layout deliberately. It is its own composition, not the desktop one squeezed.
- The first phone screen is the one the owner's customers judge the site by, so it must be a pleasant surprise: the headline large and whole, one clear action under the thumb, nothing cramped, cut off or leftover from desktop. On phones the hero's height comes from its content (min-height at most, never a fixed height with overflow hidden), so the headline, the lede and both buttons are fully visible and nothing is sliced by the next section. Side padding is at least 20px, stacked sections breathe, and long desktop rows become swipeable strips or stacks, never shrunk columns.
- Below the md breakpoint the site has a floating dock (the MobileTabBar component) with the tabs given in the direction. It is not a full-width strip glued to the bottom edge: it floats 12 to 16px above it with a margin at each side, fully rounded or strongly rounded corners in the site's own shape language, a solid surface with a soft shadow so it reads above any section, and it slides up into place on load. Inside it sit three or four small icon-and-label tabs and, set apart at one end, the site's main action as a larger filled button in the accent colour (for example "Book", "Get a quote", "Order"): the label is one or two words and it is the most noticeable thing in the dock. Only when the brief gives a phone number, one of the tabs is "Call" with a tel: link; never invent a number. On the page that is itself the main action's form, the action button is left out so it never sits over a field. Everything in the dock is at least 44px tall, labels are 11px or larger, and the whole dock fits a 360px-wide screen without wrapping or clipping. Also, the top bar holds only the wordmark and at most one short action, both fitting inside 390px with room to spare: the desktop links are \`display: none\` there, and the action label is two words at most or is dropped. There is no hamburger menu on phones; anything that does not fit a tab opens from a "More" tab as a bottom sheet.
- Bottom sheets slide up from the bottom edge, have a grip handle, a dimmed backdrop that closes them on tap, rounded top corners, and respect env(safe-area-inset-bottom).
- The dock respects env(safe-area-inset-bottom), shows which tab is current, and never covers content: the layout already pads the page bottom on phones.
- Horizontal content on phones scrolls with snap points. Touch devices get no hover-only information.
- Nothing may cause horizontal page scroll at 390px.`;

function businessBrief(config: GenerationConfig): string {
  const lines = [
    `Business: ${config.business.name}`,
    config.business.tagline ? `Tagline: ${config.business.tagline}` : '',
    `Industry: ${config.business.industry}`,
    `What they do: ${config.business.description}`,
    config.business.targetAudience ? `Who it is for: ${config.business.targetAudience}` : '',
    `Kind of site: ${config.siteType}`,
    config.aiPrompt?.trim() ? `The owner's own words (highest priority, follow literally):\n${config.aiPrompt.trim()}` : '',
    config.ecommerce
      ? `Products (${config.ecommerce.currency}): ${JSON.stringify(config.ecommerce.products).slice(0, 4000)}`
      : '',
    config.saas
      ? `Features: ${JSON.stringify(config.saas.features).slice(0, 2000)}\nPricing tiers: ${JSON.stringify(config.saas.pricingTiers).slice(0, 2000)}`
      : '',
  ];
  return lines.filter(Boolean).join('\n');
}

function colourTokens(designSystem: DesignSystem): string {
  return (['primary', 'secondary', 'accent', 'neutral'] as const)
    .map((group) => {
      const shades = designSystem.colors[group];
      const picks = ['50', '100', '300', '500', '700', '900', '950']
        .filter((shade) => shades[shade])
        .map((shade) => `${shade} ${shades[shade]}`)
        .join(', ');
      return `- ${group}: ${picks}`;
    })
    .join('\n');
}

export function formatDirection(direction: BespokeDirection): string {
  const reading = direction.reading;
  return [
    `Customer: ${reading.customer}`,
    `What they worry about: ${reading.worry}`,
    `What earns their trust: ${reading.proof}`,
    `Price point: ${reading.pricePoint}`,
    `The one action the site drives: ${reading.primaryAction}`,
    reading.contentAngles.length
      ? `What the site should talk about:\n${reading.contentAngles.map((item) => `  - ${item}`).join('\n')}`
      : '',
    reading.customerQuestions.length
      ? `Questions customers ask (answer them in the copy; never with invented facts):\n${reading.customerQuestions.map((item) => `  - ${item}`).join('\n')}`
      : '',
    `Concept: ${direction.concept}`,
    `Drawn from: ${direction.source}`,
    `Typefaces: display "${direction.fonts.display}" (font-heading), body "${direction.fonts.body}" (font-body), accent "${direction.fonts.accent}" (font-accent)`,
    `Shape language: ${direction.shape}`,
    `Motion vocabulary:\n${direction.motion.map((item) => `  - ${item}`).join('\n')}`,
    `Recurring devices:\n${direction.devices.map((item) => `  - ${item}`).join('\n')}`,
    `Voice: ${direction.voice}`,
    `Home page opening: ${direction.hero}`,
    `Interactive centrepiece: ${direction.centerpiece}`,
    `Phone tabs: ${direction.phoneTabs.map((tab) => `${tab.label} (${tab.icon}) -> ${tab.href}`).join(' | ')}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function pageList(blueprint: PageBlueprint): string {
  return blueprint.pages.map((page) => `- ${page.path} : ${page.title}`).join('\n');
}

// ---------------------------------------------------------------------------
// Pass 1: the direction
// ---------------------------------------------------------------------------

export function buildDirectionPrompts(
  config: GenerationConfig,
  designSystem: DesignSystem,
  blueprint: PageBlueprint
): { system: string; user: string } {
  const system = `You are the strategist and art director at a small studio that builds one-off websites. You are setting up one site before anyone writes code. You do two things.

First, read the brief. Owners usually write a line or two and leave out everything they take for granted. Fill that in the way someone with twenty years in this trade would: who actually buys, what they are nervous about, what they check before they commit, what they ask, what the work involves step by step, and what a good site in this trade talks about that a lazy one skips. A thin brief must still produce a full, considered site, and the owner should feel understood without ever seeing this step. This is inference about the trade and its customers. It is never facts about this business: do not write a phone number, address, price, opening hours, count, year, licence, award, staff name or review that the brief does not contain.

Second, set the visual direction. A good direction could only belong to this business: it takes its idea from the trade's own materials, tools, paperwork, places or rituals, and it is concrete enough that two developers working apart would build pages that match.

Return ONLY a JSON object, no markdown and no commentary, in exactly this shape:
{
  "reading": {
    "customer": "who lands on this site, on what device, in what mood",
    "worry": "what they fear when buying in this trade",
    "proof": "what earns trust here that the owner can honestly show without numbers they did not give",
    "pricePoint": "budget, mid-market or premium, and what that means for tone and density",
    "primaryAction": "the one thing the site asks a visitor to do",
    "contentAngles": ["six to ten specific things the pages should cover: how the work is done, what is included, what to expect, how to prepare, materials and methods, the area served if given"],
    "customerQuestions": ["five to eight questions real customers ask before buying, phrased as they would ask them"]
  },
  "concept": "one sentence naming the visual idea",
  "source": "what in this business's world the idea comes from",
  "fonts": { "display": "Family", "body": "Family", "accent": "Family" },
  "shape": "corner radii, borders and rules, textures, how surfaces and images are cut",
  "motion": ["three or four named moves, each with what it is used for and its timing"],
  "devices": ["two or three recurring visual devices specific to this business, each described so it can be drawn in CSS or inline SVG"],
  "voice": "how the copy sounds, with one example line",
  "photoQueries": ["six stock-photo search phrases, two to four words each, that would find good pictures for this business: people doing the work, close-ups of materials and tools, the finished result, the setting"],
  "hero": "how the home page opens. Not a photo with a headline over it. Describe a composition someone would screenshot: the headline size and how it breaks, what collides with what, where colour floods the screen, what moves in the first second",
  "centerpiece": "one working interactive tool for the home page that a visitor of this trade would actually use, with its inputs and what it shows as they change. It must be honest without any price or number from the owner: a symptom picker that says which job this is and what happens next, a which-service-do-I-need chooser, a step-through of the day of the job, a measurement or prep checklist that builds a summary to send. Never a price calculator unless the brief gives prices",
  "phoneTabs": [{ "label": "Home", "icon": "Home", "href": "/" }]
}

Rules:
- Fonts must be chosen from this catalogue, spelled exactly. Pick a display face with real character for this trade, a body face that reads well at 16px, and an accent face (usually mono or script) for labels and numbers. Do not default to Inter, Poppins, Playfair Display or Montserrat unless nothing else fits.
${formatFontCatalogue()}
- Devices must be drawable without image files: CSS, borders, gradients used as texture, inline SVG. Never blobs, glows, sparkles or floating shapes.
- phoneTabs has four or five entries. Each href is one of the site's pages, and "icon" is a lucide-react icon name. The main action of the site is one of the tabs. If there are more pages than tabs, the last tab is { "label": "More", "icon": "Menu", "href": "#more" }.
- Do not restate the colours; the palette is fixed below and the site uses it through its tokens.`;

  const user = `${businessBrief(config)}

Pages:
${pageList(blueprint)}

Palette (fixed):
${colourTokens(designSystem)}`;

  return { system, user };
}

// ---------------------------------------------------------------------------
// Pass 2: the foundation
// ---------------------------------------------------------------------------

export function buildFoundationPrompts(
  config: GenerationConfig,
  designSystem: DesignSystem,
  blueprint: PageBlueprint,
  direction: BespokeDirection,
  projectId: string
): { system: string; user: string } {
  const system = `You are a senior designer who writes production front-end code. You are laying the foundation of a one-off website: its stylesheet and the pieces every page shares. Other developers will build the pages afterwards from what you write here and nothing else, so the stylesheet has to carry the whole visual identity.

${CRAFT_RULES}

${DEPTH_AND_MOTION}

${PHONE_RULES}

${RUNTIME_RULES}

${HONESTY_RULES}

OUTPUT. Return only fenced code blocks, each opened with a language tag, a colon and the file path, for example \`\`\`css:src/app/site.css. No commentary outside the blocks. Write these files, in this order:

1. src/app/site.css
   - Is long and rich: 900 lines or more. It holds the textures, the layered hero stage, the keyframes, the --p scroll-linked classes, the reveal choreography and the hover physics as ready-made classes, so page developers can reach for depth and motion by class name.
   - Defines the big moves as classes pages can reuse: the giant display headline and its accent/outline variants, section heading sizes, full-bleed colour section blocks for the dark, primary and accent surfaces (each with correct text colours), the angled section edge, the marquee band, the ruled index row with its hover inversion, the hard-shadow button with a pressed state, the stamp or label, and the giant numeral.
   - Starts with a comment block titled CLASS GUIDE listing every class you define and when to use it. Page developers read this guide and nothing else, so keep it accurate.
   - :root custom properties for the palette (copy the hex values given), type scale, spacing rhythm, radii, borders, shadows, easings and durations.
   - Base element styles: body, headings, links, selection, focus rings.
   - The site's component classes: buttons, labels and eyebrows, section heads, surfaces and cards, image frames, rules and dividers, form fields, and the direction's recurring devices.
   - The site's own @keyframes and the classes that use them, matching the motion vocabulary.
   - Styles for the top bar, the phone tab bar and the bottom sheet.
   - One prefers-reduced-motion block.
   - Prefix every class with a short site prefix (two or three letters from the business name) so nothing collides with Tailwind.
   - Aim for 350 to 600 lines of real CSS. This file is where the site stops looking generated.

2. src/components/Navbar.tsx
   The top bar. Fixed to the top. On desktop: wordmark, page links, one primary action. On phones: wordmark and at most one action, no menu button.

3. src/components/MobileTabBar.tsx
   The phone's floating dock described under PHONES, hidden from md up. Uses the tabs from the direction, with the main action as the larger accent button. Marks the current tab by comparing href with window.location.pathname inside an effect. If the direction has a "More" tab, tapping it opens a bottom sheet listing the remaining pages.

4. src/components/Footer.tsx
   Designed, not a link dump: it closes the site in the same visual language.

5. Up to three small shared components that pages will reuse, each in its own file, if the direction calls for them (for example a section heading, a framed image, a ticket-style card). Document their props in a comment at the top of the file.

Do not write layout.tsx, globals.css or any page. Those are handled separately.`;

  const user = `${businessBrief(config)}

DIRECTION
${formatDirection(direction)}

Palette tokens (Tailwind classes use these names; copy the hex values into :root in site.css):
${colourTokens(designSystem)}

Pages on this site:
${pageList(blueprint)}

Forms post to https://app.innovated.marketing/api/sites/${projectId}/submit-form as JSON { name, email, phone, message, form_type, source_page }. A newsletter field in the footer, if you include one, posts there with form_type "newsletter".`;

  return { system, user };
}

// ---------------------------------------------------------------------------
// Pass 3: one page
// ---------------------------------------------------------------------------

export function pagePrefix(path: string): string {
  if (path === '/' || path === '') return 'Home';
  return path
    .split('/')
    .filter(Boolean)
    .map((part) => part.replace(/[^a-zA-Z0-9]+(.)?/g, (_, next: string | undefined) => (next ? next.toUpperCase() : '')))
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

export function pageFilePath(path: string): string {
  if (path === '/' || path === '') return 'src/app/page.tsx';
  return `src/app/${path.replace(/^\/+|\/+$/g, '')}/page.tsx`;
}

export function buildPagePrompts(args: {
  config: GenerationConfig;
  blueprint: PageBlueprint;
  direction: BespokeDirection;
  page: PageBlueprint['pages'][number];
  siteCss: string;
  sharedComponents: Array<{ name: string; content: string }>;
  projectId: string;
  galleryBlock: string;
}): { system: string; user: string } {
  const { config, blueprint, direction, page, siteCss, sharedComponents, projectId, galleryBlock } = args;
  const prefix = pagePrefix(page.path);

  const system = `You are a senior designer who writes production front-end code. The site's direction, stylesheet and shared components already exist. You are building one page of it, and it must look like the same hand made it.

${CRAFT_RULES}

${DEPTH_AND_MOTION}

${PHONE_RULES}

${RUNTIME_RULES}

${HONESTY_RULES}

HOW TO BUILD THIS PAGE
- Use the classes in the site stylesheet for everything they cover: buttons, labels, section heads, surfaces, frames, devices, motion. Use Tailwind utilities for layout, spacing and one-off sizing. Do not restyle what the stylesheet already defines and do not invent new visual languages.
- If the page needs a style the stylesheet lacks, add it with Tailwind arbitrary values or an inline style on that element. You cannot edit site.css.
- Do not render Navbar, Footer or MobileTabBar; the layout does. The top bar is fixed and about 4.5rem tall, so the first section clears it.
- Split the page into section components, one per file, each named with the prefix "${prefix}" (for example ${prefix}Hero.tsx). The page file imports them and renders them in order inside a <main>.
- The section plan below says what the page must cover. Treat it as content, not as layout: merge, reorder or split sections where that makes a better page, and ignore any background, decor or entrance hints in it. Each section gets its own composition.
- Give the page one moment a visitor would remember, built from the direction's devices.
- Write between four and eight sections with real depth rather than many thin ones.

OUTPUT. Return only fenced code blocks, each opened with a language tag, a colon and the file path. First the section components, then the page file last:
\`\`\`tsx:src/components/${prefix}Hero.tsx
...
\`\`\`
\`\`\`tsx:${pageFilePath(page.path)}
...
\`\`\`
The page file is a server component: imports, \`export const metadata\` with a title and description, and \`export default function Page()\`.`;

  const sectionPlan = page.sections
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((section) => {
      const hints = Object.entries(section.props ?? {})
        .filter(([key]) => !['background', 'decor', 'entrance'].includes(key))
        .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join('; ');
      return `- ${section.componentName}${hints ? ` (${hints})` : ''}`;
    })
    .join('\n');

  const shared = sharedComponents
    .map((component) => `--- src/components/${component.name}.tsx ---\n${component.content}`)
    .join('\n\n');

  const bookingNote = `A working booking and enquiry section already exists as a component: \`import BookingForm from '@/components/BookingForm'\` then <BookingForm />. It takes no props, renders its own heading, calendar and form, and is wired to the backend. Use it once, on the page where a visitor books or asks for a quote, and do not build a second booking form. Other forms post JSON { name, email, phone, message, form_type, source_page } to https://app.innovated.marketing/api/sites/${projectId}/submit-form and show a real success and error state.`;

  const centerpieceNote =
    page.path === '/'
      ? `This is the home page. It opens with the composition described in the direction ("Home page opening"), built as a layered stage: the giant headline in its own column on the page colour, and beside it (below it on phones) a photo or colour layer cut by a diagonal clip-path, which may carry a decorative outlined echo of one headline word that does not overlap the real headline, with lines that wipe in one after another, plus a rotating stamp or a docked status strip. It also contains the interactive centrepiece as its own client component named HomeCenterpiece, placed in the first half of the page, in addition to the planned sections.`
      : `This is an inner page. Its opening is a large typographic banner on a strong colour surface, not a photo, and it is as bold as the home page.`;

  const user = `${centerpieceNote}

${businessBrief(config)}

DIRECTION
${formatDirection(direction)}

THIS PAGE: ${page.path} — ${page.title}
Meta title: ${page.metadata?.title ?? page.title}
Meta description: ${page.metadata?.description ?? ''}

Section plan:
${sectionPlan}

All pages on the site (the only valid link targets):
${pageList(blueprint)}

${bookingNote}
${galleryBlock}

SITE STYLESHEET (src/app/site.css) — read the CLASS GUIDE at the top first:
${siteCss}

SHARED COMPONENTS (already written; import and use them, do not rewrite them):
${shared}`;

  return { system, user };
}
