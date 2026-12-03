(() => {
  'use strict';

  const video = document.getElementById('signupPrintVideo');
  const toggle = document.getElementById('signupPrintToggle');
  if (!video || !toggle) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let pausedByUser = false;

  function updateToggle() {
    const mediaUnavailable = Boolean(video.error);
    video.hidden = mediaUnavailable;
    toggle.hidden = reducedMotion.matches || mediaUnavailable;
    const action = video.paused ? 'Play' : 'Pause';
    toggle.textContent = action;
    toggle.setAttribute('aria-label', `${action} animation`);
  }

  function updatePlayback() {
    if (reducedMotion.matches || document.hidden || pausedByUser) {
      video.pause();
    } else if (!video.error) {
      if (!video.hasAttribute('src')) video.src = video.dataset.src;
      video.play().catch(updateToggle);
    }
    updateToggle();
  }

  toggle.addEventListener('click', () => {
    pausedByUser = !video.paused;
    updatePlayback();
  });

  for (const event of ['play', 'pause', 'error']) video.addEventListener(event, updateToggle);
  reducedMotion.addEventListener('change', updatePlayback);
  document.addEventListener('visibilitychange', updatePlayback);
  updatePlayback();
})();
