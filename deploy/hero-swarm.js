// The hero's swarm of points in Scanity blue: the Scanity logo, beside the headline (above it on tablets and
// phones, where a finger scatters the points). Without WebGL the logo shows as a plain image.
// Smaller frames draw fewer points by themselves (particle-image.js scales the count by area).
import { particleImage } from './particle-image.js';

const hero = document.querySelector('.hero-swarm');
const stage = hero?.querySelector('.hero-swarm-stage');

if (hero && stage) {
  const phone = matchMedia('(max-width: 760px)').matches;
  let swarm = null;
  const start = () => {
    if (swarm) return;
    swarm = particleImage(stage, {
      images: [new URL(stage.dataset.logo, document.baseURI).href],
      colorMode: 'solid',
      color: '#246bfd',
      form: 'solid',
      points: 45000,
      size: 1.1,
      scale: 0.8,
      depth: 0.15,
      tilt: phone ? 18 : 24,
      push: phone ? 0.5 : 0.4,
      radius: phone ? 64 : 100,
      speed: 1,
      drift: 0.1,
      markers: 0,
      count: false,
      advance: 'off',
      decorative: true
    });
    if (!swarm.ok) hero.classList.add('is-static');
  };
  start();
}
