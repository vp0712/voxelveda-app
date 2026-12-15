(() => {
  'use strict';

  const card = document.getElementById('doubleConnector');
  if (!card) return;
  const status = card.querySelector('#doubleStatus');
  const feedback = card.querySelector('#doubleFeedback');
  const check = card.querySelector('#doubleCheck');
  const copyUrl = card.querySelector('#doubleUrl');
  const copyToken = card.querySelector('#doubleToken');
  const api = '/api/settings/double-connector';
  let endpoint = '';
  let canCopyToken = false;

  function busy(active) {
    check.disabled = active;
    copyUrl.disabled = active || !endpoint;
    copyToken.disabled = active || !endpoint || !canCopyToken;
  }

  async function request(token = false) {
    const response = await fetch(token ? api + '/token' : api, {
      method: token ? 'POST' : 'GET', credentials: 'same-origin',
      headers: authHeaders(), cache: 'no-store', redirect: 'error',
      ...(token ? { body: '{}' } : {})
    });
    if (!response.ok) throw new Error('Access unavailable');
    return response.json();
  }

  check.addEventListener('click', async () => {
    endpoint = '';
    canCopyToken = false;
    busy(true);
    feedback.textContent = '';
    status.textContent = 'Checking the Hub…';
    try {
      const data = await request();
      if (data.enabled === false) {
        status.textContent = 'The connector is off. Ask the server administrator to enable it.';
        return;
      }
      if (data.enabled !== true || typeof data.endpoint !== 'string' ||
          data.endpoint !== 'https://app.voxelveda.com/api/integrations/double/mcp') {
        throw new Error('Unexpected endpoint');
      }
      endpoint = data.endpoint;
      canCopyToken = data.canCopyToken !== false;
      const when = data.lastToolCallAt && new Date(data.lastToolCallAt);
      status.textContent = when && Number.isFinite(when.getTime())
        ? 'Last successful tool call on this server at ' + when.toLocaleString('en-AU') + ' (local time).'
        : 'Hub ready. No successful tool call recorded here since startup. Run voxel_services in The Double, then check again.';
      if (!canCopyToken) status.textContent += data.hubManaged
        ? ' Ask an administrator with token management permission for help.'
        : ' The token is managed outside the Hub.';
    } catch {
      status.textContent = 'Could not check the connector. Check your access and try again.';
    } finally {
      busy(false);
    }
  });

  async function copy(secret) {
    if (!endpoint || check.disabled || (secret && !canCopyToken)) return;
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText && !(clipboard?.write && window.ClipboardItem)) {
      feedback.textContent = 'Clipboard access requires a supported browser over HTTPS.';
      return;
    }
    busy(true);
    feedback.textContent = secret ? 'Waiting for security verification…' : '';
    try {
      const value = async () => {
        if (!secret) return endpoint;
        const { token } = await request(true);
        if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw new Error('Invalid credential');
        return token;
      };
      if (clipboard.write && window.ClipboardItem) {
        // Safari needs the clipboard write to start during the original user gesture.
        const blob = value().then(text => new Blob([text], { type: 'text/plain' }));
        await clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      } else {
        await clipboard.writeText(await value());
      }
      feedback.textContent = secret
        ? 'Token copied. Paste it only into the Bearer token field in The Double, then clear your clipboard.'
        : 'Server URL copied.';
    } catch {
      feedback.textContent = secret
        ? 'Token not copied. Verify your access and clipboard permission, then try again.'
        : 'URL not copied. Allow clipboard access and try again.';
    } finally {
      busy(false);
    }
  }

  copyUrl.addEventListener('click', () => copy(false));
  copyToken.addEventListener('click', () => copy(true));
})();
