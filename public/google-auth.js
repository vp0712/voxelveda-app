(() => {
  'use strict';

  const api = '/api/auth/google';
  const nativeFetch = window.fetch.bind(window);
  const params = new URLSearchParams(window.location.search);
  const embedded = (() => {
    try { return window.Capacitor?.isNativePlatform?.() === true || ['android', 'ios'].includes(window.Capacitor?.getPlatform?.()); }
    catch { return true; }
  })();
  if (embedded) return;

  async function request(path, data) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16000);
    try {
      const response = await nativeFetch(`${api}${path}`, {
        method: data ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        ...(data ? { headers: { 'Content-Type': 'application/json', ...window.VVDeviceNotices?.headers?.() }, body: JSON.stringify(data) } : {})
      });
      if (response.status === 204) return {};
      const value = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(value.message || 'Google sign-in could not be completed.'), { code: value.code, action: value.action });
      return value;
    } catch (error) {
      if (error.name === 'AbortError') throw Error('This request timed out. Try again.');
      throw error;
    } finally { clearTimeout(timer); }
  }

  function setBusy(button, value) {
    button.disabled = value;
    button.setAttribute('aria-busy', String(value));
  }

  function openGoogle(result) {
    const destination = new URL(result.authorization_url);
    if (destination.origin !== 'https://accounts.google.com' || destination.pathname !== '/o/oauth2/v2/auth') throw Error('Google sign-in could not be started.');
    window.location.assign(destination.href);
  }

  function redirect(result) {
    if (typeof result.redirect_to !== 'string' || !result.redirect_to.startsWith('/') || result.redirect_to.startsWith('//') || result.redirect_to.includes('\\')) {
      throw Error('Google sign-in could not return to the workspace.');
    }
    window.location.replace(result.redirect_to);
  }

  async function prepareEntry(entry) {
    const settings = await request('/configuration');
    const signup = entry.dataset.googleEntry === 'signup';
    if (signup ? !settings.signup_available : !settings.sign_in_available) return;
    const button = entry.querySelector('button');
    const status = entry.querySelector('[role=status]');
    entry.hidden = false;
    button.addEventListener('click', async () => {
      if (button.disabled) return;
      const privacy = document.getElementById('privacyAccepted');
      if (signup && !privacy?.checked) {
        status.textContent = 'Accept the Privacy Policy before continuing with Google.';
        privacy?.focus();
        return;
      }
      setBusy(button, true);
      status.textContent = 'Opening Google…';
      try {
        openGoogle(await request(`/${signup ? 'signup' : 'login'}/start`, { returnTo: params.get('returnTo'), ...(signup ? { confirm_privacy: true } : {}) }));
      } catch (error) {
        status.textContent = error.message;
        setBusy(button, false);
      }
    });
    window.addEventListener('pageshow', event => {
      if (event.persisted) { setBusy(button, false); status.textContent = ''; }
    });
  }

  async function prepareConnection(section) {
    const settings = await request('/connection');
    if (!settings.linked && !settings.link_available) return;
    const form = section.querySelector('form');
    const button = form.querySelector('button');
    const password = form.querySelector('input');
    const status = section.querySelector('[role=status]');
    section.querySelector('[data-google-connection-note]').textContent = settings.linked
      ? 'Google is connected. Disconnecting signs you out. Use your password to sign in again.'
      : 'Connect a Google account after verifying your current Voxel Veda password.';
    if (params.get('google') === 'connected') {
      if (settings.linked) status.textContent = 'Google account connected.';
      params.delete('google');
      window.history.replaceState({}, '', `${location.pathname}${params.size ? `?${params}` : ''}${location.hash}`);
    }
    button.textContent = settings.linked ? 'Disconnect Google' : 'Connect Google';
    if (settings.linked) button.classList.add('danger');
    section.hidden = false;
    window.addEventListener('pageshow', event => { if (event.persisted) setBusy(button, false); });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (button.disabled) return;
      setBusy(button, true);
      status.textContent = settings.linked ? 'Disconnecting…' : 'Opening Google…';
      const endpoint = settings.linked ? '/disconnect' : '/link/start';
      const data = { password: password.value };
      let navigating = false;
      try {
        let response;
        try { response = await request(endpoint, data); }
        catch (error) {
          if (error.code !== 'STEP_UP_REQUIRED' || !window.stepUpSecurity) throw error;
          if (!await window.stepUpSecurity.verify(error.action)) { status.textContent = 'Security verification cancelled.'; return; }
          response = await request(endpoint, data);
        }
        if (settings.linked) redirect(response);
        else openGoogle(response);
        navigating = true;
      } catch (error) { status.textContent = error.message; }
      finally { password.value = ''; if (!navigating) setBusy(button, false); }
    });
  }

  async function prepareContinuation(section) {
    const status = section.querySelector('[role=status]');
    const confirm = section.querySelector('button');
    const back = section.querySelector('a');
    const knownResult = { cancelled: 'Google sign-in was cancelled.', unavailable: 'Google sign-in is unavailable. Start again or use your usual sign-in option.', expired: 'This Google sign-in expired. Start again.' };
    function backTo(intent) {
      back.href = intent === 'link' ? '/profile' : intent === 'signup' ? '/register' : '/login';
      back.textContent = intent === 'link' ? 'Return to profile' : intent === 'signup' ? 'Return to registration' : 'Return to sign in';
    }
    backTo(params.get('flow'));
    if (Object.hasOwn(knownResult, params.get('result'))) {
      status.textContent = knownResult[params.get('result')];
      return;
    }
    try {
      const state = await request('/pending');
      backTo(state.intent);
      back.addEventListener('click', async event => {
        event.preventDefault();
        if (back.getAttribute('aria-busy') === 'true') return;
        back.setAttribute('aria-busy', 'true');
        try { await request('/cancel', {}); } catch { /* The unused flow also expires. */ }
        window.location.replace(back.href);
      });
      if (state.intent !== 'link') return redirect(await request('/finish', {}));
      status.textContent = `Connect ${state.email} to your signed-in Voxel Veda account?`;
      confirm.hidden = false;
      confirm.addEventListener('click', async () => {
        if (confirm.disabled) return;
        setBusy(confirm, true);
        status.textContent = 'Connecting…';
        try { redirect(await request('/finish', { confirm_link: true })); }
        catch (error) { status.textContent = error.message; setBusy(confirm, false); }
      });
    } catch (error) { status.textContent = error.message; }
  }

  const entry = document.querySelector('[data-google-entry]');
  const connection = document.querySelector('[data-google-connection]');
  const continuation = document.querySelector('[data-google-continuation]');
  if (entry) prepareEntry(entry).catch(() => {});
  if (connection) prepareConnection(connection).catch(() => {});
  if (continuation) prepareContinuation(continuation);
})();
