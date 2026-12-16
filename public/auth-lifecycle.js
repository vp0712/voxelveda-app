(function () {
  const status = document.getElementById('status');
  function setStatus(message, tone = 'error') {
    status.textContent = message;
    status.style.color = { error: 'var(--danger)', progress: 'var(--primary)', success: 'var(--success)' }[tone];
  }

  function handleForm(id, progress, recoveryHint, request) {
    const form = document.getElementById(id);
    if (!form) return;
    const button = form.querySelector('button[type="submit"]');
    const label = button.textContent;
    let busy = false;
    let completed = false;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy || completed) return;
      const submission = request(form);
      if (!submission) return;
      busy = true;
      button.disabled = true;
      button.textContent = progress;
      form.setAttribute('aria-busy', 'true');
      setStatus(progress, 'progress');
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(submission.url, {
          method: 'POST', credentials: 'same-origin', signal: controller.signal,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(submission.body)
        });
        const data = await response.json().catch(error => {
          if (controller.signal.aborted) throw error;
          return null;
        });
        if (!response.ok) {
          setStatus(data?.message || 'Unable to complete the request. Try again.');
          return;
        }
        if (typeof data?.message !== 'string' || !data.message.trim()) {
          setStatus(`The response could not be confirmed. ${recoveryHint}`);
          return;
        }
        setStatus(data.message, 'success');
        if (submission.redirect) {
          completed = true;
          try { history.replaceState({}, document.title, location.pathname); } catch {}
          setTimeout(() => location.replace('/login?message=' + encodeURIComponent('Password updated. Please sign in.')), 1200);
        }
      } catch {
        setStatus(controller.signal.aborted ? `The request timed out. ${recoveryHint}` : 'Connection interrupted. Check your connection and try again.');
      } finally {
        clearTimeout(timeout);
        busy = false;
        form.removeAttribute('aria-busy');
        button.textContent = completed ? 'Password updated' : label;
        button.disabled = completed;
      }
    });
  }

  handleForm('recoveryForm', 'Sending reset request…', 'Check your inbox or try again.', () => ({
    url: '/api/auth/password-reset/request',
    body: { email: document.getElementById('recoveryEmail').value.trim() }
  }));

  handleForm('passwordTokenForm', 'Saving password…', 'Try signing in with your new password before retrying.', form => {
    const password = document.getElementById('newPassword').value;
    if (password !== document.getElementById('confirmPassword').value) {
      setStatus('Passwords do not match.');
      return null;
    }
    const token = new URLSearchParams(location.hash.replace(/^#/, '')).get('token');
    if (!token) {
      setStatus('This link is missing its verification token. Open your latest email link.');
      return null;
    }
    return {
      url: form.dataset.type === 'invite' ? '/api/auth/invitation/accept' : '/api/auth/password-reset/complete',
      body: { token, password }, redirect: true
    };
  });
})();
