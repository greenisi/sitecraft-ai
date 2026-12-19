import { getAnthropicClient, GENERATION_MODEL } from '../client';

/**
 * A second reader for the copy.
 *
 * The pattern-based gate catches the obvious fabrications (a testimonial, a
 * "licensed and insured"). It cannot catch the quiet ones: a headline that
 * promises a roof "for 30 years", a quote "from the owner", a nearby town the
 * owner never mentioned, a tailor called a "master" with "Savile Row"
 * canvassing. Those need reading, so a small model reads every line of copy
 * against what the owner actually said and lists what it cannot trace back.
 *
 * It fails open: on any error it returns nothing and the site ships with the
 * pattern-based check only.
 */

export interface CopyFile {
  path: string;
  content: string;
}

const CODE_WORD = /^(?:use client|use strict|[a-z]+(?:-[a-z0-9[\]().%/:#]+)+|[A-Za-z]+\.[A-Za-z.]+)$/;

/** Looks like words a visitor reads, not a class list, a path or a CSS value. */
function isCopy(text: string): boolean {
  const value = text.trim();
  if (value.length < 4 || value.length > 600) return false;
  if (!/[A-Za-z]{3}/.test(value)) return false;
  if (/^use (?:client|server|strict)$/.test(value)) return false;
  if (/^(?:https?:|\/|#|@\/|\.\/|var\(|M\d|[\d\s.,-]+$)/.test(value)) return false;
  if (/[{};=]|=>|\bconst\b|\breturn\b/.test(value)) return false;
  const words = value.split(/\s+/);
  // Class lists and style values: every word is code-shaped.
  if (words.every((word) => CODE_WORD.test(word) || /[-:[\]()]/.test(word) && !/[A-Z]/.test(word[0]))) {
    return false;
  }
  return words.length >= 2 || /^[A-Z][a-z]+[.!?]?$/.test(value) || /^[A-Z][A-Z .!?'&0-9]+$/.test(value);
}

/**
 * The lines of copy in one TSX file: text between tags, and string literals
 * that read as prose (data arrays, alt text, page descriptions).
 */
export function extractCopy(source: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const text = raw
      .replace(/\{['"`]([^'"`]*)['"`]\}/g, '$1')
      .replace(/&apos;|&#39;|&rsquo;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
    if (!isCopy(text) || seen.has(text)) return;
    seen.add(text);
    found.push(text);
  };
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const literalFree = withoutComments.replace(
    /(?<![A-Za-z-]=)(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g,
    (match, _quote: string, body: string, offset: number) => {
      const before = withoutComments.slice(Math.max(0, offset - 24), offset);
      if (/(?:className|class|href|src|d|viewBox|key|id|type|name|role|style|from|import)\s*[=:]\s*\{?\s*$/.test(before)) {
        return match;
      }
      add(body.replace(/\\(['"`])/g, '$1'));
      return match;
    }
  );
  for (const match of literalFree.matchAll(/>([^<>{}]+)</g)) add(match[1]);
  for (const match of literalFree.matchAll(/(?:alt|title|aria-label|placeholder)="([^"]+)"/g)) add(match[1]);
  return found;
}

export interface UnsupportedClaim {
  path: string;
  text: string;
  why: string;
}

/** Reads the model's JSON answer; anything malformed is dropped. */
export function parseClaimAudit(raw: string, paths: string[]): UnsupportedClaim[] {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const claims: UnsupportedClaim[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const { f, text, why } = entry as { f?: unknown; text?: unknown; why?: unknown };
    const path = typeof f === 'number' ? paths[f - 1] : undefined;
    if (!path || typeof text !== 'string' || !text.trim()) continue;
    claims.push({ path, text: text.trim().slice(0, 200), why: typeof why === 'string' ? why.trim().slice(0, 120) : '' });
  }
  return claims;
}

export const CLAIM_AUDIT_RULES = `You check a small business website's copy against what the owner told us. The site must not state anything about THIS business that the owner did not say.

Flag a line when it states or implies any of these and the owner's words do not contain it:
- a number about the business or its work: years in trade, how long the work lasts ("built to last 30 years"), jobs done, team size, response time, a price, a percentage, a warranty length
- a place: any town, neighbourhood, island, county or region other than the ones the owner named, including "nearby" or "surrounding" places listed by name
- a person or their words: a quote from the owner, founder, a customer or a staff member; a named person; a signature. Any line set in quotation marks as speech, and any label such as "From the owner" or "A note from the founder", counts: flag both the label and the quoted line
- standing or history: "master", "award-winning", "licensed", "insured", "certified", "family", "generations", "since", "established", "trusted", "leading", "the best", a named school, street or tradition of the trade used as a credential (for example "Savile Row")
- past work: a named or located job, a client, a case study, a count of projects
- a concrete offer or term: "free", a guarantee, a warranty, financing terms, opening hours, same-day or 24/7 service
- contact details: a phone number, email or street address

Do NOT flag:
- general knowledge about the trade, its materials, methods and what can go wrong
- what the customer will experience written as the site's promise of process ("we put the scope in writing") with no number or guarantee attached
- step numbers, labels, navigation, button text, headings with no factual claim
- the business name, the trade, and anything the owner did say

Answer with ONLY a JSON array. Each entry: {"f": <file number>, "text": "<the exact offending words, copied from the line, as short as possible>", "why": "<3 to 8 words>"}. If nothing is wrong, answer [].`;

/**
 * Lists the statements in the site's copy that the owner never made.
 * `ownerSaid` is everything the owner gave us, verbatim.
 */
export async function auditClaims(files: CopyFile[], ownerSaid: string): Promise<UnsupportedClaim[]> {
  const withCopy = files
    .map((file) => ({ path: file.path, lines: extractCopy(file.content) }))
    .filter((file) => file.lines.length > 0);
  if (withCopy.length === 0) return [];
  const paths = withCopy.map((file) => file.path);
  const body = withCopy
    .map((file, index) => `FILE ${index + 1}\n${file.lines.map((line) => `- ${line}`).join('\n')}`)
    .join('\n\n');
  try {
    const response = await getAnthropicClient().messages.create({
      model: GENERATION_MODEL,
      max_tokens: 4000,
      thinking: { type: 'disabled' },
      system: CLAIM_AUDIT_RULES,
      messages: [
        {
          role: 'user',
          content: `EVERYTHING THE OWNER SAID:\n${ownerSaid}\n\nTHE SITE'S COPY:\n${body}`,
        },
      ],
    });
    const text = response.content.find((block) => block.type === 'text');
    return text && text.type === 'text' ? parseClaimAudit(text.text, paths) : [];
  } catch (err) {
    console.error('[bespoke] claim audit skipped:', err instanceof Error ? err.message : err);
    return [];
  }
}
