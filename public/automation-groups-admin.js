(() => {
  'use strict';

  const endpoint = '/api/settings/automation-groups';
  const access = {
    quotation_stock: 'Stock and RFQ access',
    payment_reminders: 'Finance access'
  };

  async function request(path = '', body) {
    const response = await fetch(endpoint + path, {
      method: body ? 'POST' : 'GET', headers: authHeaders(), credentials: 'same-origin', cache: 'no-store',
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await safeJson(response);
    if (!response.ok) throw new Error(data.message || 'Alert groups are unavailable. Retry.');
    return data;
  }

  async function open(button) {
    const key = button.dataset.automationGroup;
    button.disabled = true;
    try {
      const { groups } = await request();
      const group = groups.find(row => row.key === key);
      if (!group) throw new Error('Alert group not found.');
      const members = new Set(group.member_ids);
      const list = group.eligible_staff.map(staff => `
        <label class="access-check">
          <input type="checkbox" value="${Number(staff.id)}" data-group-member ${members.has(staff.id) ? 'checked' : ''}>
          <span>${escapeHtml(staff.name || staff.email)}${staff.name && staff.email ? ` · ${escapeHtml(staff.email)}` : ''}</span>
        </label>`).join('');
      const unavailableCount = group.member_ids.filter(id => !group.eligible_staff.some(staff => staff.id === id)).length;
      showDialog(`${group.label} group`, `
        <fieldset>
          <legend>Staff members</legend>
          <p>${access[key]} is required to receive these alerts.</p>
          <div class="access-grid">${list || '<p>No active staff members have the required access.</p>'}</div>
          ${unavailableCount ? '<p class="status-note">Saving removes memberships whose staff no longer have access.</p>' : ''}
        </fieldset>
        <label class="form-field"><span>Reason for changing group access</span><textarea id="automationGroupReason" rows="2" required maxlength="500"></textarea></label>`,
      async () => {
        const dialog = document.getElementById('dialogBody');
        const reason = dialog.querySelector('#automationGroupReason').value.trim();
        if (!reason) throw new Error('Enter a reason for changing access.');
        const member_ids = [...dialog.querySelectorAll('[data-group-member]:checked')].map(input => Number(input.value));
        await request(`/${encodeURIComponent(key)}`, { member_ids, expected_member_ids: group.member_ids, reason });
        window.VoxelDialog?.markCommitted();
        hideDialog();
        showToast('Alert group saved.', { kind: 'success' });
      }, 'Save');
    } catch (error) {
      showToast(error.message || 'Alert groups are unavailable. Retry.', { kind: 'error' });
    } finally {
      button.disabled = false;
    }
  }

  for (const button of document.querySelectorAll('[data-automation-group]')) {
    button.addEventListener('click', () => { void open(button); });
  }
})();
