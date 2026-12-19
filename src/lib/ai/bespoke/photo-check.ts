import { getAnthropicClient, GENERATION_MODEL } from '../client';

type CheckedFile = { path: string; content: string };

export interface PhotoUse {
  /** The Unsplash photo id, e.g. photo-1632759145351-1d592919f522. */
  id: string;
  /** Alt text from the first place the photo is used. */
  alt: string;
}

const PHOTO_URL = /https:\/\/images\.unsplash\.com\/(photo-[\w-]+)[^"'`\s)]*/g;

const ALT = /alt[=:]\s*\{?["'`]([^"'`]{3,160})["'`]/;

/** The alt text of the image a URL belongs to: the same tag or object, not a neighbour's. */
function altNear(source: string, at: number): string {
  const tagStart = Math.max(source.lastIndexOf('<img', at), source.lastIndexOf('{', at), at - 300);
  const nextTag = source.indexOf('<img', at);
  const end = Math.min(at + 500, nextTag === -1 ? source.length : nextTag);
  return source.slice(at, end).match(ALT)?.[1] ?? source.slice(tagStart, at).match(ALT)?.[1] ?? '';
}

/** Every distinct photo in the generated files, with the alt text beside it. */
export function collectPhotos(files: CheckedFile[]): PhotoUse[] {
  const found = new Map<string, string>();
  for (const file of files) {
    if (!/\.(tsx|css)$/.test(file.path)) continue;
    for (const match of file.content.matchAll(PHOTO_URL)) {
      if (found.has(match[1])) continue;
      found.set(match[1], altNear(file.content, match.index!));
    }
  }
  return [...found].map(([id, alt]) => ({ id, alt }));
}

/** Swaps every rejected photo for an accepted one, spreading the accepted ones evenly. */
export function replaceRejectedPhotos<T extends CheckedFile>(
  files: T[],
  rejected: string[],
  accepted: string[]
): T[] {
  if (rejected.length === 0 || accepted.length === 0) return files;
  const swap = new Map(rejected.map((id, index) => [id, accepted[index % accepted.length]]));
  return files.map((file) => {
    if (!/\.(tsx|css)$/.test(file.path)) return file;
    const content = file.content.replace(PHOTO_URL, (url, id: string) =>
      swap.has(id) ? url.replace(id, swap.get(id)!) : url
    );
    return content === file.content ? file : { ...file, content };
  });
}

/** Removes the <img> elements and CSS backgrounds that use the given photos. */
export function stripPhotos<T extends CheckedFile>(files: T[], ids: string[]): T[] {
  if (ids.length === 0) return files;
  const escaped = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const img = new RegExp(`<img\\b[^<>]*?(?:${escaped})[^<>]*?/>`, 'g');
  const cssUrl = new RegExp(`url\\((['"]?)https://images\\.unsplash\\.com/(?:${escaped})[^)]*\\)`, 'g');
  return files.map((file) => {
    if (!/\.(tsx|css)$/.test(file.path)) return file;
    const content = file.content.replace(img, '').replace(cssUrl, 'none');
    return content === file.content ? file : { ...file, content };
  });
}

/**
 * Looks at each photo and says whether it belongs on this business's site.
 *
 * Photo ids come from the model's memory, and some resolve to something
 * unrelated: an early test build put a plate of food on a roofing site. This
 * shows every photo to a vision model next to the trade and the alt text, and
 * returns the ids it rejects. Any failure returns no rejections, so a problem
 * here can never block a build.
 */
export async function findWrongPhotos(photos: PhotoUse[], trade: string): Promise<string[]> {
  const batch = photos.slice(0, 16);
  if (batch.length === 0) return [];
  try {
    const client = getAnthropicClient();
    const content: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text:
          `These ${batch.length} photos are about to be used on the website of this business: ${trade}.\n` +
          'For each one decide whether a visitor would find it a believable picture for this business. ' +
          'Reject a photo that shows a different subject (food, an unrelated room, an unrelated product, a different trade), ' +
          'and accept one that plausibly shows this trade, its materials, its setting or its customers.\n' +
          'Answer with ONLY a JSON array, one entry per photo in order: [{"n":1,"ok":true}, ...]',
      },
    ];
    batch.forEach((photo, index) => {
      content.push({ type: 'text', text: `Photo ${index + 1}${photo.alt ? `, to be captioned "${photo.alt}"` : ''}:` });
      content.push({
        type: 'image',
        source: { type: 'url', url: `https://images.unsplash.com/${photo.id}?auto=format&fit=crop&w=480&q=60` },
      });
    });
    const response = await client.messages.create({
      model: GENERATION_MODEL,
      max_tokens: 800,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: content as never }],
    });
    const text = response.content.find((block) => block.type === 'text');
    if (!text || text.type !== 'text') return [];
    return parseVerdicts(text.text, batch);
  } catch (err) {
    console.error('[bespoke] photo check skipped:', err instanceof Error ? err.message : err);
    return [];
  }
}

/** Reads the model's verdict list; anything unreadable counts as accepted. */
export function parseVerdicts(raw: string, batch: PhotoUse[]): string[] {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const list = JSON.parse(raw.slice(start, end + 1)) as Array<{ n?: number; ok?: boolean }>;
    return list
      .filter((entry) => entry && entry.ok === false && typeof entry.n === 'number')
      .map((entry) => batch[entry.n! - 1]?.id)
      .filter((id): id is string => Boolean(id));
  } catch {
    return [];
  }
}

export interface VerifiedPhoto {
  /** Full image URL without sizing parameters. */
  url: string;
  /** What a vision model saw in the photo, in a few words. */
  shows: string;
}

