(function () {
  const params = new URLSearchParams(window.location.search);
  const cookieHandoff = params.get('handoff') === 'cookie';
  const legacyValue = key => {
    try { return sessionStorage.getItem(key) || ''; } catch { return ''; }
  };
  const challenge = cookieHandoff ? '' : legacyValue('vv_mfa_challenge');
  const setup = (params.get('setup') ?? legacyValue('vv_mfa_setup')) === '1';
  const hasHandoff = Boolean(challenge || cookieHandoff || params.has('setup'));
  const status = document.getElementById('status');
  const form = document.getElementById('mfaForm');
  const verifyButton = document.getElementById('mfaVerify');
  const setupRetry = document.getElementById('mfaSetupRetry');
  const setStatus = (message, ok = false) => {
    status.textContent = message;
    status.style.color = ok ? 'var(--success)' : 'var(--danger)';
  };

  function destination() {
    const requested = params.get('returnTo') ?? legacyValue('vv_mfa_return_to');
    if (!requested.startsWith('/') || requested.startsWith('//') || requested.includes('\\') || /[\u0000-\u001f\u007f]/.test(requested)) return '/dashboard';
    const path = requested.split(/[?#]/, 1)[0];
    const allowed = [
      '/dashboard', '/security', '/profile', '/admin', '/client', '/account', '/quality', '/shop-floor', '/whatsapp-crm',
      '/attendance-terminal', '/a', '/attendance/scan', '/attendance/link-phone', '/invoice/view', '/document/view', '/employee-id',
      '/careers-admin', '/rfqs', '/quotations', '/invoices', '/customers', '/suppliers', '/procurement',
      '/stock', '/inventory', '/raw-material', '/packaging', '/expenses', '/workforce', '/timesheets',
      '/roster', '/staff', '/compliance', '/forms', '/settings', '/meetings', '/tasks', '/trash', '/approvals'
    ];
    return allowed.includes(path) || /^\/portal\/(staff|manager|supervisor|hr|production|sales)$/.test(path) ? requested : '/dashboard';
  }

  function clearChallenge() {
    try {
      for (const key of ['vv_mfa_challenge', 'vv_mfa_setup', 'vv_mfa_return_to']) sessionStorage.removeItem(key);
    } catch { /* The server closes the handoff. */ }
  }

  async function request(endpoint, body) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(endpoint, {
        signal: controller.signal, method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...window.VVDeviceNotices?.headers?.() },
        body: JSON.stringify({ ...body, ...(challenge ? { challenge_token: challenge } : {}) })
      });
      return { response, data: await response.json().catch(() => ({})) };
    } finally { clearTimeout(timeout); }
  }

  async function beginSetup() {
    document.getElementById('title').textContent = 'Set up multi-factor authentication';
    setupRetry.hidden = true;
    verifyButton.disabled = true;
    setStatus('Preparing authenticator setup…', true);
    try {
      const { response, data } = await request('/api/auth/mfa/setup/start');
      if (!response.ok || !data.qr_code || !data.manual_key) {
        setupRetry.hidden = response.status < 429;
        return setStatus(data.message || 'MFA setup could not start. Sign in again or retry.');
      }
      document.getElementById('qrCode').src = data.qr_code;
      document.getElementById('manualKey').value = data.manual_key;
      document.getElementById('setupPanel').hidden = false;
      verifyButton.disabled = false;
      setStatus('');
    } catch {
      setupRetry.hidden = false;
      setStatus('Unable to load authenticator setup. Check your connection and retry.');
    }
  }

  let verificationBusy = false;
  let verifiedTarget;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!hasHandoff || verificationBusy || verifyButton.disabled) return;
    verificationBusy = true;
    verifyButton.disabled = true;
    verifyButton.setAttribute('aria-busy', 'true');
    setStatus('Verifying…', true);
    try {
      const endpoint = setup ? '/api/auth/mfa/setup/confirm' : '/api/auth/mfa/verify';
      const { response, data } = await request(endpoint, { code: document.getElementById('mfaCode').value });
      if (!response.ok || !data.user) return setStatus(data.message || 'Verification failed.');
      verifiedTarget = data.requires_password_change ? '/security?password_change=required' : destination();
      clearChallenge();
      if (data.recovery_codes?.length) {
        form.hidden = true;
        document.getElementById('setupPanel').hidden = true;
        document.getElementById('recoveryCodes').textContent = data.recovery_codes.join('\n');
        document.getElementById('recoveryPanel').hidden = false;
        document.getElementById('recoveryCodes').focus();
        setStatus('MFA is enabled. Save the recovery codes before continuing.', true);
        return;
      }
      window.location.replace(verifiedTarget);
    } catch {
      setStatus('Verification could not be confirmed. Check your connection or return to sign in.');
    } finally {
      verificationBusy = false;
      verifyButton.disabled = Boolean(verifiedTarget);
      verifyButton.removeAttribute('aria-busy');
    }
  });

  setupRetry?.addEventListener('click', beginSetup);
  document.getElementById('copyCodes').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById('recoveryCodes').textContent);
      setStatus('Recovery codes copied.', true);
    } catch { setStatus('Clipboard access is unavailable. Select and copy the recovery codes manually.'); }
  });
  document.getElementById('continueLogin').addEventListener('click', () => {
    if (verifiedTarget) window.location.replace(verifiedTarget);
  });
  if (!hasHandoff) {
    form.hidden = true;
    setStatus('Your verification session is missing or expired. Sign in again.');
  } else if (setup) void beginSetup();
  else verifyButton.disabled = false;
})();
