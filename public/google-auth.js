/* Google Identity Services verifies identity; the server remains authoritative
   for account ownership, roles, sessions, registration and MFA. */
(() => {
  'use strict';
  const SDK_URL = 'https://accounts.google.com/gsi/client';
  let providerRequest, sdkRequest;

  async function request(url, options = {}) {
    const controller = new AbortController();
    // Account-security requests may include an interactive MFA step-up. Do not
    // let time spent in that dialog consume the network timeout.
    let remaining = 20000, previous = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const stepUp = document.getElementById('stepUpDialog');
      if (!stepUp || stepUp.hidden) remaining -= now - previous;
      previous = now;
      if (remaining <= 0) controller.abort();
    }, 250);
    try {
      const response = await window.fetch(url, {
        credentials: 'same-origin', cache: 'no-store', ...options, signal: controller.signal,
        headers: { ...(options.method ? { 'Content-Type': 'application/json' } : {}), ...options.headers }
      });
      const json = String(response.headers.get('content-type') || '').toLowerCase().includes('application/json');
      const data = json ? await response.json().catch(() => null) : null;
      if (!response.ok) throw Object.assign(new Error(data?.message || 'Google sign-in is unavailable. Please try again.'), {
        status: response.status, code: data?.code, uncertain: Boolean(options.method) && response.status >= 500
      });
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Object.assign(new Error('The Google sign-in response could not be verified.'), { uncertain: Boolean(options.method) });
      return data;
    } catch (error) {
      if (error.name === 'AbortError' || error instanceof TypeError) {
        throw Object.assign(new Error(options.method
          ? 'The result could not be confirmed. Check your account before trying again.'
          : 'Google sign-in could not be checked. Check your connection and retry.'), { uncertain: Boolean(options.method) });
      }
      throw error;
    } finally { clearInterval(timer); }
  }

  function providers(refresh = false) {
    if (!providerRequest || refresh) {
      providerRequest = request('/api/auth/providers').then(data => {
        if (typeof data.registration_enabled !== 'boolean' || typeof data.google?.enabled !== 'boolean' || typeof data.google?.registration_enabled !== 'boolean') {
          throw new Error('Sign-in availability could not be verified. Please retry.');
        }
        document.dispatchEvent(new CustomEvent('vv:auth-providers', { detail: data }));
        return data;
      }).catch(error => { providerRequest = null; throw error; });
    }
    return providerRequest;
  }

  function embeddedBrowser() {
    try {
      if (window.Capacitor?.isNativePlatform?.()) return true;
    } catch { return true; }
    return /;\s*wv\)|\bWebView\b|VoxelVeda(?:Android|App)/i.test(navigator.userAgent || '');
  }

  function loadSdk() {
    if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
    if (sdkRequest) return sdkRequest;
    sdkRequest = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timer = setTimeout(() => finish(new Error('Google could not load. Use your email and password, or retry.')), 12000);
      function finish(error) {
        clearTimeout(timer); script.onload = null; script.onerror = null;
        if (error) { script.remove(); sdkRequest = null; reject(error); }
        else resolve(window.google.accounts.id);
      }
      script.src = SDK_URL; script.async = true; script.defer = true;
      script.onload = () => window.google?.accounts?.id
        ? finish() : finish(new Error('Google sign-in did not load correctly. Please retry.'));
      script.onerror = () => finish(new Error('Google could not load. Use your email and password, or retry.'));
      document.head.appendChild(script);
    });
    return sdkRequest;
  }

  async function completeAuthentication(data) {
    if (typeof window.completeLogin === 'function') return window.completeLogin(data);
    if (data.mfa_required) {
      if (!data.challenge_token) throw new Error('Security verification could not start. Please sign in again.');
      try {
        sessionStorage.setItem('vv_mfa_challenge', data.challenge_token);
        sessionStorage.setItem('vv_mfa_setup', data.mfa_setup_required ? '1' : '0');
        sessionStorage.setItem('vv_mfa_return_to', new URLSearchParams(location.search).get('returnTo') || '');
      } catch { throw new Error('Allow browser session storage to complete security verification, then sign in again.'); }
      location.assign('/mfa?setup=' + (data.mfa_setup_required ? '1' : '0'));
      return;
    }
    if (!data.user?.id || !data.user?.role) throw new Error('Your sign-in could not be confirmed. Please return to sign in.');
    // This cache is optional. The HttpOnly server session authenticates requests.
    try {
      localStorage.removeItem('token');
      localStorage.setItem('user', JSON.stringify(data.user));
      localStorage.setItem('role', String(data.user.role).toLowerCase());
    } catch {}
    location.assign(data.requires_password_change ? '/security?password_change=required' : '/dashboard');
  }

  function mount(section) {
    const intent = section.dataset.googleAuth;
    if (!['login', 'signup', 'link'].includes(intent)) return;
    const status = section.querySelector('[data-google-status]');
    const host = section.querySelector('[data-google-button]');
    const retry = section.querySelector('[data-google-retry]');
    const privacy = intent === 'signup' ? document.getElementById('privacyAccepted') : null;
    const password = section.querySelector('[data-google-password]');
    const passwordWrap = section.querySelector('[data-google-password-wrap]');
    const linkedLabel = section.querySelector('[data-google-linked]');
    const disconnect = section.querySelector('[data-google-disconnect]');
    let config, linked = false, busy = false, otherBusy = false, generation = 0;
    let preparing = false, prepareAgain = false, unlinkUncertain = false;
    let renewTimer, resizeTimer, nonceExpires = 0, popupStarted = 0, stopped = false, renderedWidth = 0;
    const accountIdentity = () => { try { return String(JSON.parse(localStorage.getItem('user') || 'null')?.id || ''); } catch { return ''; } };
    let displayedAccount = accountIdentity();

    function message(text, tone = 'info') {
      status.textContent = text;
      status.dataset.tone = tone;
      status.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    }
    function waitingForProof() {
      return intent === 'signup' ? !privacy?.checked : intent === 'link' && !password?.value;
    }
    function setBusy(value) {
      busy = value;
      section.setAttribute('aria-busy', String(value));
      host.setAttribute('aria-busy', String(value || otherBusy));
      host.inert = value || otherBusy;
      retry.disabled = value;
      if (disconnect) disconnect.disabled = value || unlinkUncertain;
      if (privacy) privacy.disabled = value;
      if (password) password.disabled = value;
      if (intent !== 'link') document.dispatchEvent(new CustomEvent('vv:auth-busy', { detail: { method: 'google', busy: value } }));
    }
    function resetButton() {
      generation += 1;
      clearTimeout(renewTimer);
      host.replaceChildren();
      host.style.display = '';
      renderedWidth = 0;
      nonceExpires = 0;
      popupStarted = 0;
    }
    function showBrowserMessage() {
      message('For Google sign-in, open app.voxelveda.com in Safari or Chrome. Use your email and password in this app.');
    }
    async function submitCredential(response, ticket) {
      if (stopped || ticket !== generation || busy || otherBusy) return;
      if (waitingForProof()) {
        message(intent === 'signup' ? 'Accept the privacy policy before continuing with Google.' : 'Enter your current Voxel Veda password first.', 'error');
        (privacy || password)?.focus();
        return;
      }
      if (typeof response?.credential !== 'string' || !response.credential) {
        message('Google did not return a sign-in result. Please retry.', 'error');
        retry.hidden = false;
        return;
      }
      clearTimeout(renewTimer);
      setBusy(true);
      message(intent === 'link' ? 'Connecting your Google account…' : 'Checking your Google sign-in…');
      try {
        const data = await request('/api/auth/google/credential', {
          method: 'POST',
          headers: { ...window.VVDeviceNotices?.headers?.() },
          body: JSON.stringify({ credential: response.credential, intent,
            ...(intent === 'signup' ? { confirm_privacy: true } : {}),
            ...(intent === 'link' ? { current_password: password.value } : {}) })
        });
        if (stopped || ticket !== generation) return;
        if (intent === 'link') {
          if (data.linked !== true) throw new Error('The Google connection could not be confirmed. Refresh its status.');
          password.value = '';
          setBusy(false);
          await refresh();
          if (!stopped) message('Google is connected. Your current access and MFA settings are unchanged.', 'success');
        } else await completeAuthentication(data);
      } catch (error) {
        if (stopped || ticket !== generation) return;
        resetButton();
        message(error.message, 'error');
        retry.hidden = false;
      } finally {
        if (password) { password.value = ''; passwordPresent = false; }
        if (!stopped) setBusy(false);
      }
    }
    async function prepare() {
      // Serialise nonce requests: an older response must not overwrite the
      // cookie after a newer consent/password state rendered another button.
      if (preparing) { prepareAgain = true; resetButton(); return; }
      if (stopped || busy || linked || !config?.google?.enabled || (intent === 'signup' && !config.google.registration_enabled)) return;
      if (embeddedBrowser()) { resetButton(); showBrowserMessage(); return; }
      if (waitingForProof()) {
        resetButton();
        message(intent === 'signup' ? 'Accept the privacy policy to continue with Google.' : 'Enter your current Voxel Veda password to connect Google.');
        return;
      }
      resetButton();
      preparing = true;
      const ticket = generation;
      retry.hidden = true;
      message('Preparing Google sign-in…');
      try {
        const api = await loadSdk();
        if (stopped || ticket !== generation || waitingForProof()) return;
        const challenge = await request('/api/auth/google/challenge', { method: 'POST', body: JSON.stringify({ intent }) });
        if (stopped || ticket !== generation || waitingForProof()) return;
        if (typeof challenge.nonce !== 'string' || !challenge.nonce || !Number.isFinite(challenge.expires_in) || challenge.expires_in <= 0) {
          throw new Error('Google sign-in could not be prepared. Please retry.');
        }
        nonceExpires = Date.now() + challenge.expires_in * 1000;
        api.initialize({ client_id: config.google.client_id, nonce: challenge.nonce,
          callback: response => submitCredential(response, ticket), auto_select: false,
          cancel_on_tap_outside: true, ux_mode: 'popup' });
        // Measure the actual content box, excluding security-card padding.
        host.style.display = 'flex';
        const width = Math.max(200, Math.min(400, Math.floor(host.getBoundingClientRect().width)));
        renderedWidth = width;
        api.renderButton(host, { type: 'standard', theme: 'outline', size: 'large', shape: 'rectangular',
          text: intent === 'signup' ? 'signup_with' : 'continue_with', width,
          click_listener: () => {
            popupStarted = Date.now();
            message('Choose your Google account in the opened window. If you close it, use Retry to start again.');
            retry.hidden = false;
          } });
        message(intent === 'link' ? 'Choose the Google account with the same email as your Voxel Veda account.' : '');
        renewTimer = setTimeout(() => {
          // Never replace a nonce while a Google chooser may still be using it.
          // An expired chooser is rejected server-side and gets an explicit retry.
          if (!stopped && !busy && !document.hidden && !popupStarted) prepare();
        }, Math.max(1000, (challenge.expires_in - 30) * 1000));
      } catch (error) {
        if (stopped || ticket !== generation) return;
        message(error.message, 'error');
        retry.hidden = false;
      } finally {
        preparing = false;
        if (prepareAgain) { prepareAgain = false; if (!stopped) prepare(); }
      }
    }
    async function refresh(force = false) {
      if (stopped || busy) return;
      resetButton();
      const ticket = generation;
      retry.hidden = true;
      message('Checking Google sign-in availability…');
      try {
        const results = await Promise.all([providers(force), intent === 'link' ? request('/api/auth/google/link') : null]);
        if (stopped || ticket !== generation) return;
        config = results[0];
        if (intent === 'link') {
          const state = results[1];
          if (typeof state?.linked !== 'boolean') throw new Error('The Google connection status could not be verified.');
          linked = state.linked;
          unlinkUncertain = false;
          disconnect.disabled = false;
          passwordWrap.hidden = !linked && (!config.google.enabled || embeddedBrowser());
          linkedLabel.hidden = !linked;
          linkedLabel.textContent = linked ? 'Connected' + (state.email ? ': ' + state.email : '') : '';
          disconnect.hidden = !linked;
          if (linked) { message('You can use Google to sign in. Your Voxel Veda password is required to disconnect it.'); return; }
        }
        if (intent === 'signup' && !config.google.registration_enabled) {
          message(config.registration_enabled
            ? 'Google sign-up is unavailable. Create your account with email below.'
            : 'Customer registration is currently closed. Contact Voxel Veda for an invitation.');
          return;
        }
        if (!config.google.enabled || typeof config.google.client_id !== 'string' || !config.google.client_id) {
          message(intent === 'signup' && !config.registration_enabled
            ? 'Google account creation is temporarily unavailable. Please try again later or contact Voxel Veda.'
            : 'Google sign-in is not available right now. Use your email and password.');
          return;
        }
        await prepare();
      } catch (error) {
        if (stopped || ticket !== generation) return;
        message(error.message, 'error');
        retry.hidden = false;
      }
    }
    async function disconnectGoogle() {
      if (busy || !linked || stopped || unlinkUncertain) return;
      if (!password.value) { message('Enter your current Voxel Veda password to disconnect Google.', 'error'); password.focus(); return; }
      const ticket = generation;
      setBusy(true);
      message('Disconnecting Google…');
      try {
        const data = await request('/api/auth/google/link', { method: 'DELETE', body: JSON.stringify({ current_password: password.value }) });
        if (stopped || ticket !== generation) return;
        if (data.linked !== false) throw Object.assign(new Error('Disconnection could not be confirmed. Refresh Google status before retrying.'), { uncertain: true });
        password.value = '';
        linked = false;
        setBusy(false);
        await refresh();
        if (!stopped) message('Google is disconnected. You can still sign in with your password.', 'success');
      } catch (error) {
        if (stopped || ticket !== generation) return;
        unlinkUncertain = Boolean(error.uncertain);
        message(error.message, 'error');
        retry.hidden = false;
      } finally { password.value = ''; passwordPresent = false; if (!stopped) setBusy(false); }
    }
    retry.addEventListener('click', () => refresh(true));
    privacy?.addEventListener('change', () => { if (!busy) prepare(); });
    let passwordPresent = false;
    password?.addEventListener('input', () => {
      const present = Boolean(password.value);
      if (present !== passwordPresent && !busy && !linked) prepare();
      passwordPresent = present;
    });
    disconnect?.addEventListener('click', disconnectGoogle);
    document.addEventListener('vv:auth-busy', event => {
      if (event.detail?.method === 'google') return;
      otherBusy = Boolean(event.detail?.busy);
      host.inert = busy || otherBusy;
      host.setAttribute('aria-busy', String(busy || otherBusy));
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && nonceExpires && Date.now() >= nonceExpires && !busy && !popupStarted) prepare();
    });
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const width = Math.max(200, Math.min(400, Math.floor(host.getBoundingClientRect().width)));
        if (!stopped && !busy && !popupStarted && renderedWidth && width !== renderedWidth) prepare();
      }, 150);
    });
    window.addEventListener('pagehide', () => { stopped = true; clearTimeout(resizeTimer); resetButton(); if (password) password.value = ''; });
    window.addEventListener('pageshow', event => { if (event.persisted) { stopped = false; displayedAccount = accountIdentity(); refresh(true); } });
    window.addEventListener('storage', event => {
      if (intent === 'link' && ['user', 'role'].includes(event.key)) {
        const currentAccount = accountIdentity();
        if (currentAccount === displayedAccount) return;
        displayedAccount = currentAccount;
        resetButton();
        if (password) password.value = '';
        linked = false;
        linkedLabel.hidden = true;
        disconnect.hidden = true;
        passwordWrap.hidden = true;
        message('The signed-in account changed. Refresh this page before managing Google sign-in.');
        stopped = true;
      }
    });
    refresh();
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('[data-google-auth]').forEach(mount);
  });
})();
