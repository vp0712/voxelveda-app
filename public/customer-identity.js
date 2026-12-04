(() => {
  'use strict';

  const section = document.getElementById('customerEmailVerification');
  if (!section) return;
  const status = document.getElementById('customerEmailStatus');
  const controls = document.getElementById('customerEmailControls');
  const sendButton = document.getElementById('requestCustomerEmailCode');
  const form = document.getElementById('customerEmailCodeForm');
  const input = document.getElementById('customerEmailCode');
  const buttons = controls.querySelectorAll('button');
  let busy = false;

  async function request(path = '', payload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/api/auth/customer-email' + path, {
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        ...(payload && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Customer email verification failed.');
      return data;
    } finally { clearTimeout(timeout); }
  }

  async function refresh() {
    const result = await request();
    if (!result.customer_account) return;
    section.hidden = false;
    controls.hidden = result.email_verified;
    status.textContent = result.customer_id ? 'Your verified email is linked to a customer record.' : result.email_verified
      ? 'Email verified. Ask your administrator to link your customer record.' : 'Verify your email before requesting access to invoices or RFQs.';
  }

  async function submit(path, payload) {
    if (busy) return;
    busy = true;
    buttons.forEach(button => { button.disabled = true; });
    section.setAttribute('aria-busy', 'true');
    status.textContent = path === '/request' ? 'Sending code…' : 'Verifying code…';
    try {
      const result = await request(path, payload);
      status.textContent = result.message;
      if (path === '/request') input.focus();
      else { input.value = ''; await refresh(); }
    } catch (error) {
      status.textContent = error.name === 'AbortError' ? 'The request timed out. Check your inbox or refresh this page before retrying.' : error.message;
    } finally {
      busy = false;
      buttons.forEach(button => { button.disabled = false; });
      section.setAttribute('aria-busy', 'false');
    }
  }

  sendButton.addEventListener('click', () => submit('/request', {}));
  form.addEventListener('submit', event => { event.preventDefault(); submit('/verify', { code: input.value.trim() }); });
  refresh().catch(() => {});
})();
