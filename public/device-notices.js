/* Separately enrolled release, AI Team and signed-in attendance device alerts. */
(() => {
  'use strict';
  const api = '/api/device-notices';
  const keyName = 'vv.noticeInstallation.v1';
  const landing = { release: '/updates', team: '/dashboard?team_activity=1', attendance: '/dashboard?attendance_alert=1', inventory: '/dashboard?inventory_alert=1' };
  const native = () => window.VVNativeDevicePush;
  let device, configuration, platform, busy = false;
  let loggedIn = false;
  let attendance = { loaded: false, enabled: false, eligible: false, lastDelivery: null, error: '' };
  let inventory = { loaded: false, enabled: false, eligible: false, error: '' };
  let settings;
  let initialized = false;

  function base64Url(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function currentKey(create = false) {
    try {
      const existing = JSON.parse(localStorage.getItem(keyName) || 'null');
      if (existing && /^[a-f0-9-]{36}$/.test(existing.id) && /^[\w-]{43}$/.test(existing.key)) return existing;
      if (!create) return null;
      const next = { id: crypto.randomUUID(), key: base64Url(crypto.getRandomValues(new Uint8Array(32))) };
      localStorage.setItem(keyName, JSON.stringify(next));
      return next;
    } catch { return null; }
  }
  function headers(create = false) {
    const key = currentKey(create);
    return key ? { 'X-VV-Installation': key.id, 'X-VV-Installation-Key': key.key } : {};
  }
  async function call(path, method = 'GET', body, create = false) {
    const response = await fetch(api + path, { method, credentials: 'same-origin', cache: 'no-store',
      headers: { ...headers(create), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body) });
    if (response.ok) return response.json();
    const error = new Error('The update settings could not be saved. Please try again.');
    error.status = response.status;
    throw error;
  }
  async function getPlatform() {
    const info = await native()?.info?.().catch(() => null);
    if (info && ['ios', 'android'].includes(info.platform)) {
      const version = info.platform === 'android' ? info.build : info.version;
      return { name: info.platform, version: version == null ? null : String(version), native: true, pushConfigured: info.pushConfigured,
        foregroundInventorySystemNotice: info.platform === 'ios' && Array.isArray(info.foregroundSystemNoticeKinds) && info.foregroundSystemNoticeKinds.includes('inventory') };
    }
    const shell = window.Capacitor?.isNativePlatform?.() || /VoxelVeda(?:Android|App)/i.test(navigator.userAgent);
    return { name: 'web', native: false, oldShell: Boolean(shell) };
  }
  function permissionState() {
    if (platform.native) return native().permission();
    return Promise.resolve(window.Notification?.permission || 'unsupported');
  }
  function webAvailable() {
    return Boolean(!platform.oldShell && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
  }
  async function registration() {
    return navigator.serviceWorker.register('/service-worker.js', { scope: '/', updateViaCache: 'none' });
  }
  function publicKey(value) {
    const text = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
    return Uint8Array.from(atob(text), char => char.charCodeAt(0));
  }
  async function makeDestination({ request, refresh = false }) {
    if (platform.native) {
      if (!platform.pushConfigured) return null;
      const permission = request ? await native().request() : await native().permission();
      if (permission !== 'granted') return null;
      const result = await native().register();
      return { token: result.token };
    }
    if (!webAvailable()) return null;
    const permission = request ? await Notification.requestPermission() : Notification.permission;
    if (permission !== 'granted') return null;
    await registration();
    const active = await navigator.serviceWorker.ready;
    let subscription = await active.pushManager.getSubscription();
    if (!subscription && (request || refresh)) subscription = await active.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: publicKey(configuration.vapid_public_key)
    });
    return subscription?.toJSON() || null;
  }
  async function syncWebWorker(destination) {
    if (platform.name === 'web' && webAvailable()) {
      const worker = (await navigator.serviceWorker.getRegistration('/'))?.active;
      worker?.postMessage({ type: 'vv-push-settings', settings: destination ? { headers: headers(), endpoint: destination.endpoint,
        vapid: configuration.vapid_public_key } : null });
    }
  }
  async function save(destination, optedIn) {
    const eligible = device?.eligible;
    device = await call('/installation', 'PUT', { platform: platform.name, installed_version: platform.version,
      destination, release_opt_in: optedIn }, true);
    device.eligible = eligible;
    await syncWebWorker(destination);
  }
  async function refreshDestination(destination) {
    const eligible = device.eligible;
    try {
      device = await call('/installation/destination', 'PATCH', { platform: platform.name, installed_version: platform.version,
        revision: device.destination_revision, destination });
      await syncWebWorker(destination);
    } catch (error) {
      if (error.status !== 409) throw error;
      device = await call('/installation');
    }
    device.eligible = eligible;
  }
  function acceptAttendance(value) {
    const last = value?.last_delivery;
    attendance = { loaded: true, enabled: value?.enabled === true, eligible: value?.eligible === true,
      lastDelivery: last && typeof last === 'object' ? {
        status: ['queued','sending','accepted','failed','uncertain','skipped'].includes(last.status) ? last.status : 'unknown',
        reason: ['credentials','registration','provider'].includes(last.reason) ? last.reason : null
      } : null, error: '' };
  }
  async function refreshAttendance() {
    if (!loggedIn || !platform.native) {
      attendance = { loaded: false, enabled: false, eligible: false, lastDelivery: null, error: '' };
      return;
    }
    try { acceptAttendance(await call('/installation/attendance')); }
    catch (error) {
      attendance = { loaded: false, enabled: false, eligible: false, lastDelivery: null, error: error.status === 401 || error.status === 403
        ? 'Sign in with your authorised account to manage attendance alerts.'
        : 'Could not check attendance alerts. Retry before changing this device.' };
    }
  }
  async function reloadInstallation() {
    const eligible = device?.eligible;
    device = { ...await call('/installation'), eligible };
  }
  function acceptInventory(value) {
    const count = value?.low_stock;
    const lowStock = count && [count.batches, count.raw_materials, count.packaging].every(value => Number.isSafeInteger(value) && value >= 0)
      ? count : null;
    inventory = { loaded: true, enabled: value?.enabled === true, eligible: value?.eligible === true,
      lastDelivery: value?.last_delivery?.status, lowStock, error: '' };
  }
  async function refreshInventory() {
    if (!loggedIn || !Object.hasOwn(configuration || {}, 'inventory_push_available')) {
      inventory = { loaded: false, enabled: false, eligible: false, error: '' };
      return;
    }
    try { acceptInventory(await call('/installation/inventory')); }
    catch (error) {
      inventory = { loaded: false, enabled: false, eligible: false, error: error.status === 401 || error.status === 403
        ? '' : 'Could not check inventory alerts. Retry before changing this device.' };
    }
  }
  async function enrollAttendance() {
    const destination = await makeDestination({ request: true });
    if (!destination) throw new Error('Allow notifications on this device to enable attendance alerts.');
    // Saving the destination does not enrol release or AI Team alerts.
    await save(destination, undefined);
    acceptAttendance(await call('/installation/attendance', 'PUT', { enabled: true }));
    if (!attendance.enabled) throw new Error('Attendance alerts were not enabled. Please try again.');
    await reloadInstallation();
    await refreshAttendance();
    if (attendance.error) throw new Error(attendance.error);
  }
  function deliveryMessage() {
    const last = attendance.lastDelivery;
    if (!last) return attendance.enabled ? 'No attendance alert has been attempted for this account on this device yet.' : '';
    if (last.status === 'accepted') return platform.name === 'ios'
      ? 'Apple accepted the latest attendance alert. Receipt on this iPhone is not confirmed. If it did not appear, check Voxel Veda Lock Screen notifications in iPhone Settings.'
      : 'Google accepted the latest attendance alert. Receipt on this phone is not confirmed. If it did not appear, check Voxel Veda notification settings.';
    if (last.status === 'uncertain') return 'The latest attendance alert has an unconfirmed delivery result. It is held for review to avoid a duplicate.';
    if (last.status === 'queued') return 'The latest attendance alert is queued. Sending and receipt are not yet confirmed.';
    if (last.status === 'sending') return 'The latest attendance alert is being sent. Provider acceptance and receipt are not yet confirmed.';
    if (last.reason === 'credentials') return 'The latest attendance alert could not be sent because company push configuration needs repair. Contact an administrator; turning alerts off and on will not fix this.';
    if (last.reason === 'registration') return 'The latest attendance alert could not reach this phone because its notification registration is no longer valid. Reconnect attendance notifications while signed in on this phone.';
    if (last.status === 'skipped') return 'The latest attendance alert was not sent because its delivery requirements changed. Refresh the status and check this signed-in device connection.';
    if (last.status === 'failed') return last.reason === 'provider'
      ? 'The push provider did not accept the latest attendance alert. Refresh the status or contact an administrator.'
      : 'The latest attendance alert failed to send. Refresh the status or contact an administrator.';
    return 'The latest attendance delivery status is unavailable. Refresh the status or contact an administrator.';
  }
  function inventoryDeliveryMessage() {
    if (!inventory.enabled) return '';
    const messages = {
      missed: 'The latest inventory push missed its 10-minute delivery window. The alert is still available in Production inventory.',
      skipped: 'The latest inventory push was skipped because its delivery requirements changed. The alert is still available in Production inventory.',
      queued: 'The latest inventory push is waiting to be sent.',
      sending: 'The latest inventory push is being sent.',
      accepted: 'The push provider accepted the latest inventory alert. Receipt on this device is unconfirmed.',
      failed: 'The latest inventory push could not be sent. The alert is still available in Production inventory.',
      uncertain: 'The latest inventory push result is unconfirmed. Automatic resend is paused to avoid a duplicate.'
    };
    if (!inventory.lastDelivery) return 'No inventory alerts recorded since this device was connected.';
    return Object.hasOwn(messages, inventory.lastDelivery) ? messages[inventory.lastDelivery] : '';
  }
  async function unsubscribeWhenUnused() {
    if (device.registered || device.release_opt_in || device.team_linked || attendance.enabled || inventory.enabled) return;
    try {
      if (platform.native) await native()?.unregister?.();
      else if (webAvailable()) {
        await syncWebWorker(null);
        const active = await navigator.serviceWorker.getRegistration('/');
        await (await active?.pushManager.getSubscription())?.unsubscribe();
      }
    } catch { /* The server no longer retains a destination. */ }
  }
  function element(name, text, className) {
    const node = document.createElement(name);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function status(node, text) { node.textContent = text; }
  function button(label, action) {
    const node = element('button', label, 'vv-device-button');
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }
  function safeStoreRelease(release) {
    if (release.platform === 'android') return /^https:\/\/play\.google\.com\/store\/apps\/details\?id=com\.voxelveda\.app$/.test(release.action_url);
    if (release.platform === 'ios') return /^https:\/\/apps\.apple\.com\/app\/id\d+$/.test(release.action_url);
    return release.platform === 'web' && release.action_url === '/updates';
  }
  function releaseCard(release, inUpdatePage) {
    const card = element('aside', '', 'vv-device-release');
    card.append(element('strong', release.platform === 'web' ? 'Latest verified web release' : 'Update available'));
    card.append(element('p', release.platform === 'web' ? 'Release ' + String(release.version).slice(0, 8) : 'Version ' + release.version));
    if (inUpdatePage && release.platform === 'web') {
      card.append(button('Open current web app', () => offerNavigation('/login', 'Open the current web release?')));
    } else {
      const link = element('a', release.platform === 'android' ? 'Open Google Play' : release.platform === 'ios' ? 'Open App Store' : 'View update');
      link.href = release.action_url;
      if (loggedIn) link.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        offerNavigation(release.action_url, 'View the update?');
      });
      card.append(link);
    }
    if (!inUpdatePage) card.append(button('Dismiss', () => {
      try { localStorage.setItem('vv.seenRelease.' + release.platform, String(release.id)); } catch {}
      card.remove();
    }));
    return card;
  }
  function offerNavigation(url, text) {
    if (document.querySelector('[data-native-request-state="pending"]')) {
      if (typeof window.VoxelFeedback?.show === 'function') {
        window.VoxelFeedback.show({ kind: 'info', message: 'Wait for the current save to finish, then try again.' });
      } else {
        const message = document.querySelector('[data-vv-notice-tap] [role="status"]');
        if (message) message.textContent = 'Wait for the current save to finish, then try again.';
      }
      return;
    }
    if (typeof window.VoxelFeedback?.confirm === 'function') {
      window.VoxelFeedback.confirm('Save your current work before leaving this screen.', {
        title: text, confirmLabel: 'Continue', cancelLabel: 'Stay here'
      }).then(confirmed => { if (confirmed) location.assign(url); }).catch(() => {});
      return;
    }
    if (document.querySelector('.vv-device-confirm[open]')) return;
    const modal = element('dialog', '', 'vv-device-confirm');
    const heading = element('h2', text);
    heading.id = 'vv-device-confirm-title';
    modal.setAttribute('aria-labelledby', heading.id);
    modal.append(heading, element('p', 'Save your current work before leaving this screen.'));
    const actions = element('div', '', 'vv-device-actions');
    actions.append(button('Stay here', () => modal.close()), button('Continue', () => location.assign(url)));
    modal.append(actions);
    modal.addEventListener('close', () => modal.remove(), { once: true });
    document.body.append(modal);
    modal.showModal();
  }
  function inventoryPreview(value) {
    if (typeof value !== 'string' || value.length > 4096) return 'New Voxel Veda alert';
    const text = value.replace(/[\p{C}\s]+/gu, ' ').trim();
    if (text.length > 180) return 'New Voxel Veda alert';
    const parts = /^(?:New stock added|New raw material added|New packaging added|Low stock|Low raw material|Low packaging|Stock updated|Raw material updated|Packaging updated) · (.+) by (.+)$/u.exec(text);
    return parts && parts[1].trim() && parts[2].trim() ? text : 'New Voxel Veda alert';
  }
  function attendancePreview(value) {
    return ['Timesheet needs review','Timesheet review still pending','Timesheet week ends soon'].includes(value)
      ? value : 'Attendance activity';
  }
  function noticeTapped(kind, { direct = false, body } = {}) {
    if (!Object.hasOwn(landing, kind)) return;
    if (direct && document.querySelector('[data-native-request-state="pending"]')) direct = false;
    if (direct) {
      if (document.querySelector('[data-native-dirty="true"]')) {
        offerNavigation(landing[kind], navigationTitle(kind));
      } else if (['attendance','inventory'].includes(kind) && window.VoxelNotificationCenter?.[kind === 'inventory' ? 'openFromInventoryNotice' : 'openFromAttendanceNotice']) {
        // The authenticated notification centre rechecks the current session;
        // no record identity or private details come from the push payload.
        const fallback = () => {
          if (document.querySelector('[data-native-dirty="true"], [data-native-request-state="pending"]')) offerNavigation(landing[kind], navigationTitle(kind));
          else location.assign(landing[kind]);
        };
        const open = kind === 'inventory' ? window.VoxelNotificationCenter.openFromInventoryNotice : window.VoxelNotificationCenter.openFromAttendanceNotice;
        void Promise.resolve(open()).then(opened => {
          if (!opened) fallback();
        }).catch(fallback);
      } else location.assign(landing[kind]);
      return;
    }
    if (document.querySelector('[data-vv-notice-tap]')) return;
    const box = element('aside', '', 'vv-device-tap vv-device-release');
    box.dataset.vvNoticeTap = '';
    const label = kind === 'release' ? 'An app update is available' : kind === 'attendance' ? attendancePreview(body) : kind === 'inventory' ? inventoryPreview(body) : 'Voxel Veda activity is ready';
    const output = element('p', '', 'vv-device-status');
    output.setAttribute('role', 'status');
    box.append(element('strong', label), button(kind === 'release' ? 'View update' : ['attendance','inventory'].includes(kind) ? 'Open notifications' : 'Open AI Team', () => {
      offerNavigation(landing[kind], navigationTitle(kind));
    }), button('Dismiss', () => box.remove()), output);
    document.body.append(box);
  }
  function navigationTitle(kind) {
    return kind === 'release' ? 'View the update?' : kind === 'attendance' ? 'Open attendance notifications?' : kind === 'inventory' ? 'Open inventory notifications?' : 'Open AI Team activity?';
  }
  async function change(action, output) {
    if (busy) return;
    busy = true;
    status(output, 'Saving…');
    const panel = output.closest('.vv-device-controls');
    panel?.setAttribute('aria-busy', 'true');
    const refreshFocus = panel?.contains(document.activeElement);
    try {
      const message = await action();
      render();
      const result = document.querySelector('.vv-device-controls [data-device-action-status]') || output;
      status(result, message || 'Saved.');
      if (refreshFocus) { result.tabIndex = -1; result.focus(); }
    } catch (error) {
      status(output, error.status === 401 || error.status === 403 ? 'Sign in with your authorised account and try again.' : error.message);
    } finally { busy = false; panel?.removeAttribute('aria-busy'); }
  }
  function controls(host, isSettings) {
    const panel = element('section', '', 'vv-device-controls');
    const output = element('p', '', 'vv-device-status');
    output.setAttribute('role', 'status');
    output.setAttribute('data-device-action-status', '');
    panel.append(element('h2', 'Device notifications'));
    const supported = configuration.push_available && (platform.native ? native()?.available && platform.version && platform.pushConfigured : webAvailable());
    if (supported || device?.release_opt_in) {
      panel.append(button(device?.release_opt_in ? 'Turn off release notifications' : 'Enable release notifications', () => change(async () => {
        if (device?.release_opt_in) {
          const eligible = device.eligible;
          device = { ...await call('/installation/releases', 'DELETE'), eligible };
          await unsubscribeWhenUnused();
        } else {
          const destination = await makeDestination({ request: true });
          if (!destination) throw new Error('Notifications are unavailable or blocked. You can still view updates here.');
          await save(destination, true);
        }
      }, output)));
    } else {
      panel.append(element('p', 'Push is unavailable on this installation. Check the latest release here.'));
    }
    if (isSettings && loggedIn && device?.eligible) {
      const personal = element('input');
      personal.type = 'checkbox';
      personal.id = 'vv-personal-device';
      personal.checked = Boolean(device.team_linked);
      const personalLabel = element('label', 'This is my personal device');
      personalLabel.htmlFor = personal.id;
      personalLabel.prepend(personal);
      const keep = element('input');
      keep.type = 'checkbox';
      keep.id = 'vv-private-alerts-logout';
      keep.checked = Boolean(device.keep_team_after_logout);
      const keepLabel = element('label', 'Keep generic AI Team alerts after signing out');
      keepLabel.htmlFor = keep.id;
      keepLabel.prepend(keep);
      panel.append(element('p', 'Private activity details require sign-in. Set the AI Team push preference in the AI Team panel.'), personalLabel, keepLabel);
      if (supported) panel.append(button(device.team_linked ? 'Save AI Team device settings' : 'Link personal device', () => change(async () => {
        if (!personal.checked) throw new Error('Confirm this is your personal device before linking.');
        const destination = await makeDestination({ request: true });
        if (!destination) throw new Error('Allow notifications for this device to link it.');
        const current = await call('/installation/account', 'POST', {}, true);
        if (!current.eligible) throw new Error('This account cannot link an AI Team device.');
        await save(destination);
        device = { ...await call('/installation/team', 'PUT', { keep_after_logout: keep.checked }), eligible: true };
        return 'Personal device linked.';
      }, output)));
    }
    if (device?.team_linked) panel.append(button('Unlink AI Team alerts', () => change(async () => {
      const eligibility = device.eligible;
      device = { ...await call('/installation/team', 'DELETE'), eligible: eligibility };
      await unsubscribeWhenUnused();
      return 'AI Team alerts unlinked.';
    }, output)));
    if (isSettings && loggedIn && platform.native) {
      panel.append(element('h3', 'Attendance alerts'));
      panel.append(element('p', 'Choose separately whether this device receives generic break and checkout alerts while you are signed in. Private details remain in Notifications.'));
      const serverIssue = configuration.attendance_push_issue === 'server_configuration';
      const available = !serverIssue && configuration.attendance_push_available === true && native()?.available && platform.version && platform.pushConfigured;
      if (serverIssue) panel.append(element('p', 'Company attendance push configuration needs repair by an administrator. Turning alerts off and on will not resolve it. Your in-app notifications remain available.', 'vv-device-status'));
      const message = deliveryMessage();
      if (message) {
        const delivery = element('p', message, 'vv-device-status');
        delivery.setAttribute('data-attendance-delivery-status', '');delivery.setAttribute('role', 'status');panel.append(delivery);
      }
      if (attendance.error) {
        panel.append(element('p', attendance.error), button('Retry attendance settings', () => change(async () => {
          await refreshAttendance();
          if (attendance.error) throw new Error(attendance.error);
          return 'Attendance settings refreshed.';
        }, output)));
      } else if (attendance.loaded && (attendance.enabled || attendance.eligible && available)) {
        panel.append(button(attendance.enabled ? 'Turn off attendance alerts' : 'Enable attendance alerts', () => change(async () => {
          if (attendance.enabled) {
            acceptAttendance(await call('/installation/attendance', 'DELETE'));
            await reloadInstallation();
            await refreshAttendance();
            await unsubscribeWhenUnused();
            return 'Attendance alerts turned off for this device.';
          }
          await enrollAttendance();
          return 'Attendance alerts enabled for this signed-in account on this device.';
        }, output)));
      } else if (!serverIssue) {
        panel.append(element('p', attendance.loaded && !attendance.eligible
          ? 'Attendance alerts are unavailable for this account.'
          : 'Attendance push is unavailable on this installation. Your in-app notifications remain available.'));
      }
      if (attendance.loaded && attendance.lastDelivery) panel.append(button('Refresh attendance delivery status', () => change(async () => {
        await refreshAttendance();
        if (attendance.error) throw new Error(attendance.error);
        return 'Attendance delivery status refreshed.';
      }, output)));
      if (attendance.loaded && attendance.eligible && available && attendance.lastDelivery?.reason === 'registration') {
        panel.append(button('Reconnect attendance notifications', () => change(async () => {
          await enrollAttendance();
          return 'Attendance notifications reconnected for this signed-in account on this device.';
        }, output)));
      }
    }
    if (isSettings && loggedIn && (inventory.eligible || inventory.enabled || inventory.error)) {
      panel.append(element('h3', 'Inventory alerts'));
      panel.append(element('p', 'Receive a generic alert on this device when inventory work needs your attention. Sign in to view the details in Production inventory.'));
      if (inventory.eligible && inventory.lowStock) {
        const { batches, raw_materials, packaging } = inventory.lowStock;
        const summary = batches + raw_materials + packaging === 0 ? 'No items are currently at or below their alert level.' :
          `${batches} stock ${batches === 1 ? 'batch' : 'batches'}, ${raw_materials} raw ${raw_materials === 1 ? 'material' : 'materials'} and ${packaging} packaging ${packaging === 1 ? 'item' : 'items'} are at or below their alert level.`;
        const details = element('p', summary, 'vv-device-status');
        details.setAttribute('data-inventory-low-stock', '');
        panel.append(details);
      }
      const deliveryMessage = inventoryDeliveryMessage();
      if (deliveryMessage) {
        const delivery = element('p', deliveryMessage, 'vv-device-status');
        delivery.setAttribute('data-inventory-delivery-status', '');
        delivery.setAttribute('role', 'status');
        panel.append(delivery);
      }
      const available = configuration.inventory_push_available === true && (platform.native
        ? native()?.available && platform.version && platform.pushConfigured : webAvailable());
      if (inventory.error) panel.append(element('p', inventory.error), button('Retry inventory settings', () => change(async () => {
        await refreshInventory();
        if (inventory.error) throw new Error(inventory.error);
        return 'Inventory settings refreshed.';
      }, output)));
      else if (inventory.enabled || available) panel.append(button(inventory.enabled ? 'Turn off inventory alerts' : 'Enable inventory alerts', () => change(async () => {
        if (inventory.enabled) {
          acceptInventory(await call('/installation/inventory', 'DELETE'));
          await reloadInstallation();
          await unsubscribeWhenUnused();
          await refreshInventory();
          return 'Inventory alerts turned off for this device.';
        }
        const destination = await makeDestination({ request: true });
        if (!destination) throw new Error('Allow notifications on this device to enable inventory alerts. On iPhone or iPad, use the installed Voxel Veda app or its Home Screen web app.');
        await save(destination, undefined);
        acceptInventory(await call('/installation/inventory', 'PUT', { enabled: true }));
        if (!inventory.enabled) throw new Error('Inventory alerts were not enabled. Please try again.');
        await reloadInstallation();
        await refreshInventory();
        return 'Inventory alerts enabled for this signed-in account on this device.';
      }, output)));
      else panel.append(element('p', 'Inventory push is unavailable on this installation. You can view inventory alerts in Notifications. On iPhone or iPad, use the installed app or add Voxel Veda to your Home Screen.'));
      if (inventory.eligible) panel.append(button('Refresh inventory status', () => change(async () => {
        await refreshInventory();
        if (inventory.error) throw new Error(inventory.error);
        return 'Inventory status refreshed.';
      }, output)));
      if (inventory.enabled && ['missed', 'skipped', 'failed'].includes(inventory.lastDelivery)) {
        panel.append(button('Open Production inventory', () => noticeTapped('inventory', { direct: true })));
      }
    }
    panel.append(output);
    host.replaceChildren(panel);
  }
  function render() {
    if (!configuration) return;
    const entry = document.querySelector('[data-device-notices-entry]');
    settings = document.querySelector('[data-device-notices-settings]');
    if (entry) controls(entry, false);
    if (settings) controls(settings, true);
    const release = configuration.latest_release;
    const updates = document.querySelector('[data-device-release-page]');
    if (updates && !release) updates.textContent = 'No newer verified release is available for this installation.';
    if (release && safeStoreRelease(release)) {
      if (updates) updates.replaceChildren(releaseCard(release, true));
      else {
        let seen = false;
        try { seen = localStorage.getItem('vv.seenRelease.' + release.platform) === String(release.id); } catch {}
        if (!seen && !document.querySelector('[data-vv-latest-release]')) {
          const card = releaseCard(release, false);
          card.dataset.vvLatestRelease = '';
          if (entry) entry.prepend(card);
          else if (settings && location.pathname === '/profile') settings.prepend(card);
          else { card.classList.add('vv-device-tap'); document.body.append(card); }
        }
      }
    }
  }
  async function reconcile() {
    if (!platform || busy) return;
    busy = true;
    try {
      configuration = await call('/configuration?platform=' + platform.name + (platform.version ? '&installed_version=' + encodeURIComponent(platform.version) : ''));
      if (currentKey() || document.querySelector('[data-device-notices-settings]')) {
        const key = currentKey(Boolean(document.querySelector('[data-device-notices-settings]')));
        if (key) {
          device = await call('/installation');
          if (loggedIn) {
            try { device = await call('/installation/account', 'POST', {}); }
            catch (error) { if (error.status !== 401 && error.status !== 403) throw error; }
          }
          await refreshAttendance();
          await refreshInventory();
          if (device.registered && (device.release_opt_in || device.team_linked || attendance.enabled || inventory.enabled)) {
            const permission = await permissionState();
            if (permission === 'denied' || permission === 'default' || permission === 'prompt') await refreshDestination(null);
            else if ((configuration.push_available || platform.native && configuration.attendance_push_available && attendance.enabled || configuration.inventory_push_available && inventory.enabled) && permission === 'granted') {
              const destination = await makeDestination({ request: false, refresh: true });
              if (destination) await refreshDestination(destination);
            }
          }
        }
      }
      render();
    } catch {
      if (configuration) render();
      else {
        const host = document.querySelector('[data-device-release-page], [data-device-notices-entry], [data-device-notices-settings]');
        if (host) {
          const output = element('p', 'Could not check for updates.', 'vv-device-status');
          output.setAttribute('role', 'status');
          host.replaceChildren(output, button('Retry', reconcile));
        }
      }
    }
    finally { busy = false; }
  }
  async function init() {
    if (initialized) return;
    initialized = true;
    platform = await getPlatform();
    loggedIn = /^\/(?:dashboard|admin|client|portal|profile|account|security|document\/view|quality|shop-floor|careers-admin|employee-id|invoice\/view)(?:$|\/)/.test(location.pathname);
    native()?.onTap?.(event => {
      // New iOS shells request their own selective system presentation. Older
      // shells keep the foreground card. Neither capability proves OS receipt.
      if (event?.tapped === false && event.kind === 'inventory' && platform.foregroundInventorySystemNotice) {
        void Promise.resolve().then(() => window.VoxelNotificationCenter?.refreshCount?.()).catch(() => {});
        return;
      }
      noticeTapped(event?.kind, { direct: event?.tapped === true, body: event?.tapped === false ? event.body : undefined });
    });
    native()?.onToken?.(() => reconcile());
    navigator.serviceWorker?.addEventListener('message', event => {
      if (event.data?.type === 'vv-notice-tap') noticeTapped(event.data.kind);
      if (event.data?.type === 'vv-push-rotation') reconcile();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reconcile(); });
    await reconcile();
  }
  window.VVDeviceNotices = { headers, tapped: noticeTapped };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
