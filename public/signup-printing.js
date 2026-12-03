(() => {
  'use strict';

  const video = document.getElementById('signupPrintVideo');
  if (!video) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let waitingForInteraction = false;

  function updatePlayback() {
    waitingForInteraction = false;
    if (reducedMotion.matches || document.hidden) {
      video.pause();
    } else if (!video.error && video.paused) {
      if (!video.hasAttribute('src')) video.src = video.dataset.src;
      video.play().catch(error => {
        waitingForInteraction = error.name === 'NotAllowedError';
      });
    }
  }

  function retryAutoplay(event) {
    if (waitingForInteraction && event.isTrusted) updatePlayback();
  }

  video.addEventListener('error', () => { video.hidden = true; });
  reducedMotion.addEventListener('change', updatePlayback);
  document.addEventListener('visibilitychange', updatePlayback);
  document.addEventListener('click', retryAutoplay, { capture: true, passive: true });
  document.addEventListener('keydown', retryAutoplay, { capture: true, passive: true });
  window.addEventListener('pageshow', updatePlayback);
  window.addEventListener('pagehide', () => video.pause());
  updatePlayback();
})();
