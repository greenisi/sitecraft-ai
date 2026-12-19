/**
 * Typefaces a bespoke site may use.
 *
 * The standard path is limited to the ten families the preview hard-codes. A
 * bespoke site picks its own, so the preview and the published site both have
 * to load whatever was picked. Two things make that safe:
 *
 *  - an allowlist. A family Google Fonts does not serve makes the stylesheet
 *    request fail, and the browser then falls back to a system font with no
 *    error anyone sees. Only names known to exist get requested.
 *  - the v1 stylesheet API. It ignores weights a family does not have, where
 *    the css2 API rejects the whole request (Anton, for one, has only 400).
 */

export type FontRole = 'display' | 'serif' | 'sans' | 'mono' | 'script';

export const BESPOKE_FONTS: Record<FontRole, readonly string[]> = {
  display: [
    'Anton', 'Bebas Neue', 'Archivo Black', 'Archivo Narrow', 'Oswald', 'Barlow Condensed',
    'Big Shoulders Display', 'League Gothic', 'Unbounded', 'Syne', 'Bricolage Grotesque',
    'Alfa Slab One', 'Rozha One', 'Yeseva One', 'Abril Fatface', 'Staatliches', 'Teko',
    'Saira Condensed', 'Chakra Petch', 'Rajdhani', 'Michroma', 'Bungee', 'Titan One',
    'Lilita One', 'Chewy', 'Fredoka', 'Baloo 2', 'Righteous', 'Rubik Mono One', 'Monoton',
    'Six Caps', 'Special Elite',
  ],
  serif: [
    'Fraunces', 'Newsreader', 'Instrument Serif', 'Playfair Display', 'Cormorant Garamond',
    'Cormorant', 'DM Serif Display', 'DM Serif Text', 'Lora', 'Crimson Pro', 'EB Garamond',
    'Libre Caslon Text', 'Libre Caslon Display', 'Libre Baskerville', 'Bodoni Moda', 'Spectral',
    'Source Serif 4', 'Literata', 'Gloock', 'Young Serif', 'Prata', 'Marcellus', 'Cinzel',
    'Italiana', 'Bitter', 'Zilla Slab', 'Roboto Slab', 'Old Standard TT', 'Petrona', 'Gelasio',
    'Besley', 'Domine', 'Alegreya', 'IBM Plex Serif',
  ],
  sans: [
    'Inter', 'Inter Tight', 'Archivo', 'Space Grotesk', 'Schibsted Grotesk', 'Hanken Grotesk',
    'Familjen Grotesk', 'Darker Grotesque', 'Instrument Sans', 'Onest', 'Figtree', 'Geist',
    'Manrope', 'Sora', 'Outfit', 'Plus Jakarta Sans', 'DM Sans', 'Public Sans', 'Work Sans',
    'Albert Sans', 'Red Hat Display', 'Urbanist', 'Lexend', 'Epilogue', 'Be Vietnam Pro', 'Rubik',
    'Karla', 'Chivo', 'IBM Plex Sans', 'Alegreya Sans', 'Nunito', 'Quicksand', 'Poppins',
    'Montserrat', 'Raleway', 'Josefin Sans', 'Tenor Sans', 'Jost', 'Mulish', 'Barlow',
  ],
  mono: [
    'JetBrains Mono', 'IBM Plex Mono', 'Space Mono', 'DM Mono', 'Geist Mono', 'Fira Code',
    'Azeret Mono', 'Martian Mono', 'Red Hat Mono', 'Courier Prime', 'Cutive Mono',
  ],
  script: [
    'Caveat', 'Kalam', 'Permanent Marker', 'Shadows Into Light', 'Homemade Apple', 'Sacramento',
    'Pacifico', 'Lobster', 'Yellowtail', 'Dancing Script', 'Great Vibes', 'Reenie Beanie',
    'Rock Salt', 'Gochi Hand', 'Patrick Hand',
  ],
};

const BY_LOWER_NAME = new Map<string, string>(
  Object.values(BESPOKE_FONTS)
    .flat()
    .map((name) => [name.toLowerCase(), name])
);

/** The ten families the standard preview has always loaded. */
export const LEGACY_PREVIEW_FONTS: readonly string[] = [
  'Inter', 'Space Grotesk', 'DM Sans', 'Poppins', 'Playfair Display', 'Plus Jakarta Sans',
  'Outfit', 'Sora', 'Manrope', 'Lora',
];

/** Returns the canonical spelling of an allowed family, or null. */
export function resolveFont(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const cleaned = name.replace(/["']/g, '').split(',')[0].trim().toLowerCase();
  return BY_LOWER_NAME.get(cleaned) ?? null;
}

export function resolveFontOr(name: unknown, fallback: string): string {
  return resolveFont(name) ?? fallback;
}

/** Every allowed family named in a `font-family` declaration of a stylesheet. */
export function fontsUsedInCss(css: string): string[] {
  const found = new Set<string>();
  for (const declaration of css.matchAll(/font-family\s*:\s*([^;}]+)/gi)) {
    for (const part of declaration[1].split(',')) {
      const resolved = resolveFont(part);
      if (resolved) found.add(resolved);
    }
  }
  // Custom properties too: `--font-display: 'Anton', sans-serif`.
  for (const declaration of css.matchAll(/--[\w-]*font[\w-]*\s*:\s*([^;}]+)/gi)) {
    for (const part of declaration[1].split(',')) {
      const resolved = resolveFont(part);
      if (resolved) found.add(resolved);
    }
  }
  return [...found];
}

/**
 * One stylesheet URL for a set of families. Unknown names are dropped rather
 * than requested, and duplicates collapse.
 */
export function googleFontsHref(families: Array<string | null | undefined>): string | null {
  const unique = [...new Set(families.map((family) => resolveFont(family)).filter((f): f is string => Boolean(f)))];
  if (unique.length === 0) return null;
  const query = unique
    .map((family) => `${family.replace(/ /g, '+')}:300,400,400i,500,600,700,800,900`)
    .join('%7C');
  return `https://fonts.googleapis.com/css?family=${query}&display=swap`;
}

/** The catalogue as prompt text, grouped so the model picks by role. */
export function formatFontCatalogue(): string {
  return (Object.entries(BESPOKE_FONTS) as Array<[FontRole, readonly string[]]>)
    .map(([role, names]) => `- ${role}: ${names.join(', ')}`)
    .join('\n');
}