/** Ids that still resolve. A dead one would also fail the whole vision request. */
export async function keepLivePhotos(ids: string[]): Promise<string[]> {
  const checks = await Promise.all(
    ids.map(async (id) => {
      try {
        const response = await fetch(`https://images.unsplash.com/${id}?w=80`, {
          method: 'HEAD',
          signal: AbortSignal.timeout(6000),
        });
        return response.ok ? id : null;
      } catch {
        return null;
      }
    })
  );
  return checks.filter((id): id is string => id !== null);
}

/** The env var that turns stock photo search on. A free key from pexels.com/api. */
export const PHOTO_SEARCH_ENV = 'PEXELS_API_KEY';

/** Reads a Pexels search response into bare image URLs, landscape-friendly ones first. */
export function parsePexelsResults(body: unknown): string[] {
  const photos = (body as { photos?: Array<{ src?: { original?: string } }> })?.photos;
  if (!Array.isArray(photos)) return [];
  return photos
    .map((photo) => photo?.src?.original)
    .filter((url): url is string => typeof url === 'string' && url.startsWith('https://images.pexels.com/'))
    .map((url) => url.split('?')[0]);
}

async function searchPexels(query: string, key: string): Promise<string[]> {
  try {
    const response = await fetch(
      `https://api.pexels.com/v1/search?per_page=8&query=${encodeURIComponent(query)}`,
      { headers: { Authorization: key }, signal: AbortSignal.timeout(8000) }
    );
    if (!response.ok) return [];
    return parsePexelsResults(await response.json());
  } catch {
    return [];
  }
}

/** Reads "n / ok / shows" verdicts into the photos that passed. */
export function parseDescribedVerdicts(raw: string, urls: string[]): VerifiedPhoto[] {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const list = JSON.parse(raw.slice(start, end + 1)) as Array<{ n?: number; ok?: boolean; shows?: string }>;
    return list
      .filter((entry) => entry && entry.ok === true && typeof entry.n === 'number' && urls[entry.n - 1])
      .map((entry) => ({ url: urls[entry.n! - 1], shows: String(entry.shows ?? '').slice(0, 120) }));
  } catch {
    return [];
  }
}

async function describeBatch(urls: string[], trade: string): Promise<VerifiedPhoto[]> {
  if (urls.length === 0) return [];
  try {
    const content: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text:
          `These ${urls.length} photos are candidates for the website of this business: ${trade}.\n` +
          'For each, say in under twelve words what it actually shows, and whether a visitor would find it a believable, good-looking picture for this business. ' +
          'Reject anything showing a different subject or trade, anything with visible text, logos or watermarks, and anything dull or badly lit.\n' +
          'Answer with ONLY a JSON array, one entry per photo in order: [{"n":1,"ok":true,"shows":"roofer nailing shingles on a pitched roof"}, ...]',
      },
    ];
    urls.forEach((url, index) => {
      content.push({ type: 'text', text: `Photo ${index + 1}:` });
      content.push({ type: 'image', source: { type: 'url', url: `${url}?auto=compress&cs=tinysrgb&w=480` } });
    });
    const response = await getAnthropicClient().messages.create({
      model: GENERATION_MODEL,
      max_tokens: 1500,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: content as never }],
    });
    const text = response.content.find((block) => block.type === 'text');
    return text && text.type === 'text' ? parseDescribedVerdicts(text.text, urls) : [];
  } catch (err) {
    console.error('[bespoke] photo batch skipped:', err instanceof Error ? err.message : err);
    return [];
  }
}

/**
 * Builds a photo set for one business: searched for, then each one looked at.
 *
 * Asking a model to recall photo ids does not work. In testing, of 45 ids it
 * offered for a roofer 9 existed and 1 was usable; for a tailor, none. So the
 * photos come from a stock search (Pexels, whose licence allows commercial use
 * without credit), using search phrases written by the direction pass, and a
 * vision model keeps only those that really show this trade. Pages then pick
 * from that list by what each photo shows.
 *
 * Needs PEXELS_API_KEY. Without it, or on any failure, this returns an empty
 * list and the site is built photo-light instead.
 */
export async function buildVerifiedGallery(
  queries: string[],
  trade: string,
  key = process.env[PHOTO_SEARCH_ENV]
): Promise<VerifiedPhoto[]> {
  if (!key || queries.length === 0) return [];
  try {
    const found = (await Promise.all(queries.slice(0, 6).map((query) => searchPexels(query, key)))).flat();
    const urls = [...new Set(found)].slice(0, 36);
    const batches: string[][] = [];
    for (let index = 0; index < urls.length; index += 12) batches.push(urls.slice(index, index + 12));
    const described = (await Promise.all(batches.map((batch) => describeBatch(batch, trade)))).flat();
    console.log(`[bespoke] photo set: ${described.length} kept of ${urls.length} found`);
    return described;
  } catch (err) {
    console.error('[bespoke] photo set skipped:', err instanceof Error ? err.message : err);
    return [];
  }
}

/** The prompt block that hands pages their photo set. */
export function verifiedGalleryBlock(photos: VerifiedPhoto[]): string {
  return `
=== PHOTOGRAPHS: THE ONLY ONES YOU MAY USE ===
Each photo below was looked at; the description is what it really shows. Use the URL exactly as written and add sizing to it: ?auto=compress&cs=tinysrgb&w=<width>.
${photos.map((photo) => `- ${photo.url} : ${photo.shows}`).join('\n')}

Rules:
1. Use no other photograph anywhere. No images.unsplash.com URLs, no ids recalled from memory.
2. Choose each photo for what it shows, and write alt text that matches its description.
3. Use each photo once per page. If a layout needs more photos than this list has, draw the rest in CSS or SVG.
4. Use them where they add depth: cut into the hero, behind type, in frames that overlap section edges.
5. Never caption a photo as a job this business did.
`;
}
