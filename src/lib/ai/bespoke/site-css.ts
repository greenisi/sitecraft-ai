/**
 * Makes a model-written stylesheet safe to inline in the preview and to import
 * in the published build.
 *
 * The preview drops the stylesheet straight into a <style> element and runs
 * Tailwind from a CDN, so build-time directives would either be ignored or,
 * for @apply, silently produce nothing. They are removed here once, so the
 * preview and the published site read the same file.
 */
export function sanitizeSiteCss(raw: string): string {
  let css = raw.replace(/\r\n/g, '\n');

  // Never let stylesheet text close the <style> element it is inlined in.
  css = css.replace(/<\/?style[^>]*>/gi, '').replace(/<\/?script[^>]*>/gi, '');

  // Fonts are loaded by the layout; a remote @import here would also block rendering.
  css = css.replace(/@import\s+[^;]+;/g, '');
  css = css.replace(/@tailwind\s+[^;]+;/g, '');
  css = css.replace(/@apply\s+[^;]+;/g, '');

  css = unwrapLayerBlocks(css);
  css = makeRevealsFailOpen(css);
  return css.trim() + '\n';
}

/** `@layer x { ... }` keeps its rules and loses the wrapper. */
function unwrapLayerBlocks(css: string): string {
  let out = '';
  let index = 0;
  while (index < css.length) {
    const rest = css.slice(index);
    const layer = rest.match(/^@layer\s+[\w-]+\s*\{/);
    if (!layer) {
      out += css[index];
      index++;
      continue;
    }
    let depth = 1;
    let cursor = index + layer[0].length;
    const start = cursor;
    while (cursor < css.length && depth > 0) {
      if (css[cursor] === '{') depth++;
      else if (css[cursor] === '}') depth--;
      cursor++;
    }
    out += css.slice(start, depth === 0 ? cursor - 1 : cursor);
    index = cursor;
  }
  return out;
}

/** Class names models reach for when they mean "this element has been revealed". */
const REVEALED_ALIASES = /(\[data-reveal[^\]]*\])\.(?:is-revealed|is-visible|is-shown|is-inview|in-view|revealed|visible|show)\b/g;

/**
 * Scroll reveals must never be able to leave a page blank.
 *
 * The runtime marks a revealed element with `.is-in`, and it only hides
 * anything after it has set `data-motion` on <html>, which it does once it
 * knows it can reveal things again. A stylesheet that hides `[data-reveal]` on
 * its own, or waits for a different class, produces sections that stay
 * invisible, which is exactly what the first test builds did. Both are
 * corrected here, so the rule holds whatever the model wrote.
 */
export function makeRevealsFailOpen(css: string): string {
  const aliased = css.replace(REVEALED_ALIASES, '$1.is-in');
  return aliased.replace(/([^{}]*)\{/g, (whole, head: string) => {
    if (!head.includes('[data-reveal')) return whole;
    // Keep any comment that sits between the previous rule and this selector.
    const cut = head.lastIndexOf('*/');
    const lead = cut === -1 ? '' : head.slice(0, cut + 2);
    const selectorText = cut === -1 ? head : head.slice(cut + 2);
    if (selectorText.trim().startsWith('@')) return whole;
    const selectors = selectorText.split(',').map((selector) => {
      if (!selector.includes('[data-reveal') || selector.includes('data-motion')) return selector;
      const indent = selector.match(/^\s*/)?.[0] ?? '';
      return `${indent}html[data-motion] ${selector.trimStart()}`;
    });
    return `${lead}${selectors.join(',')}{`;
  });
}
