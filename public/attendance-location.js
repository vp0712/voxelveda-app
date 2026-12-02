(() => {
  'use strict';

  const maxAge = 45000;
  const unavailable = 'Your current location could not be read. Turn on location services and try again.';
  const denied = 'Location access was denied. Allow location for this site in your browser or device settings and try again.';
  const foreground = 'Keep this attendance page open while sharing your current location.';
  let visibilityEpoch = 0;
  window.addEventListener('pagehide', () => { visibilityEpoch++; });
  document.addEventListener('visibilitychange', () => { if (document.hidden) visibilityEpoch++; });

  function isFresh(sample) {
    const age = Date.now() - Date.parse(sample?.captured_at);
    return !document.hidden && age >= 0 && age <= maxAge;
  }

  function capture() {
    return new Promise((resolve, reject) => {
      if (document.hidden) return reject(new Error(foreground));
      if (!navigator.geolocation) return reject(new Error(unavailable));

      const captureEpoch = visibilityEpoch;
      navigator.geolocation.getCurrentPosition(position => {
        if (document.hidden || visibilityEpoch !== captureEpoch) return reject(new Error(foreground));
        const { latitude, longitude, accuracy } = position.coords;
        if (!Number.isFinite(position.timestamp) || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
            !Number.isFinite(longitude) || Math.abs(longitude) > 180 || !Number.isFinite(accuracy) || accuracy < 0) {
          return reject(new Error(unavailable));
        }
        const sample = { latitude, longitude, accuracy, captured_at: new Date(position.timestamp).toISOString() };
        if (!isFresh(sample)) return reject(new Error(unavailable));
        resolve(sample);
      }, error => reject(new Error(error.code === 1 ? denied : unavailable)), {
        enableHighAccuracy: true, maximumAge: 0, timeout: 12000
      });
    });
  }

  function mapLink(point, action) {
    const { latitude, longitude } = point || {};
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
        !Number.isFinite(longitude) || Math.abs(longitude) > 180) return '';

    const punch = action === 'CHECK_IN' ? 'check-in' : 'check-out';
    const coordinates = encodeURIComponent(`${latitude},${longitude}`);
    return `<a href="https://www.google.com/maps/search/?api=1&amp;query=${coordinates}" target="_blank" rel="noopener noreferrer" aria-label="View on map for ${punch}">View on map</a>`;
  }

  window.VoxelAttendanceLocation = { capture, isFresh, mapLink };
})();
