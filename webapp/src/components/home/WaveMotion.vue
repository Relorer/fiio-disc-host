<template>
  <div class="wave-motion" aria-hidden="true">
    <span />
    <span />
    <span />
  </div>
</template>

<style scoped>
.wave-motion {
  position: absolute;
  inset: 0;
  z-index: -1;
  overflow: hidden;
  pointer-events: none;
  background: radial-gradient(ellipse at 82% 45%, #80977930, transparent 62%);
}
.wave-motion span {
  position: absolute;
  width: clamp(210px, 30vw, 430px);
  aspect-ratio: 1.55;
  top: 50%;
  right: -9%;
  border: 1px solid #d5ecce56;
  border-radius: 47% 53% 44% 56% / 57% 40% 60% 43%;
  background: repeating-radial-gradient(ellipse at 54% 50%, #d5ecce19 0 1px, transparent 2px 9px);
  transform: translateY(-50%) rotate(-24deg);
  mask-image: linear-gradient(90deg, transparent, #000 44%);
}
.wave-motion span:nth-child(2) {
  right: -4%;
  transform: translateY(-45%) rotate(-48deg) scale(0.84);
  opacity: 0.6;
}
.wave-motion span:nth-child(3) {
  right: -16%;
  transform: translateY(-55%) rotate(9deg) scale(1.13);
  opacity: 0.44;
}
@media (prefers-reduced-motion: no-preference) {
  .wave-motion span {
    animation: drift 12s ease-in-out infinite alternate;
  }
  .wave-motion span:nth-child(2) {
    animation-delay: -5s;
  }
  .wave-motion span:nth-child(3) {
    animation-delay: -8s;
  }
}
@keyframes drift {
  from {
    rotate: -9deg;
    translate: 1% 3%;
  }
  to {
    rotate: 14deg;
    translate: -6% -4%;
  }
}
</style>
