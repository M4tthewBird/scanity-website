// The hero film: plays only while it is on screen, and not at all for people who ask for reduced motion
// (they see the poster frame and a play button).
// Where the browser will not start it by itself (an iPhone in Low Power Mode, Safari set never to auto-play),
// the film shows our play button and a tap starts it in place. On touch screens the film is no longer a link:
// a tap used to leave for the demo further down, the play button included. With a mouse, a click on the
// playing film still goes to the demo.
(() => {
  const video = document.querySelector('.hero-video');
  if (!video) return;
  const film = video.closest('.hero-film');
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const touch = window.matchMedia('(hover: none)').matches;

  const needsTap = (on) => film?.classList.toggle('needs-tap', on);
  const start = () => {
    const attempt = video.play();
    if (attempt && attempt.then) attempt.then(() => needsTap(false), () => needsTap(true));
  };
  const play = () => {
    if (!still.matches) start();
  };
  const apply = () => {
    if (still.matches) {
      video.removeAttribute('autoplay');
      video.pause();
      needsTap(true);
    }
  };

  video.addEventListener('playing', () => needsTap(false));
  apply();
  still.addEventListener?.('change', () => (still.matches ? apply() : play()));

  if (film) {
    if (touch) {
      // decorative on a phone: the demo has its own place on the page
      film.removeAttribute('href');
      film.removeAttribute('aria-label');
      film.setAttribute('aria-hidden', 'true');
    }
    film.addEventListener('click', (event) => {
      if (!touch && !video.paused) return;
      event.preventDefault();
      // a tap is the visitor's own gesture, so even a film the browser held back starts now
      if (video.paused) start();
    });
  }

  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) play();
        else video.pause();
      }
    }, { threshold: 0.15 }).observe(video);
  }
})();
