// Smooth scrolling (Lenis 1.3.28, MIT, vendor/lenis.min.js): the mouse wheel and the touchpad glide instead of
// stepping, as on cominvi.com.mx and icomat.co.uk. The page still scrolls natively underneath (window scroll, scroll
// events, position: sticky all as before); only the wheel's steps are eased.
//
// - Touch screens keep their own scrolling (already smooth): Lenis does not start where the primary input has no
//   hover. Neither with reduced motion.
// - Ctrl + wheel (zooming the 3D boot, or the browser) is left alone (Lenis ignores it); a wheel over the 3D viewer's
//   iframe scrolls the page, the viewer takes its own input once the page stands still.
// - Links to a place on the page glide there too, landing where the CSS scroll-padding says; a link whose own script
//   already handled the click (preventDefault) is left alone.
// - window.scanityScrollTo(target, behavior): for the page's own scripts (the side nav, the "Další skeny" buttons),
//   a number (px from the top) or an element; it glides with Lenis where Lenis runs, natively elsewhere.
(() => {
  const html = document.documentElement;
  const nativeTo = (target, behavior) => {
    if (typeof target === 'number') window.scrollTo({ top: target, behavior });
    else target.scrollIntoView({ behavior, block: 'start' });
  };
  window.scanityScrollTo = nativeTo;

  const touchOnly = matchMedia('(hover: none)').matches;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (touchOnly || still || typeof window.Lenis !== 'function') return;

  const lenis = new window.Lenis({
    lerp: 0.1, // how much of the remaining distance each frame covers: the glide's length
    wheelMultiplier: 1,
    smoothWheel: true,
    syncTouch: false,
    autoRaf: true,
    anchors: false, // handled below, so a link another script already took is not scrolled twice
    stopInertiaOnNavigate: true,
  });
  window.__lenis = lenis;

  // where an element lands: under the sticky header, as the CSS scroll-padding-top places native anchor jumps
  const padding = () => parseFloat(getComputedStyle(html).scrollPaddingTop) || 0;

  window.scanityScrollTo = (target, behavior = 'smooth') => {
    if (behavior !== 'smooth') return nativeTo(target, behavior);
    if (typeof target === 'number') lenis.scrollTo(target, { offset: 0 });
    else lenis.scrollTo(target, { offset: -padding() });
  };

  // in-page links: glide to the target, keep the address's hash as a native jump would
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a[href*="#"]');
    if (!a) return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || url.pathname !== location.pathname || !url.hash) return;
    const id = decodeURIComponent(url.hash.slice(1));
    const el = id === 'top' || id === '' ? 0 : document.getElementById(id);
    if (el === null) return;
    e.preventDefault();
    window.scanityScrollTo(el);
    if (location.hash !== url.hash) history.pushState(null, '', url.hash);
  });
})();
