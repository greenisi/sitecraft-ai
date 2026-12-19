/**
 * DynamicsRuntime — deterministic scroll dynamics for every generated site.
 *
 * Verbatim prompt templates for parallax/sticky/marquee were ignored by the
 * model even with MANDATORY headers (system prompt saturation), so — like
 * the divider injector and image guard — the motion the owner can *feel*
 * ships as code, not as a request. This scaffolded client component is
 * injected into the generated layout and applies, at runtime:
 *
 *   1. Parallax drift on hero/full-bleed backdrop images (any absolutely
 *      positioned img covering its section, or anything with [data-parallax])
 *   2. Fail-open count-up on stat numerals when they enter the viewport
 *      (text is already the final value; animation is progressive polish)
 *   3. A thin brand-colored scroll progress bar at the top of the page
 *
 * Everything respects prefers-reduced-motion and degrades to fully static,
 * fully visible content when JavaScript is unavailable.
 */
export function generateDynamicsRuntimeComponent(
  primaryHex = '#4f772d',
  accentHex = '#c3512f',
  /** Per-site motion personality; see motion-variety.ts. */
  motion: { stagger: number; reveals: string[]; content: number } = {
    stagger: 90,
    reveals: ['', 'right', 'scale'],
    content: 0.1,
  }
): string {
  const revealSet = JSON.stringify(motion.reveals);
  return `'use client';

import { useEffect } from 'react';

export default function DynamicsRuntime() {
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const cleanups: Array<() => void> = [];

    // ── 1. Parallax on backdrop imagery ─────────────────────────────────
    const candidates = new Set<HTMLElement>(
      Array.from(document.querySelectorAll<HTMLElement>('[data-parallax]'))
    );
    document.querySelectorAll<HTMLImageElement>('section img').forEach((img) => {
      const cs = window.getComputedStyle(img);
      const rect = img.getBoundingClientRect();
      if (cs.position === 'absolute' && rect.height > window.innerHeight * 0.45) {
        candidates.add(img);
      }
    });

    const layers = Array.from(candidates).map((el) => ({
      el,
      speed: parseFloat(el.dataset.parallax || '0.14') || 0.14,
    }));

    if (layers.length > 0) {
      // Images drive object-position (composes with transform animations
      // like kenburns, which own the transform property); other elements
      // drive transform directly.
      layers.forEach(({ el }) => {
        el.style.willChange = el instanceof HTMLImageElement ? 'object-position' : 'transform';
      });
      let raf = 0;
      const onScroll = () => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          for (const { el, speed } of layers) {
            const rect = el.getBoundingClientRect();
            if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
            const offset = (rect.top + rect.height / 2 - window.innerHeight / 2) * speed;
            if (el instanceof HTMLImageElement) {
              el.style.objectPosition = '50% calc(50% + ' + offset.toFixed(1) + 'px)';
            } else {
              el.style.transform = 'translate3d(0,' + offset.toFixed(1) + 'px,0)';
            }
          }
        });
      };
      onScroll();
      window.addEventListener('scroll', onScroll, { passive: true });
      cleanups.push(() => {
        window.removeEventListener('scroll', onScroll);
        cancelAnimationFrame(raf);
      });
    }

    // ── 1b. Gentle drift on in-flow content photography ────────────────
    // Backdrops alone leave the middle of a page static once the hero has
    // gone; content images drift at roughly a third of the rate.
    document.querySelectorAll<HTMLImageElement>('section img').forEach((img) => {
      if (img.dataset.parallax) return;
      const cs = window.getComputedStyle(img);
      if (cs.position === 'absolute' || cs.objectFit !== 'cover') return;
      img.dataset.parallax = '${motion.content}';
    });

    // ── 1c. Reveal on scroll ───────────────────────────────────────────
    // Elements are selected from the DOM rather than requiring the model to
    // author attributes, and the hidden state lives behind [data-motion] on
    // <html> which only this script sets — so with JavaScript off or reduced
    // motion on, every element stays visible.
    if ('IntersectionObserver' in window) {
      const REVEALS: string[] = ${revealSet};
      // Elements the page marked itself. These used to be skipped below and
      // never observed, while the stylesheet still hid them, so an authored
      // data-reveal stayed invisible for good. When a page chooses its own
      // reveals they are the whole set: adding automatic ones inside them
      // would hide a child of an already hidden block.
      const targets: HTMLElement[] = Array.from(
        document.querySelectorAll<HTMLElement>('[data-reveal]')
      ).filter((el) => !el.closest('nav'));
      const authored = targets.length > 0;
      if (!authored) document.querySelectorAll('section').forEach((section) => {
        const kids = Array.from(
          section.querySelectorAll<HTMLElement>('h1,h2,h3,p,figure,blockquote,img,a[class],div[class*="rounded"]')
        )
          .filter((el) => window.getComputedStyle(el).position !== 'absolute')
          .filter((el) => !el.closest('nav') && !el.closest('footer'))
          .slice(0, 8);
        kids.forEach((el, index) => {
          if (el.dataset.reveal !== undefined) return;
          el.dataset.reveal = REVEALS[index % REVEALS.length];
          el.dataset.delay = String(index * ${motion.stagger});
          targets.push(el);
        });
      });

      if (targets.length > 0) {
        document.documentElement.setAttribute('data-motion', '');
        const io = new IntersectionObserver(
          (entries) => {
            entries.forEach((entry) => {
              if (!entry.isIntersecting) return;
              const el = entry.target as HTMLElement;
              window.setTimeout(() => el.classList.add('is-in'), Number(el.dataset.delay || 0));
              io.unobserve(el);
            });
          },
          { rootMargin: '0px 0px -8% 0px', threshold: 0.08 }
        );
        targets.forEach((el) => io.observe(el));
        // Failsafe: nothing may remain invisible, whatever the observer does.
        const sweep = window.setTimeout(() => {
          targets.forEach((el) => el.classList.add('is-in'));
        }, 2600);
        cleanups.push(() => {
          io.disconnect();
          window.clearTimeout(sweep);
        });
      }
    }

    // ── 2. Fail-open stat count-up ──────────────────────────────────────
    // Only bare numerals (optionally with +, %, or commas) inside headings/
    // display text. The final value is already rendered — if the observer
    // never fires, nothing is lost.
    const statEls: HTMLElement[] = [];
    document.querySelectorAll<HTMLElement>('h1,h2,h3,p,span,div').forEach((el) => {
      if (el.childElementCount !== 0) return;
      const t = (el.textContent || '').trim();
      if (!/^[$]?\\d{1,3}(,\\d{3})*(\\+|%)?$/.test(t)) return;
      const size = parseFloat(window.getComputedStyle(el).fontSize);
      if (size >= 28) statEls.push(el);
    });

    if (statEls.length > 0 && 'IntersectionObserver' in window) {
      const seen = new WeakSet<HTMLElement>();
      const io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const el = entry.target as HTMLElement;
            if (!entry.isIntersecting || seen.has(el)) continue;
            seen.add(el);
            io.unobserve(el);
            const raw = (el.textContent || '').trim();
            const m = raw.match(/^([$]?)(\\d{1,3}(?:,\\d{3})*)(\\+|%)?$/);
            if (!m) continue;
            const target = parseInt(m[2].replace(/,/g, ''), 10);
            if (!Number.isFinite(target) || target <= 0) continue;
            const prefix = m[1] || '';
            const suffix = m[3] || '';
            const grouped = m[2].includes(',');
            const start = performance.now();
            const dur = 1400;
            const tick = (now: number) => {
              const p = Math.min(1, (now - start) / dur);
              const eased = 1 - Math.pow(1 - p, 3);
              const val = Math.round(target * eased);
              el.textContent = prefix + (grouped ? val.toLocaleString('en-US') : String(val)) + suffix;
              if (p < 1) requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }
        },
        { threshold: 0.4 }
      );
      statEls.forEach((el) => io.observe(el));
      cleanups.push(() => io.disconnect());
    }

    // ── 2b. Motion kit for pages that author their own motion ───────────
    // Three attribute-driven behaviours. None of them hides anything, so a
    // page that uses them still reads fully if this script never runs.
    //
    //   data-progress   sets --p on the element, 0 as it enters the bottom of
    //                   the screen and 1 as it leaves the top. The page's CSS
    //                   turns that into any scroll-linked movement it likes.
    //   data-magnetic   the element leans toward the pointer while hovered.
    //   data-tilt       the element tilts in 3D under the pointer.
    const tracked = Array.from(document.querySelectorAll<HTMLElement>('[data-progress]'));
    if (tracked.length > 0) {
      let raf = 0;
      const update = () => {
        const vh = window.innerHeight;
        for (const el of tracked) {
          const rect = el.getBoundingClientRect();
          if (rect.bottom < -vh * 0.5 || rect.top > vh * 1.5) continue;
          const p = (vh - rect.top) / (vh + rect.height);
          el.style.setProperty('--p', Math.min(1, Math.max(0, p)).toFixed(4));
        }
      };
      const onScroll = () => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(update);
      };
      update();
      window.addEventListener('scroll', onScroll, { passive: true });
      window.addEventListener('resize', onScroll);
      cleanups.push(() => {
        window.removeEventListener('scroll', onScroll);
        window.removeEventListener('resize', onScroll);
        cancelAnimationFrame(raf);
      });
    }

    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      document.querySelectorAll<HTMLElement>('[data-magnetic],[data-tilt]').forEach((el) => {
        const tilt = el.hasAttribute('data-tilt');
        const strength = parseFloat(el.dataset.magnetic || el.dataset.tilt || '') || (tilt ? 7 : 0.28);
        const move = (event: PointerEvent) => {
          const rect = el.getBoundingClientRect();
          const x = (event.clientX - rect.left) / rect.width - 0.5;
          const y = (event.clientY - rect.top) / rect.height - 0.5;
          el.style.transition = 'transform 90ms ease-out';
          el.style.transform = tilt
            ? 'perspective(900px) rotateX(' + (-y * strength).toFixed(2) + 'deg) rotateY(' + (x * strength).toFixed(2) + 'deg)'
            : 'translate(' + (x * rect.width * strength).toFixed(1) + 'px,' + (y * rect.height * strength).toFixed(1) + 'px)';
        };
        const leave = () => {
          el.style.transition = 'transform 420ms cubic-bezier(.16,1,.3,1)';
          el.style.transform = '';
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerleave', leave);
        cleanups.push(() => {
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerleave', leave);
        });
      });
    }

    // ── 2c. Layout watcher ──────────────────────────────────────────────
    // Runs on the visitor's own screen, on load, when fonts arrive and on
    // every resize or rotation, and repairs what it finds:
    //   - a headline wider than its column is shrunk until it fits (a
    //     display headline sized in vw overflows when one word is long);
    //   - anything sticking out past the side of a phone screen is held to
    //     the screen width, unless it sits in a strip meant to scroll or be
    //     cropped sideways;
    //   - the page is padded so a floating bar at the bottom never covers
    //     the last thing on it.
    const watchSides = () => {
      const vw = document.documentElement.clientWidth;
      if (vw >= 768) return;
      const cropped = (el: HTMLElement) => {
        for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.overflowX !== 'visible' || style.position === 'fixed') return true;
        }
        return false;
      };
      document.querySelectorAll<HTMLElement>('main *, footer *').forEach((el) => {
        if (el.dataset.watchFixed || el.closest('svg')) return;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || (rect.right <= vw + 1 && rect.left >= -1)) return;
        const style = getComputedStyle(el);
        if (style.position === 'absolute' || style.position === 'fixed' || style.transform !== 'none') return;
        if (cropped(el)) return;
        el.dataset.watchFixed = '1';
        el.style.maxWidth = '100%';
        el.style.minWidth = '0';
        el.style.overflowWrap = 'anywhere';
        if (el.tagName === 'IMG' || el.tagName === 'VIDEO') el.style.height = 'auto';
        if (el.tagName === 'TABLE' || el.tagName === 'PRE') {
          el.style.display = 'block';
          el.style.overflowX = 'auto';
        }
      });
      let dock = 0;
      document.querySelectorAll<HTMLElement>('nav, header, [role="navigation"], body > *, body > * > *, body > * > * > *').forEach((el) => {
        const style = getComputedStyle(el);
        if (style.position !== 'fixed' || style.display === 'none' || style.visibility === 'hidden') return;
        const rect = el.getBoundingClientRect();
        if (rect.height > 0 && rect.height < 160 && rect.width > vw * 0.4 && window.innerHeight - rect.bottom < 40) {
          dock = Math.max(dock, window.innerHeight - rect.top);
        }
      });
      if (dock > 0) {
        const have = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
        const main = document.querySelector<HTMLElement>('main');
        const inner = main ? parseFloat(getComputedStyle(main).paddingBottom) || 0 : 0;
        if (have + inner < dock) document.body.style.paddingBottom = Math.ceil(dock + 12 - inner) + 'px';
      }
    };
    //   - a first headline tucked under the fixed top bar is pushed clear.
    const clearTopBar = () => {
      if (window.scrollY > 4) return;
      const first = document.querySelector<HTMLElement>('main h1');
      const main = document.querySelector<HTMLElement>('main');
      if (!first || !main) return;
      let bar = 0;
      document.querySelectorAll<HTMLElement>('nav, header, [role="navigation"], body > *, body > * > *, body > * > * > *').forEach((el) => {
        const style = getComputedStyle(el);
        if (style.position !== 'fixed' || style.display === 'none' || style.visibility === 'hidden') return;
        const rect = el.getBoundingClientRect();
        if (rect.top <= 1 && rect.height > 0 && rect.height < 160 && rect.width > window.innerWidth * 0.6) {
          bar = Math.max(bar, rect.bottom);
        }
      });
      const gap = bar + 12 - first.getBoundingClientRect().top;
      if (bar > 0 && gap > 0) {
        const have = parseFloat(getComputedStyle(main).paddingTop) || 0;
        main.style.paddingTop = Math.ceil(have + gap) + 'px';
      }
    };
    const headlines = Array.from(document.querySelectorAll<HTMLElement>('h1, h2, h3'));
    {
      const fit = () => {
        watchSides();
        clearTopBar();
        for (const h of headlines) {
          h.style.fontSize = '';
          for (let pass = 0; pass < 3; pass++) {
            let ratio = 1;
            const boxes = [h, ...Array.from(h.querySelectorAll<HTMLElement>('*'))];
            for (const box of boxes) {
              if (box.clientWidth > 0 && box.scrollWidth > box.clientWidth + 1) {
                ratio = Math.min(ratio, box.clientWidth / box.scrollWidth);
              }
            }
            const overshoot = h.getBoundingClientRect().right - document.documentElement.clientWidth;
            if (overshoot > 1 && h.offsetWidth > overshoot) {
              ratio = Math.min(ratio, (h.offsetWidth - overshoot) / h.offsetWidth);
            }
            if (ratio >= 1) break;
            const size = parseFloat(getComputedStyle(h).fontSize);
            h.style.fontSize = Math.max(28, size * ratio * 0.98).toFixed(1) + 'px';
          }
        }
      };
      fit();
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit).catch(() => {});
      let fitTimer = 0;
      const onFit = () => {
        window.clearTimeout(fitTimer);
        fitTimer = window.setTimeout(fit, 120);
      };
      window.addEventListener('resize', onFit);
      cleanups.push(() => {
        window.removeEventListener('resize', onFit);
        window.clearTimeout(fitTimer);
      });
    }

    // ── 3. Scroll progress bar ──────────────────────────────────────────
    const bar = document.createElement('div');
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText =
      'position:fixed;top:0;left:0;height:3px;width:0%;z-index:9999;pointer-events:none;' +
      'background:linear-gradient(90deg,${primaryHex},${accentHex});' +
      'transition:width 80ms linear;';
    document.body.appendChild(bar);
    let barRaf = 0;
    const onBar = () => {
      cancelAnimationFrame(barRaf);
      barRaf = requestAnimationFrame(() => {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        bar.style.width = (max > 0 ? (window.scrollY / max) * 100 : 0).toFixed(2) + '%';
      });
    };
    onBar();
    window.addEventListener('scroll', onBar, { passive: true });
    cleanups.push(() => {
      window.removeEventListener('scroll', onBar);
      cancelAnimationFrame(barRaf);
      bar.remove();
    });

    return () => cleanups.forEach((fn) => fn());
  }, []);

  return null;
}
`;
}
