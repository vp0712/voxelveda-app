(() => {
  'use strict';

  const video = document.getElementById('signupPrintVideo');
  const toggle = document.getElementById('signupPrintControl');
  if (!video || !toggle) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let pausedByVisitor = false;

  function syncControl() {
    toggle.hidden = reducedMotion.matches || Boolean(video.error);
    toggle.textContent = video.paused ? 'Play animation' : 'Pause animation';
  }

  function updatePlayback() {
    if (reducedMotion.matches || document.hidden || pausedByVisitor) video.pause();
    else if (!video.error && video.paused) {
      if (!video.hasAttribute('src')) video.src = video.dataset.src;
      video.play().then(syncControl, syncControl);
    }
    syncControl();
  }

  toggle.addEventListener('click', () => {
    pausedByVisitor = !video.paused;
    updatePlayback();
  });
  video.addEventListener('play', syncControl);
  video.addEventListener('pause', syncControl);
  video.addEventListener('error', () => { video.hidden = true; syncControl(); });
  reducedMotion.addEventListener('change', updatePlayback);
  document.addEventListener('visibilitychange', updatePlayback);
  window.addEventListener('pageshow', updatePlayback);
  window.addEventListener('pagehide', () => video.pause());
  updatePlayback();
})();
