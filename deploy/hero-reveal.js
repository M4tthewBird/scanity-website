// The page's entrance (the homepage, and the v4 preview). Three ways (?reveal= in the address picks one for testing):
//   logo        the homepage's: the Scanity mark in the middle of the screen, its name drawn out beside it (as
//               cominvi.com.mx), then the pair melts away and the page's colour lifts off the page
//   okno        v4: a cloud of Scan-Blue points gathers into the mark, then the window opens out of it
//   rozsviceni  v4: the points gather, then scatter; the page comes into focus out of a blur, the logo writes itself
// Then the headline rises line by line, the text and the buttons follow (the header, the index top to bottom).
//
// It plays only when the inline script in the head has set html.rv (see hero-reveal.css): not with reduced
// motion, once per visit unless ?reveal= asks for it. Everything it hides comes back if this script never runs.
(() => {
  const html = document.documentElement;
  if (!html.classList.contains('rv')) return;
  const VARIANTS = ['okno', 'rozsviceni', 'logo'];
  const variant = VARIANTS.find((v) => html.classList.contains(`rv-${v}`)) || 'okno';
  const hero = document.querySelector('.hero');
  if (!hero) {
    html.classList.remove('rv', ...VARIANTS.map((v) => `rv-${v}`));
    return;
  }

  const BLUE = '#246bfd';
  const OUT = 'cubic-bezier(0.16, 1, 0.3, 1)'; // confident arrivals
  const IN_OUT = 'cubic-bezier(0.76, 0, 0.24, 1)'; // the window's one big move
  const animations = [];
  const play = (el, frames, opts) => {
    if (!el) return null;
    const a = el.animate(frames, { fill: 'both', easing: OUT, ...opts });
    animations.push(a);
    return a;
  };

  // ---- the overlay: points on the page's colour --------------------------------------------------------------
  const overlay = document.createElement('div');
  overlay.className = 'rv-overlay';
  overlay.setAttribute('aria-hidden', 'true');
  const canvas = document.createElement('canvas');
  const veil = variant === 'rozsviceni' ? document.createElement('div') : null;
  const win = variant === 'okno' ? document.createElement('div') : null;
  // logo: the mark and its name, side by side in the middle of the screen
  const markUrl = new URL('assets/scanity_logo.svg', document.baseURI).href;
  const lockup = variant === 'logo' ? document.createElement('div') : null;
  if (lockup) {
    lockup.className = 'rv-lockup';
    lockup.innerHTML = `<img src="${markUrl}" alt=""><span class="rv-lockup-name"><span>Scanity</span></span>`;
  }
  if (veil) {
    overlay.style.background = 'transparent';
    veil.className = 'rv-veil';
    overlay.append(veil);
  }
  if (win) {
    win.className = 'rv-window';
    overlay.append(win);
  }
  overlay.append(canvas);
  if (lockup) overlay.append(lockup);
  document.body.append(overlay);
  html.classList.add('rv-live');

  const dpr = Math.min(2, devicePixelRatio || 1);
  const vw = innerWidth;
  const vh = innerHeight;
  canvas.width = Math.round(vw * dpr);
  canvas.height = Math.round(vh * dpr);
  const ctx = canvas.getContext('2d');

  // the mark, sampled into points: a dot wherever the logo is solid, on a 2.4px grid
  const markH = Math.round(Math.min(104, Math.max(72, vh * 0.11)));
  const markW = Math.round((markH * 31) / 54);
  const cx = vw / 2;
  const cy = vh / 2;
  const points = [];
  const sample = (img) => {
    const step = 2.4;
    const off = document.createElement('canvas');
    off.width = markW;
    off.height = markH;
    const o = off.getContext('2d');
    o.drawImage(img, 0, 0, markW, markH);
    const data = o.getImageData(0, 0, markW, markH).data;
    for (let y = 0; y < markH; y += step) {
      for (let x = 0; x < markW; x += step) {
        const jx = x + (Math.random() - 0.5) * step * 0.6;
        const jy = y + (Math.random() - 0.5) * step * 0.6;
        const i = (Math.min(markH - 1, Math.round(jy)) * markW + Math.min(markW - 1, Math.round(jx))) * 4;
        if (data[i + 3] < 128) continue;
        const tx = cx - markW / 2 + jx;
        const ty = cy - markH / 2 + jy;
        // each starts somewhere in a wide ring around the mark, and arrives a little after the others
        const ang = Math.random() * Math.PI * 2;
        const r = 160 + Math.random() * Math.min(420, Math.max(vw, vh) * 0.42);
        points.push({ tx, ty, sx: cx + Math.cos(ang) * r, sy: cy + Math.sin(ang) * r * 0.8, d: Math.random() * 200, s: 0.9 + Math.random() * 0.9, ang });
      }
    }
  };

  // ---- the timeline -----------------------------------------------------------------------------------------
  const GATHER = 780; // the points arrive (okno, rozsviceni)
  const OPEN = { okno: 980, rozsviceni: 820, logo: 1650 }[variant]; // the page starts to show
  const TEXT = { okno: 1380, rozsviceni: 980, logo: 1850 }[variant]; // the hero's text begins
  const outCubic = (t) => 1 - Math.pow(1 - t, 3);
  const outExpo = (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
  let t0 = 0;
  let scattering = false;

  const draw = (now) => {
    const t = now - t0;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = BLUE;
    for (const p of points) {
      const k = outExpo(Math.min(1, Math.max(0, (t - p.d) / (GATHER - 200))));
      let x = p.sx + (p.tx - p.sx) * k;
      let y = p.sy + (p.ty - p.sy) * k;
      let a = Math.min(1, k * 1.6);
      if (variant === 'okno' && t > OPEN) {
        // the points sink into the tile as the window opens
        a *= 1 - Math.min(1, (t - OPEN) / 220);
      }
      if (scattering) {
        // rozsviceni: they fly off outward and fade, the mark dissolving as the page sharpens
        const q = outCubic(Math.min(1, (t - OPEN) / 520));
        const push = q * (70 + p.s * 90);
        x += Math.cos(p.ang) * push;
        y += Math.sin(p.ang) * push;
        a *= 1 - q;
      }
      if (a <= 0.01) continue;
      ctx.globalAlpha = a;
      const size = p.s * 1.25 * dpr;
      ctx.fillRect(x * dpr - size / 2, y * dpr - size / 2, size, size);
    }
    ctx.globalAlpha = 1;
    if (t < OPEN + 700) requestAnimationFrame(draw);
  };

  const start = () => {
    t0 = performance.now();
    requestAnimationFrame(draw);
    if (variant === 'okno') openWindow();
    else if (variant === 'logo') logoThenWindow();
    else lightUp();
    setTimeout(textIn, TEXT);
    // the page starts to show: what waits for the entrance (the boot's fly-in) may begin
    setTimeout(() => html.classList.add('rv-open'), OPEN);
    setTimeout(finish, TEXT + 1250);
  };

  // okno: a tile round the mark, then the window grows from it to the screen's edges
  const openWindow = () => {
    const w0 = Math.max(116, markW + 64);
    const h0 = markH + 52;
    growWindow({ left: cx - w0 / 2, top: cy - h0 / 2, width: w0, height: h0 }, GATHER - 180, 20);
  };

  // logo: on the page's colour, exactly in the middle of the screen, the mark comes in and its name draws out
  // beside it (the pair staying centred as it widens); then the pair melts away and the colour lifts off the page.
  // Nothing else: no frame, no window.
  const logoThenWindow = () => {
    const img = lockup.querySelector('img');
    const name = lockup.querySelector('.rv-lockup-name');
    const nameW = name.scrollWidth;
    name.style.width = '0px';
    play(img, [{ opacity: 0, transform: 'scale(0.6)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: 200 });
    play(name, [{ width: '0px' }, { width: `${nameW}px` }], { duration: 620, delay: 720, easing: IN_OUT });
    play(name.firstElementChild, [{ opacity: 0, transform: 'translateX(-14px)' }, { opacity: 1, transform: 'none' }], { duration: 560, delay: 820 });
    play(lockup, [{ opacity: 1, filter: 'blur(0)' }, { opacity: 0, filter: 'blur(6px)' }], { duration: 380, delay: OPEN, easing: 'ease-in' });
    play(overlay, [{ opacity: 1 }, { opacity: 0 }], { duration: 640, delay: OPEN + 140, easing: 'ease-in-out' });
    // the page settles from a touch closer as the colour lifts
    play(hero, [{ transform: 'scale(1.02)' }, { transform: 'none' }], { duration: 1100, delay: OPEN + 140 });
    // the header comes with the text
    play(document.querySelector('.site-header'), [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], { duration: 700, delay: TEXT + 150 });
  };

  // the window: shown as a framed tile at a box, then grown from it to the screen's edges at OPEN
  // fills (logo): the frame stands as a hairline first, fills grey just before it opens (as cominvi's), then clears
  const growWindow = (box, showAt, radius, fills = false) => {
    const from = { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, borderRadius: `${radius}px` };
    Object.assign(win.style, from);
    play(win, [{ opacity: 0, transform: 'scale(0.94)' }, { opacity: 1, transform: 'none' }], { duration: 320, delay: showAt });
    // once the tile stands, its own surround is the page's colour: the overlay's plain one can go
    setTimeout(() => (overlay.style.background = 'transparent'), showAt + 340);
    // the tile's fill lifts, so the window shows the page; then it opens
    const fill = getComputedStyle(win).backgroundColor;
    if (fills) {
      const cloud = getComputedStyle(document.documentElement).getPropertyValue('--cloud').trim() || '#f5f6f7';
      const grey = `color-mix(in srgb, ${getComputedStyle(document.documentElement).getPropertyValue('--ink').trim() || '#101112'} 9%, ${cloud})`;
      win.style.backgroundColor = cloud;
      play(win, [{ backgroundColor: cloud }, { backgroundColor: grey, offset: 0.5 }, { backgroundColor: grey, offset: 0.62 }, { backgroundColor: 'transparent' }], { duration: 620, delay: OPEN - 340, easing: 'ease-in-out' });
    } else {
      play(win, [{ backgroundColor: fill }, { backgroundColor: 'transparent' }], { duration: 260, delay: OPEN });
    }
    const grow = win.animate(
      [from, { left: '0px', top: '0px', width: `${vw}px`, height: `${vh}px`, borderRadius: '0px' }],
      { duration: 820, delay: OPEN + 60, easing: IN_OUT, fill: 'forwards' }
    );
    animations.push(grow);
    // its hairline goes as it reaches the edges
    play(win, [{ borderColor: getComputedStyle(win).borderColor }, { borderColor: 'transparent' }], { duration: 260, delay: OPEN + 640 });
    // the page inside eases in from a touch closer, as if the window were the camera pulling back
    play(hero, [{ transform: 'scale(1.035)' }, { transform: 'none' }], { duration: 1100, delay: OPEN + 60, easing: OUT });
  };

  // rozsviceni: the points scatter, the veil lifts, the page sharpens out of a blur
  const lightUp = () => {
    setTimeout(() => (scattering = true), OPEN);
    play(veil, [{ opacity: 1 }, { opacity: 0 }], { duration: 620, delay: OPEN, easing: 'ease-out' });
    play(hero, [{ filter: 'blur(14px)', transform: 'scale(1.02)' }, { filter: 'blur(0)', transform: 'none' }], { duration: 900, delay: OPEN - 40 });
    play(hero.querySelector('.hero-boot'), [{ opacity: 0, filter: 'blur(10px)' }, { opacity: 1, filter: 'blur(0)' }], { duration: 900, delay: OPEN + 260 });
  };

  // ---- the hero's text: the headline line by line, then what follows it --------------------------------------
  const h1 = hero.querySelector('.hero-copy h1');
  const h1Html = h1?.innerHTML;
  const textIn = () => {
    if (h1) {
      // each word in a mask; words on the same line rise together, the lines one after another
      const words = h1.textContent.trim().split(/\s+/);
      h1.innerHTML = words.map((w) => `<span class="rv-word"><span>${w}</span></span>`).join(' ');
      h1.style.opacity = '1';
      const spans = [...h1.querySelectorAll('.rv-word')];
      const tops = [...new Set(spans.map((s) => s.offsetTop))];
      spans.forEach((s) => {
        const line = tops.indexOf(s.offsetTop);
        play(s.firstElementChild, [{ transform: 'translateY(108%)' }, { transform: 'none' }], { duration: 820, delay: line * 95 });
      });
    }
    const rise = (el, delay, dist = 14) =>
      play(el, [{ opacity: 0, transform: `translateY(${dist}px)` }, { opacity: 1, transform: 'none' }], { duration: 700, delay });
    rise(hero.querySelector('.hero-description'), 300);
    rise(hero.querySelector('.hero-actions'), 400);
    rise(hero.querySelector('.hero-scroll'), 760, 8);

    // the index: the logo, the two titles, their links top to bottom, then the language
    const bar = hero.querySelector('.index-bar');
    if (bar) {
      const logo = bar.querySelector('.index-logo');
      const name = logo?.querySelector('span');
      if (variant === 'rozsviceni' && name) {
        // the name writes itself, letter by letter, after the mark
        const text = name.textContent;
        name.innerHTML = [...text].map((c) => `<span class="rv-letter">${c}</span>`).join('');
        play(logo, [{ opacity: 1 }, { opacity: 1 }], { duration: 1 });
        play(logo.querySelector('img'), [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 500, delay: 40 });
        name.querySelectorAll('.rv-letter').forEach((l, i) =>
          play(l, [{ opacity: 0, transform: 'translateY(0.25em)' }, { opacity: 1, transform: 'none' }], { duration: 380, delay: 160 + i * 45 })
        );
        logo.dataset.rvText = text;
      } else {
        rise(logo, 40, 8);
      }
      const nav = bar.querySelector('.index-columns');
      if (nav) {
        play(nav, [{ opacity: 1 }, { opacity: 1 }], { duration: 1 });
        nav.querySelectorAll('.index-col-title').forEach((t, i) => rise(t, 120 + i * 60, 8));
        nav.querySelectorAll('ul').forEach((ul, c) =>
          ul.querySelectorAll('li').forEach((li, i) => rise(li, 200 + c * 60 + i * 38, 8))
        );
      }
      rise(bar.querySelector('.index-lang'), 300, 8);
    }
  };

  // ---- the end: the page as it is without the entrance --------------------------------------------------------
  let done = false;
  function finish() {
    if (done) return;
    done = true;
    html.classList.add('rv-done');
    html.classList.remove('rv', 'rv-live', 'rv-open', ...VARIANTS.map((v) => `rv-${v}`));
    if (h1 && h1Html !== undefined) {
      h1.innerHTML = h1Html;
      h1.style.opacity = '';
    }
    const logo = hero?.querySelector('.index-logo');
    if (logo?.dataset.rvText) {
      logo.querySelector('span').textContent = logo.dataset.rvText;
      delete logo.dataset.rvText;
    }
    for (const a of animations) a.cancel();
    overlay?.remove();
    try {
      sessionStorage.setItem('scn-reveal', '1');
    } catch {}
  }

  // the mark's image first (cached by the page's own logo), at most a moment's wait
  const img = new Image();
  img.src = new URL('assets/scanity_logo.svg', document.baseURI).href;
  let started = false;
  const go = () => {
    if (started) return;
    started = true;
    try {
      if (variant !== 'logo') sample(img);
    } catch {}
    start();
  };
  img.decode().then(go, go);
  setTimeout(go, 700);
})();
