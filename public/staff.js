const token = '';
window.VoxelAvatar?.clear();
let currentUser = {};
let currentRole = '';
try {
  localStorage.removeItem('token');
  currentUser = JSON.parse(localStorage.getItem('user') || '{}') || {};
  currentRole = String(currentUser.role || localStorage.getItem('role') || '').trim().toLowerCase();
} catch {}
let redirectingToLogin = false;

// Server session identity is loaded before authorised work.

// Routing is confirmed from the server session.

let lastTaskIds = new Set();
let firstTaskLoad = true;
let tenHourReminderShown = false;
let staffStockCache = [];
let staffStockOutCache = [];
let staffMaterialCache = {
  raw_material: [],
  packaging: []
};
let staffExpensePage = 1;
let staffExpenseLimit = 25;
let staffMeetingCache = [];
let lastAnnouncementIds = new Set();
let firstAnnouncementLoad = true;
let shiftQrScannerStream = null;
let shiftQrScannerTimer = null;
let shiftQrScannerCanvas = null;
let shiftQrDecoderPromise = null;
let activeShiftQrMode = 'in';
let currentShiftIsOpen = false;
let latestRosterRows = [];
let currentWeekTimesheet = null;

const clockInMessages = [
  'Today is another chance to build something precise, useful, and proudly Voxel Veda.',
  'Your shift has started. Bring focus, care, and steady energy to every task today.',
  'Great work starts with one clean first step. You are clocked in and ready to move.',
  'You are on shift now. Make today count with quality, teamwork, and sharp attention.',
  'Precision begins with presence. You are checked in and ready for a strong day.',
  'Start steady, think clearly, and let every small action lift the whole team.',
  'Your day is live. Build with care, communicate early, and keep standards high.'
];

const clockOutMessages = [
  'Shift complete. Thank you for the work, care, and effort you put in today.',
  'You are clocked out. Rest well knowing today moved the team forward.',
  'Good work today. Every finished task adds strength to the whole operation.',
  "Shift ended. Recharge well, and carry today's wins into tomorrow.",
  'You closed the shift with progress behind you. Thank you for showing up well.',
  'The workday is complete. Reset, recover, and be proud of the effort you gave.',
  'Clock-out confirmed. Today is recorded, and your contribution matters.'
];

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: 'Bearer '
  };
}

function redirectToLogin(message = 'Your session expired. Please login again.') {
  if (redirectingToLogin) return;
  redirectingToLogin = true;
  window.VoxelAvatar?.clear();
  try { ['user', 'role', 'token'].forEach(key => localStorage.removeItem(key)); } catch {}
  const params = new URLSearchParams({ message });
  window.location.replace(`/login?${params.toString()}`);
  throw new Error('Redirecting to login');
}

async function logout() {
  try {
    const response = await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: window.VVDeviceNotices?.headers?.()
    });
    if (!response.ok) throw new Error('Logout unavailable');
    window.VoxelAvatar?.clear();
    try { ['user', 'role', 'token'].forEach(key => localStorage.removeItem(key)); } catch {}
    window.location.replace('/login');
  } catch {
    showToast('Sign out could not be confirmed. Please retry when connected.', { kind: 'error' });
  }
}

function isMobileShellViewport() {
  return window.matchMedia('(max-width: 1023px)').matches;
}

function syncMobileMenuState(shouldOpen) {
  document.body.classList.toggle('mobile-menu-open', shouldOpen);
  document.documentElement.classList.toggle('mobile-menu-open', shouldOpen);
  document.body.classList.toggle('vv-scroll-locked', shouldOpen);
  const sidebar = document.querySelector('.sidebar');
  const backdrop = document.querySelector('.mobile-sidebar-backdrop');
  sidebar?.classList.toggle('is-open', shouldOpen);
  backdrop?.classList.toggle('is-open', shouldOpen);
  document.querySelectorAll('.mobile-menu-btn, .topbar-menu-btn').forEach((btn) => {
    btn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  });
  if (sidebar) sidebar.setAttribute('aria-hidden', isMobileShellViewport() && !shouldOpen ? 'true' : 'false');
  if (backdrop) backdrop.setAttribute('aria-hidden', shouldOpen ? 'false' : 'true');
}

function toggleMobileMenu(open) {
  const shouldOpen = typeof open === 'boolean'
    ? open
    : !document.body.classList.contains('mobile-menu-open');
  syncMobileMenuState(shouldOpen);
  if (shouldOpen) {
    window.setTimeout(() => document.querySelector('.sidebar .nav-btn:not(.hidden-section), .sidebar .nav-group-toggle')?.focus?.(), 80);
  }
}

function closeMobileMenuOnCompact() {
  if (isMobileShellViewport()) toggleMobileMenu(false);
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') toggleMobileMenu(false);
});

window.addEventListener('resize', () => {
  if (!isMobileShellViewport()) {
    toggleMobileMenu(false);
  } else if (!document.body.classList.contains('mobile-menu-open')) {
    document.querySelector('.sidebar')?.setAttribute('aria-hidden', 'true');
  }
});

function enhanceResponsiveTables() {
  document.querySelectorAll('table').forEach((table) => {
    const headers = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent.trim());
    if (!headers.length) return;

    table.classList.add('responsive-table');
    table.querySelectorAll('tbody tr').forEach((row) => {
      Array.from(row.children).forEach((cell, index) => {
        if (headers[index]) cell.setAttribute('data-label', headers[index]);
      });
    });
  });
}

function startResponsiveTableObserver() {
  enhanceResponsiveTables();

  const observer = new MutationObserver(() => {
    window.requestAnimationFrame(enhanceResponsiveTables);
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true
  });
}

async function safeJson(res) {
  let data = {};

  try {
    data = await res.json();
  } catch {
    data = {};
  }

  if (res.status === 401) {
    redirectToLogin(data.message || 'Your session expired. Please login again.');
  }

  return data;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function staffExternalHttpLink(value, label) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return '';
  const raw = value.trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return `<a class="secondary-btn inline-action" data-vv-action-icon="link" href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
  } catch {
    return '';
  }
}

function staffNotificationActionPath(value) {
  if (typeof value !== 'string' || /[\\\u0000-\u001f\u007f]/.test(value)) return '';
  const raw = value.trim();
  if (!raw.startsWith('/') || raw.startsWith('//')) return '';
  try {
    const url = new URL(raw, window.location.origin);
    return url.origin === window.location.origin ? `${url.pathname}${url.search}${url.hash}` : '';
  } catch {
    return '';
  }
}

function todayISO(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function formatDateTime(value) {
  if (!value) return '-';

  try {
    return new Date(value).toLocaleString('en-AU');
  } catch {
    return String(value);
  }
}

function formatShortDate(value) {
  if (!value) return '-';

  try {
    return new Date(value).toLocaleDateString('en-AU');
  } catch {
    return String(value).slice(0, 10);
  }
}

function formatMoney(value) {
  return Number(value || 0).toLocaleString('en-AU', {
    style: 'currency',
    currency: 'AUD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function getStoredUser() {
  try {
    return JSON.parse(localStorage.getItem('user') || '{}');
  } catch {
    return {};
  }
}

const PERMISSION_INPUT_PARENTS = {
  rfqs_input: ['rfqs'],
  invoices_input: ['invoices'],
  customers_input: ['customers'],
  suppliers_input: ['suppliers'],
  expenses_input: ['expenses'],
  compliance_input: ['compliance'],
  competitors_input: ['competitors'],
  tasks_input: ['tasks'],
  roster_input: ['roster'],
  attendance_input: ['attendance'],
  attendance_qr_bypass: ['attendance'],
  stock_in_input: ['stock', 'stock_in'],
  stock_out_input: ['stock', 'stock_out'],
  raw_material_input: ['stock', 'raw_material'],
  packaging_input: ['stock', 'packaging'],
  meetings_input: ['meetings']
};

function getEffectivePermissions() {
  const user = getStoredUser();
  const rawPermissions = [
    ...(Array.isArray(user.permissions) ? user.permissions : []),
    ...(Array.isArray(user.effective_permissions) ? user.effective_permissions : [])
  ];
  const permissions = new Set(rawPermissions.filter(Boolean));
  const explicitlyGrantedStock = permissions.has('stock');

  Object.entries(PERMISSION_INPUT_PARENTS).forEach(([inputPermission, parents]) => {
    if (permissions.has(inputPermission)) parents.forEach((parent) => permissions.add(parent));
  });

  if (['stock', 'stock_in', 'stock_out', 'raw_material', 'packaging'].some((id) => permissions.has(id))) {
    permissions.add('stock');
  }

  if (explicitlyGrantedStock) {
    ['stock_in', 'stock_out', 'raw_material', 'packaging'].forEach((id) => permissions.add(id));
  }

  const CANONICAL_UI_PERMISSION_MAP = {
    VIEW_RFQS: ['rfqs'],
    EDIT_RFQS: ['rfqs', 'rfqs_input'],
    VIEW_CUSTOMERS: ['customers'],
    EDIT_CUSTOMERS: ['customers', 'customers_input'],
    VIEW_SUPPLIERS: ['suppliers'],
    EDIT_SUPPLIERS: ['suppliers', 'suppliers_input'],
    VIEW_OWN_JOBS: ['tasks'],
    MANAGE_JOBS: ['tasks', 'tasks_input'],
    MANAGE_TEAM_JOBS: ['tasks', 'tasks_input'],
    VIEW_OWN_TIMESHEET: ['attendance'],
    VIEW_TEAM_TIMESHEET: ['attendance'],
    VIEW_ALL_TIMESHEETS: ['attendance'],
    EDIT_TEAM_TIMESHEET: ['attendance'],
    APPROVE_TEAM_TIMESHEET: ['attendance'],
    EDIT_ALL_TIMESHEETS: ['attendance'],
    APPROVE_ALL_TIMESHEETS: ['attendance'],
    VIEW_ATTENDANCE: ['attendance', 'roster'],
    EDIT_ATTENDANCE: ['attendance', 'attendance_input', 'roster', 'roster_input'],
    VIEW_INVENTORY: ['stock', 'stock_in', 'stock_out', 'raw_material', 'packaging'],
    EDIT_INVENTORY: ['stock', 'stock_in', 'stock_out', 'raw_material', 'packaging', 'stock_in_input', 'stock_out_input', 'raw_material_input', 'packaging_input'],
    VIEW_MEETINGS: ['meetings'],
    MANAGE_MEETINGS: ['meetings', 'meetings_input'],
    VIEW_COMPLIANCE: ['compliance'],
    EDIT_COMPLIANCE: ['compliance', 'compliance_input'],
    VIEW_QMS: ['compliance'],
    CREATE_QMS_RECORD: ['compliance', 'compliance_input'],
    EDIT_QMS_RECORD: ['compliance', 'compliance_input'],
    MANAGE_TRAINING: ['compliance'],
    VIEW_FINANCE: ['invoices', 'expenses'],
    EDIT_FINANCE: ['invoices', 'invoices_input', 'expenses', 'expenses_input'],
    VIEW_TRASH: ['trash'],
    RESTORE_TRASH: ['trash'],
    VIEW_PROCUREMENT: ['procurement']
  };

  Object.entries(CANONICAL_UI_PERMISSION_MAP).forEach(([canonical, uiPermissions]) => {
    if (permissions.has(canonical)) uiPermissions.forEach((permission) => permissions.add(permission));
  });

  if (permissions.has('VIEW_APPROVALS')) permissions.add('approvals');
  if (permissions.has('CREATE_APPROVAL_REQUEST')) permissions.add('approvals_create');
  if (permissions.has('ACTION_APPROVALS')) permissions.add('approvals_action');
  if (permissions.has('MANAGE_WORKFLOWS')) permissions.add('workflows_manage');
  if (permissions.has('VIEW_PROCUREMENT')) permissions.add('procurement');
  if (permissions.has('CREATE_PURCHASE_REQUISITION')) permissions.add('procurement_requisition');
  if (permissions.has('MANAGE_SUPPLIER_RFQ')) permissions.add('procurement_rfq');
  if (permissions.has('CREATE_PURCHASE_ORDER')) permissions.add('procurement_po');
  if (permissions.has('RECEIVE_PURCHASE_ORDER')) permissions.add('procurement_receiving');
  if (permissions.has('INSPECT_GOODS_RECEIPT')) permissions.add('procurement_inspection');
  if (permissions.has('MANAGE_SUPPLIER_BILL_MATCH')) permissions.add('procurement_bills');
  if (permissions.has('MANAGE_PURCHASE_RETURNS')) permissions.add('procurement_returns');

  return permissions;
}

function hasPermission(permission) {
  const user = getStoredUser();
  const role = String(user.role || currentRole || '').trim().toLowerCase();
  if (['admin', 'super_admin'].includes(role)) return true;

  return getEffectivePermissions().has(permission);
}

function canInput(permission) {
  return hasPermission(`${permission}_input`);
}

function canUseQrException() {
  return hasPermission('attendance_qr_bypass');
}

function hasStaffWorkAccess(permission) {
  const user = getStoredUser();
  const role = String(user.role || currentRole || '').trim().toLowerCase();
  if (['admin', 'super admin', 'manager', 'staff'].includes(role)) return true;
  return hasPermission(permission);
}

function applyPermissionUI() {
  const canUseTasks = hasPermission('tasks');
  const canUseAttendance = hasPermission('attendance');
  const canUseRoster = hasPermission('roster');
  const canUseWorkforce = canUseAttendance || canUseRoster;
  const canUseMeetings = hasPermission('meetings');
  const canUseRfqs = hasPermission('rfqs');
  const canUseInvoices = hasPermission('invoices');
  const canUseCustomers = hasPermission('customers');
  const canUseSuppliers = hasPermission('suppliers');
  const canUseStockIn = hasPermission('stock_in');
  const canUseStockOut = hasPermission('stock_out');
  const canUseRawMaterial = hasPermission('raw_material');
  const canUsePackaging = hasPermission('packaging');
  const canUseStock = hasPermission('stock') || canUseStockIn || canUseStockOut || canUseRawMaterial || canUsePackaging;
  const canUseExpenses = hasPermission('expenses');

  const canUseFinance = canUseExpenses;
  const canUseCompliance = hasPermission('compliance');
  const canUseCompetitors = hasPermission('competitors');
  const canUseSales = canUseRfqs || canUseInvoices || canUseCustomers || canUseSuppliers;
  const canUseLeave = hasStaffWorkAccess('leave');
  const canUseAvailability = hasStaffWorkAccess('availability');
  const canUseDocuments = hasStaffWorkAccess('documents');
  const canUseForms = hasStaffWorkAccess('forms');
  const canUseMessages = hasStaffWorkAccess('messages');
  const canUseWorkHub = canUseLeave || canUseAvailability || canUseDocuments || canUseForms || canUseMessages;
  const role = String(getStoredUser().role || currentRole || '').trim().toLowerCase();
  const canUseTrash = hasPermission('trash') || ['staff', 'production', 'sales', 'supervisor', 'manager', 'hr'].includes(role);
  const canUseApprovals = hasPermission('approvals') || ['staff', 'production', 'sales', 'supervisor', 'manager', 'hr'].includes(role);
  const canUseProcurement = hasPermission('procurement');

  setPermissionVisibility('.permission-sales', canUseSales);
  setPermissionVisibility('.permission-rfqs', canUseRfqs);
  setPermissionVisibility('.permission-rfqs-input', canInput('rfqs'));
  setPermissionVisibility('.permission-invoices', canUseInvoices);
  setPermissionVisibility('.permission-invoices-input', canInput('invoices'));
  setPermissionVisibility('.permission-customers', canUseCustomers);
  setPermissionVisibility('.permission-customers-input', canInput('customers'));
  setPermissionVisibility('.permission-suppliers', canUseSuppliers);
  setPermissionVisibility('.permission-suppliers-input', canInput('suppliers'));
  setPermissionVisibility('.permission-tasks', canUseTasks);
  setPermissionVisibility('.permission-attendance', canUseAttendance);
  setPermissionVisibility('.permission-roster', canUseRoster);
  setPermissionVisibility('.permission-workforce', canUseWorkforce);
  setPermissionVisibility('.permission-meetings', canUseMeetings);
  setPermissionVisibility('.permission-stock', canUseStock);
  setPermissionVisibility('.permission-stock-in', canUseStockIn);
  setPermissionVisibility('.permission-stock-in-input', canInput('stock_in'));
  setPermissionVisibility('.permission-stock-out', canUseStockOut);
  setPermissionVisibility('.permission-stock-out-input', canInput('stock_out'));
  setPermissionVisibility('.permission-raw-material', canUseRawMaterial);
  setPermissionVisibility('.permission-raw-material-input', canInput('raw_material'));
  setPermissionVisibility('.permission-packaging', canUsePackaging);
  setPermissionVisibility('.permission-packaging-input', canInput('packaging'));
  setPermissionVisibility('.permission-finance', canUseFinance);

  setPermissionVisibility('.permission-expenses', canUseExpenses);
  setPermissionVisibility('.permission-expenses-input', canInput('expenses'));
  setPermissionVisibility('.permission-compliance', canUseCompliance);
  setPermissionVisibility('.permission-compliance-input', canInput('compliance'));
  setPermissionVisibility('.permission-competitors', canUseCompetitors);
  setPermissionVisibility('.permission-competitors-input', canInput('competitors'));
  setPermissionVisibility('.permission-workhub', canUseWorkHub);
  setPermissionVisibility('.permission-leave', canUseLeave);
  setPermissionVisibility('.permission-availability', canUseAvailability);
  setPermissionVisibility('.permission-documents', canUseDocuments);
  setPermissionVisibility('.permission-forms', canUseForms);
  setPermissionVisibility('.permission-messages', canUseMessages);
  setPermissionVisibility('.permission-trash', canUseTrash);
  setPermissionVisibility('.permission-approvals', canUseApprovals);
  setPermissionVisibility('.permission-procurement', canUseProcurement);

  if (document.querySelector('.nav-btn.active.hidden-section')) {
    document.querySelector('[data-section="dashboardSection"]')?.click();
  }
}

async function refreshStaffSession() {
  try {
    const res = await fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await safeJson(res);
    if (!res.ok || !data.user) return null;

    const role = String(data.user.role || '').trim().toLowerCase();
    currentUser = { ...data.user, role };
    currentRole = role;
    try {
      localStorage.setItem('user', JSON.stringify(currentUser));
      localStorage.setItem('role', role);
    } catch {}
    applyPermissionUI();
    loadWorkHubModules();
    return currentUser;
  } catch {
    return null;
  }
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.innerText = value;
}

function updateStaffMissionBase() {
  const name = currentUser.name || currentUser.username || 'Team member';
  setText('staffMissionGreeting', `Welcome, ${name}`);
  setText('staffMissionDate', new Date().toLocaleDateString('en-AU', {
    weekday: 'long',
    day: '2-digit',
    month: 'short'
  }));
}

async function loadStaffFinanceOverview() {
  if (!hasPermission('invoices') && !hasPermission('expenses')) return;

  const res = await fetch('/api/dashboard/stats', {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await safeJson(res);

  if (!res.ok) return;

  setText('staffRevenueValue', formatMoney(data.finance?.revenue));
  setText('staffExpenseValue', formatMoney(data.finance?.expenses));
  setText('staffNetWorthValue', formatMoney(data.finance?.net_result));
}

function staffMatchesSearch(row, search, fields) {
  const term = String(search || '').trim().toLowerCase();
  if (!term) return true;
  return fields.some((field) => String(row[field] ?? '').toLowerCase().includes(term));
}

function staffStatusBadge(status) {
  const label = String(status || 'open').trim() || 'open';
  return `<span class="status-badge status-${escapeHtml(label.toLowerCase().replace(/\s+/g, '-'))}">${escapeHtml(label)}</span>`;
}

async function loadStaffRfqs() {
  if (!hasPermission('rfqs')) return;
  const tbody = document.getElementById('staffRfqTableBody');
  if (!tbody) return;

  tbody.innerHTML = '<tr><td colspan="7">Loading RFQs...</td></tr>';

  try {
    const res = await fetch('/api/rfq', { headers: { Authorization: `Bearer ${token}` } });
    const data = await safeJson(res);
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="7">${escapeHtml(data.message || 'Failed to load RFQs')}</td></tr>`;
      return;
    }

    const search = document.getElementById('staffRfqSearch')?.value || '';
    const rows = (data.rfqs || []).filter((row) => staffMatchesSearch(row, search, ['id', 'customer_name', 'email', 'phone', 'material', 'application', 'status']));
    const pending = rows.filter((row) => String(row.status || '').toLowerCase() === 'pending').length;
    const approved = rows.filter((row) => ['approved', 'quoted'].includes(String(row.status || '').toLowerCase())).length;
    const inputAllowed = canInput('rfqs');

    setText('staffRfqTotal', String(rows.length));
    setText('staffRfqPending', String(pending));
    setText('staffRfqApproved', String(approved));

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7">No RFQs found for this view.</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((rfq) => `
      <tr>
        <td>#${escapeHtml(rfq.id)}</td>
        <td><strong>${escapeHtml(rfq.customer_name || '-')}</strong></td>
        <td>${escapeHtml(rfq.email || '-')}<br><span class="muted-text">${escapeHtml(rfq.phone || '-')}</span></td>
        <td><strong>${escapeHtml(rfq.material || '-')}</strong><br><span class="muted-text">${escapeHtml(rfq.application || '-')}</span></td>
        <td>${escapeHtml(rfq.quantity || 0)}</td>
        <td>${staffStatusBadge(rfq.status)}</td>
        <td class="${inputAllowed ? '' : 'hidden-section'}"><div class="vv-action-toolbar">
          <button class="icon-btn" data-vv-action-icon="approve" type="button" onclick="return updateStaffRfqStatus(${Number(rfq.id)}, 'approve')">Approve</button>
          <button class="icon-btn danger-icon" data-vv-action-icon="reject" type="button" onclick="return updateStaffRfqStatus(${Number(rfq.id)}, 'reject')">Reject</button>
        </div></td>
      </tr>
    `).join('');
  } catch {
    tbody.innerHTML = '<tr><td colspan="7">Failed to load RFQs</td></tr>';
  }
}

async function updateStaffRfqStatus(id, action) {
  if (!canInput('rfqs')) {
    showToast("You don't have access to update RFQs. Please contact admin.", {kind:'info'});
    return;
  }

  const res = await fetch(`/api/rfq/${action}`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ rfq_id: id })
  });
  const data = await safeJson(res);

  if (!res.ok) {
    showToast(data.message || 'RFQ update failed', {kind:'error'});
    return;
  }

  showToast(data.message || 'RFQ updated', {kind:'success',httpStatus:res.status});
  await loadStaffRfqs();
}

async function openStaffInvoicePdf(id) {
  try {
    await window.VoxelOperations.openPdf(`/api/invoice/${encodeURIComponent(id)}/pdf`, {
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (error) {
    showToast(error.message || 'Invoice PDF failed', {kind:'error'});
  }
}

let staffInvoicePage=1,staffInvoicePages=1,staffInvoiceLoadSequence=0,staffInvoiceCompanyFolderPanel=null,staffInvoiceSearchTimer;
const staffInvoiceSelectedFolder=()=>new URLSearchParams(location.search).get('invoice_folder')||'';
function staffInvoiceFolderOwner() {
  const id = String(currentUser?.id || '');
  try { return id + ':' + String(localStorage.getItem('user') || ''); }
  catch { return id; }
}
function staffInvoiceQuery(){const search=document.getElementById('staffInvoiceSearch')?.value.trim()||'';return new URLSearchParams(search?{search}:{});}
function selectStaffInvoiceCompanyFolder(folder){
 const url=new URL(location.href);url.searchParams.set('view','invoices');
 if(folder)url.searchParams.set('invoice_folder',folder);else url.searchParams.delete('invoice_folder');
 if(url.href!==location.href)history.pushState({...history.state},'',url);
 return loadStaffInvoices(1);
}
function ensureStaffInvoiceCompanyFolders(){
 if(!staffInvoiceCompanyFolderPanel&&window.VoxelInvoiceFolders)staffInvoiceCompanyFolderPanel=VoxelInvoiceFolders.create({host:document.getElementById('staffInvoiceCompanyFolders'),
  selection:staffInvoiceSelectedFolder,owner:staffInvoiceFolderOwner,headers:authHeaders,query:staffInvoiceQuery,onSelect:selectStaffInvoiceCompanyFolder});
 return staffInvoiceCompanyFolderPanel;
}
function staffInvoiceMoney(value){return value===null||value===undefined||value===''||!Number.isFinite(Number(value))?'Not available':formatMoney(value)+' AUD';}
function searchStaffInvoices(){clearTimeout(staffInvoiceSearchTimer);staffInvoicePage=1;staffInvoiceLoadSequence++;staffInvoiceSearchTimer=setTimeout(()=>loadStaffInvoices(1),200);}
window.addEventListener('popstate',()=>{const section=document.getElementById('staffInvoiceSection');if(!section)return;
 if(new URLSearchParams(location.search).get('view')==='invoices'&&section.classList.contains('hidden-section'))goStaffSection('staffInvoiceSection');
 else if(!section.classList.contains('hidden-section'))loadStaffInvoices(1);
});
window.addEventListener('storage',event=>{if(!event.key||['user','token'].includes(event.key)){
 staffInvoiceLoadSequence++;staffInvoicePage=1;staffInvoiceCompanyFolderPanel?.invalidate();document.getElementById('staffInvoiceTableBody')?.replaceChildren();
 ['staffInvoiceTotal','staffInvoicePaid','staffInvoiceDebt'].forEach(id=>setText(id,'Not available'));setText('staffInvoicePageInfo','Confirm the signed-in account, then refresh invoices.');
}});
async function loadStaffInvoices(page=staffInvoicePage) {
 if(!hasPermission('invoices'))return;
 const tbody=document.getElementById('staffInvoiceTableBody');if(!tbody)return;
 const sequence=++staffInvoiceLoadSequence,owner=staffInvoiceFolderOwner(),folder=staffInvoiceSelectedFolder();
 staffInvoicePage=Math.max(1,Number.isSafeInteger(Number(page))?Number(page):1);
 ensureStaffInvoiceCompanyFolders()?.refresh();
 tbody.innerHTML='<tr><td colspan="8">Loading invoices…</td></tr>';
 ['staffInvoiceTotal','staffInvoicePaid','staffInvoiceDebt'].forEach(id=>setText(id,'Loading…'));setText('staffInvoicePageInfo','Loading invoices…');
 for(const id of ['staffInvoicePrevious','staffInvoiceNext']){const button=document.getElementById(id);if(button)button.disabled=true;}
 const query=staffInvoiceQuery();query.set('page',String(staffInvoicePage));query.set('limit','25');query.set('sort','date');query.set('direction','asc');if(folder)query.set('folder',folder);
 try{
  const response=await fetch('/api/invoice?'+query,{headers:authHeaders(),credentials:'same-origin',cache:'no-store'}),data=await safeJson(response);
  if(sequence!==staffInvoiceLoadSequence||owner!==staffInvoiceFolderOwner()||folder!==staffInvoiceSelectedFolder())return;
  if(!response.ok||!Array.isArray(data.invoices)||!Number.isSafeInteger(Number(data.total))||Number(data.total)<0)throw new Error(data.message||'Invoices could not be loaded.');
  const total=Number(data.total),rows=data.invoices;staffInvoicePages=Math.max(1,Math.ceil(total/25));
  if(staffInvoicePage>staffInvoicePages)return loadStaffInvoices(staffInvoicePages);
  setText('staffInvoiceTotal',staffInvoiceMoney(data.summary?.total_value));setText('staffInvoicePaid',staffInvoiceMoney(data.summary?.paid_value));setText('staffInvoiceDebt',staffInvoiceMoney(data.summary?.balance_value));
  setText('staffInvoicePageInfo',`${total?((staffInvoicePage-1)*25+1):0}–${Math.min(staffInvoicePage*25,total)} of ${total} matching invoices · Page ${staffInvoicePage} of ${staffInvoicePages}`);
  const previous=document.getElementById('staffInvoicePrevious'),next=document.getElementById('staffInvoiceNext');if(previous)previous.disabled=staffInvoicePage<=1;if(next)next.disabled=staffInvoicePage>=staffInvoicePages;
  tbody.innerHTML=rows.length?rows.map(invoice=>`<tr data-invoice-id="${Number(invoice.id)}"><td><strong>${escapeHtml(invoice.invoice_no||`INV-${invoice.id}`)}</strong></td><td>${escapeHtml(invoice.customer_name||'Company not recorded')}<br><span class="muted-text">${escapeHtml(invoice.customer_email||'Email not recorded')}</span></td><td>${escapeHtml(invoice.rfq_id||'Manual')}</td><td><strong>${escapeHtml(staffInvoiceMoney(invoice.total))}</strong></td><td>${escapeHtml(staffInvoiceMoney(invoice.paid_amount))}</td><td>${escapeHtml(staffInvoiceMoney(invoice.balance_due))}</td><td>${staffStatusBadge(invoice.payment_state||invoice.status)}</td><td><button class="icon-btn" data-vv-action-icon="pdf" type="button" onclick="return openStaffInvoicePdf(${Number(invoice.id)})">PDF</button></td></tr>`).join(''):'<tr><td colspan="8">No invoices match this company folder or search.</td></tr>';
 }catch(error){
  if(sequence!==staffInvoiceLoadSequence||owner!==staffInvoiceFolderOwner()||folder!==staffInvoiceSelectedFolder())return;
  tbody.innerHTML=`<tr><td colspan="8"><p role="alert">${escapeHtml(error.message||'Invoices could not be loaded.')}</p><button type="button" class="secondary-btn" data-vv-action-icon="refresh" onclick="loadStaffInvoices()">Retry invoices</button></td></tr>`;
  ['staffInvoiceTotal','staffInvoicePaid','staffInvoiceDebt'].forEach(id=>setText(id,'Not available'));setText('staffInvoicePageInfo','Invoices are unavailable. Retry to refresh the register.');
 }
}

async function loadStaffCustomers() {
  if (!hasPermission('customers')) return;
  const tbody = document.getElementById('staffCustomerTableBody');
  if (!tbody) return;

  tbody.innerHTML = '<tr><td colspan="7">Loading customers...</td></tr>';

  try {
    const res = await fetch('/api/customers', { headers: { Authorization: `Bearer ${token}` } });
    const data = await safeJson(res);
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="7">${escapeHtml(data.message || 'Failed to load customers')}</td></tr>`;
      return;
    }

    const search = document.getElementById('staffCustomerSearch')?.value || '';
    const rows = (data.customers || []).filter((row) => staffMatchesSearch(row, search, ['company_name', 'contact_name', 'email', 'phone', 'address', 'notes']));

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7">No customers found for this view.</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((customer) => `
      <tr>
        <td><strong>${escapeHtml(customer.company_name || '-')}</strong><br><span class="muted-text">${escapeHtml(customer.address || '')}</span></td>
        <td>${escapeHtml(customer.contact_name || '-')}</td>
        <td>${escapeHtml(customer.email || '-')}</td>
        <td>${escapeHtml(customer.phone || '-')}</td>
        <td>${escapeHtml(customer.order_count || 0)}</td>
        <td><strong>${escapeHtml(formatMoney(customer.total_spend))}</strong></td>
        <td>${escapeHtml(customer.notes || '-')}</td>
      </tr>
    `).join('');
  } catch {
    tbody.innerHTML = '<tr><td colspan="7">Failed to load customers</td></tr>';
  }
}

async function loadStaffSuppliers() {
  if (!hasPermission('suppliers')) return;
  const tbody = document.getElementById('staffSupplierTableBody');
  if (!tbody) return;

  tbody.innerHTML = '<tr><td colspan="7">Loading suppliers...</td></tr>';

  try {
    const res = await fetch('/api/suppliers', { headers: { Authorization: `Bearer ${token}` } });
    const data = await safeJson(res);
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="7">${escapeHtml(data.message || 'Failed to load suppliers')}</td></tr>`;
      return;
    }

    const search = document.getElementById('staffSupplierSearch')?.value || '';
    const rows = (data.suppliers || []).filter((row) => staffMatchesSearch(row, search, ['supplier_name', 'contact_name', 'email', 'phone', 'category', 'payment_terms', 'abn_acn', 'notes']));

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7">No suppliers found for this view.</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((supplier) => `
      <tr>
        <td><strong>${escapeHtml(supplier.supplier_name || '-')}</strong><br><span class="muted-text">${escapeHtml(supplier.address || '')}</span></td>
        <td>${escapeHtml(supplier.contact_name || '-')}<br><span class="muted-text">${escapeHtml(supplier.email || '-')} | ${escapeHtml(supplier.phone || '-')}</span></td>
        <td>${escapeHtml(supplier.category || '-')}</td>
        <td>${escapeHtml(supplier.payment_terms || '-')}</td>
        <td>${escapeHtml(supplier.abn_acn || '-')}</td>
        <td>${Number(supplier.file_count || 0)} files</td>
        <td>${escapeHtml(supplier.notes || '-')}</td>
      </tr>
    `).join('');
  } catch {
    tbody.innerHTML = '<tr><td colspan="7">Failed to load suppliers</td></tr>';
  }
}

function updateStaffMaterialMetrics(type, rows) {
  const prefix = type === 'packaging' ? 'staffPackaging' : 'staffRawMaterial';
  const value = rows.reduce((sum, item) => sum + Number(item.current_value || 0), 0);
  const qty = rows.reduce((sum, item) => sum + Number(item.current_qty || 0), 0);
  const low = rows.filter((item) => Number(item.current_qty || 0) <= Number(item.reorder_level || 0)).length;

  setText(`${prefix}Value`, formatMoney(value));
  setText(`${prefix}Qty`, String(qty));
  setText(`${prefix}Low`, String(low));
}

async function loadStaffMaterials(type) {
  const permission = type === 'packaging' ? 'packaging' : 'raw_material';
  if (!hasPermission(permission)) return;

  const tableId = type === 'packaging' ? 'staffPackagingTableBody' : 'staffRawMaterialTableBody';
  const tbody = document.getElementById(tableId);
  if (!tbody) return;

  tbody.innerHTML = `<tr><td colspan="8">Loading ${type === 'packaging' ? 'packaging' : 'raw material'}...</td></tr>`;

  try {
    const res = await fetch(`/api/materials?type=${encodeURIComponent(type)}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await safeJson(res);
    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="8">${escapeHtml(data.message || 'Failed to load inventory')}</td></tr>`;
      return;
    }

    const rows = data.materials || [];
    staffMaterialCache[type] = rows;
    updateStaffMaterialMetrics(type, rows);

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="8">No ${type === 'packaging' ? 'packaging' : 'raw material'} items yet.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map((item) => {
      const processSheet = item.process_sheet || {};
      const quality = [
        processSheet.visual_condition,
        processSheet.contamination_check,
        processSheet.final_disposition
      ].filter(Boolean).join(' / ') || '-';

      return `
        <tr>
          <td><strong>${escapeHtml(item.item_name || '-')}</strong><br><span class="muted-text">${escapeHtml(item.notes || '')}</span></td>
          <td>${escapeHtml(item.supplier || '-')}</td>
          <td>${escapeHtml(item.reference_code || '-')}</td>
          <td><strong>${escapeHtml(item.current_qty || 0)} ${escapeHtml(item.unit_label || 'units')}</strong><br><span class="muted-text">Input: ${escapeHtml(item.input_qty || 0)}</span></td>
          <td>${escapeHtml(formatMoney(item.unit_price))}</td>
          <td><strong>${escapeHtml(formatMoney(item.current_value))}</strong></td>
          <td>${escapeHtml(quality)}</td>
          <td>Created: ${escapeHtml(item.created_by_name || '-')}<br><span class="muted-text">Updated: ${escapeHtml(item.updated_by_name || '-')}</span></td>
        </tr>
      `;
    }).join('');
  } catch {
    tbody.innerHTML = '<tr><td colspan="8">Failed to load inventory</td></tr>';
  }
}

async function loadStaffCompliance() {
  if (!hasPermission('compliance')) return;
  const list = document.getElementById('staffComplianceList');
  if (!list) return;

  list.innerHTML = '<div class="empty-state">Loading compliance register...</div>';

  try {
    const res = await fetch('/api/compliance', { headers: { Authorization: `Bearer ${token}` } });
    const data = await safeJson(res);
    if (!res.ok) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(data.message || 'Failed to load compliance register')}</div>`;
      return;
    }

    const rows = data.entries || [];
    if (!rows.length) {
      list.innerHTML = '<div class="empty-state">No compliance records yet.</div>';
      return;
    }

    list.innerHTML = rows.map((entry) => `
      <article class="mobile-card announcement-card">
        <div class="section-head">
          <div>
            <h3>${escapeHtml(entry.title || '-')}</h3>
            <p>${escapeHtml(entry.category || '-')} | ${escapeHtml(entry.authority || '-')}</p>
          </div>
          ${staffStatusBadge(entry.status)}
        </div>
        <p><strong>Requirement:</strong> ${escapeHtml(entry.requirement_type || '-')}</p>
        <p><strong>Due / Renewal:</strong> ${escapeHtml(formatShortDate(entry.due_date))} / ${escapeHtml(formatShortDate(entry.renewal_date))}</p>
        <p><strong>Process sheet:</strong> ${entry.process_sheet_required ? 'Required' : 'Not required'} | <strong>Files:</strong> ${Number(entry.files?.length || 0)}</p>
        <p>${escapeHtml(entry.notes || '-')}</p>
        ${staffExternalHttpLink(entry.official_link, 'Open Form')}
      </article>
    `).join('');
  } catch {
    list.innerHTML = '<div class="empty-state">Failed to load compliance register</div>';
  }
}

async function loadStaffCompetitors() {
  if (!hasPermission('competitors')) return;
  const list = document.getElementById('staffCompetitorList');
  if (!list) return;

  list.innerHTML = '<div class="empty-state">Loading competitors...</div>';

  try {
    const res = await fetch('/api/competitors', { headers: { Authorization: `Bearer ${token}` } });
    const data = await safeJson(res);
    if (!res.ok) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(data.message || 'Failed to load competitors')}</div>`;
      return;
    }

    const search = document.getElementById('staffCompetitorSearch')?.value || '';
    const rows = (data.competitors || []).filter((row) => staffMatchesSearch(row, search, ['company_name', 'category', 'country', 'city', 'capabilities', 'materials', 'target_market', 'strength']));

    if (!rows.length) {
      list.innerHTML = '<div class="empty-state">No competitor records found for this view.</div>';
      return;
    }

    list.innerHTML = rows.map((company) => `
      <article class="mobile-card announcement-card">
        <div class="section-head">
          <div>
            <h3>${escapeHtml(company.company_name || '-')}</h3>
            <p>${escapeHtml(company.category || '-')} | ${escapeHtml(company.city || '-')} ${escapeHtml(company.country || '')}</p>
          </div>
          <span class="badge">${escapeHtml(company.source_type || 'tracked')}</span>
        </div>
        <p><strong>Capabilities:</strong> ${escapeHtml(company.capabilities || '-')}</p>
        <p><strong>Materials:</strong> ${escapeHtml(company.materials || '-')}</p>
        <p><strong>Market:</strong> ${escapeHtml(company.target_market || '-')}</p>
        <p><strong>Strength:</strong> ${escapeHtml(company.strength || '-')}</p>
        ${staffExternalHttpLink(company.website, 'Website')}
      </article>
    `).join('');
  } catch {
    list.innerHTML = '<div class="empty-state">Failed to load competitors</div>';
  }
}

function staffExpenseStatusBadge(status) {
  const label = String(status || 'paid').trim() || 'paid';
  return `<span class="status-badge status-${escapeHtml(label.toLowerCase().replace(/\s+/g, '-'))}">${escapeHtml(label)}</span>`;
}

function changeStaffExpensePage(delta) {
  loadStaffExpenses(Math.max(1, staffExpensePage + delta));
}

async function loadStaffExpenses(page = staffExpensePage) {
  if (!hasPermission('expenses')) return;

  const tbody = document.getElementById('staffExpenseTableBody');
  if (!tbody) return;

  staffExpensePage = Math.max(Number(page || 1), 1);
  staffExpenseLimit = Number(document.getElementById('staffExpensePageSize')?.value || staffExpenseLimit || 25);
  const search = document.getElementById('staffExpenseSearch')?.value.trim() || '';
  const params = new URLSearchParams({
    page: staffExpensePage,
    limit: staffExpenseLimit,
    search
  });

  tbody.innerHTML = '<tr><td colspan="9">Loading expenses...</td></tr>';

  try {
    const res = await fetch(`/api/expenses?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await safeJson(res);

    if (!res.ok) {
      tbody.innerHTML = `<tr><td colspan="9">${escapeHtml(data.message || 'Failed to load expenses')}</td></tr>`;
      return;
    }

    const rows = data.expenses || [];
    const summary = data.summary || {};
    const totalRows = Number(data.total || rows.length || 0);
    const currentPage = Number(data.page || staffExpensePage);
    const currentLimit = Number(data.limit || staffExpenseLimit);

    setText('staffExpenseListTotal', formatMoney(summary.total_expense));
    setText('staffExpenseListGst', formatMoney(summary.gst_paid));
    setText('staffExpenseListCount', String(summary.expense_count || totalRows || 0));

    const info = document.getElementById('staffExpensePageInfo');
    if (info) {
      const start = totalRows ? ((currentPage - 1) * currentLimit) + 1 : 0;
      const end = Math.min(currentPage * currentLimit, totalRows);
      info.textContent = `Showing ${start}-${end} of ${totalRows} entries`;
    }

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="9">No expenses found for this view.</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((expense) => `
      <tr>
        <td>${escapeHtml(formatShortDate(expense.expense_date))}</td>
        <td>
          <strong>${escapeHtml(expense.supplier_name || '-')}</strong><br>
          <span class="muted-text">${escapeHtml(expense.description || '-')}</span>
        </td>
        <td>${escapeHtml(expense.category || '-')}</td>
        <td>${escapeHtml(expense.invoice_no || '-')}</td>
        <td>${escapeHtml(formatMoney(expense.amount_ex_gst))}</td>
        <td>${escapeHtml(formatMoney(expense.gst_amount))}</td>
        <td><strong>${escapeHtml(formatMoney(expense.total_amount))}</strong></td>
        <td>${staffExpenseStatusBadge(expense.status)}</td>
        <td>${Number(expense.file_count || 0) ? `${escapeHtml(expense.file_count)} attached` : '<span class="muted-text">No file</span>'}</td>
      </tr>
    `).join('');
  } catch {
    tbody.innerHTML = '<tr><td colspan="9">Failed to load expenses</td></tr>';
  }
}

function setPermissionVisibility(selector, allowed) {
  document.querySelectorAll(selector).forEach((el) => {
    if (el.classList.contains('page-section')) {
      if (!allowed) el.classList.add('hidden-section');
      return;
    }

    el.classList.toggle('hidden-section', !allowed);
  });
}

function toDateOnly(value) {
  return value ? String(value).slice(0, 10) : '';
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

let staffTimesheetTimezone=null;
function weekRangeFor(value){return VoxelStaffTimesheets.week(value);}
function monthRangeFor(value){return VoxelStaffTimesheets.month(value);}
function groupRows(rows,rangeFactory){return VoxelStaffTimesheets.group(rows,rangeFactory);}
function staffTimesheetRow(row){
 const state={VERIFIED:'Verified',REVIEW_REQUIRED:'Review required',OPEN:'In progress',EXCLUDED:'Excluded',NO_WORK:'No worked time'}[row.verification_status]||'Verification unavailable';
 const checkIn = window.VoxelAttendanceLocation?.mapLink?.(row.check_in_location, 'CHECK_IN');
 const checkOut = window.VoxelAttendanceLocation?.mapLink?.(row.check_out_location, 'CHECK_OUT');
 return `<tr><td>${escapeHtml(VoxelStaffTimesheets.dateLabel(row.allocated_work_date||row.work_date))}</td><td>${escapeHtml(VoxelStaffTimesheets.clock(row.clock_in,staffTimesheetTimezone))}${checkIn ? `<br>${checkIn}` : ''}</td><td>${escapeHtml(row.verification_status==='OPEN'?'In progress':VoxelStaffTimesheets.clock(row.clock_out,staffTimesheetTimezone))}${checkOut ? `<br>${checkOut}` : ''}</td><td>${escapeHtml(VoxelStaffTimesheets.breaks(row))}</td><td>${escapeHtml(VoxelStaffTimesheets.worked(row))}</td><td>${escapeHtml(state)}${row.review_reasons?.length?`<small>${escapeHtml(row.review_reasons.map(code=>window.VoxelAttendanceClock?.explain(code)||'Review source attendance').join(' '))}</small>`:''}</td><td>${escapeHtml(row.notes||'—')}</td></tr>`;
}
function renderGroupedTimesheets(container,groups,type){
 if(!container)return;
 if(!groups.length){container.innerHTML=`<div class="empty-state">Your ${type} timesheet history will appear here after your first shift.</div>`;return;}
 container.innerHTML=groups.map(group=>`<section class="timesheet-group"><div class="timesheet-group-head"><div><h3>${escapeHtml(type==='monthly'?group.label:'Week: '+group.label)}</h3><p>${escapeHtml(type==='monthly'?group.range:group.label)} · ${escapeHtml(staffTimesheetTimezone||'Workplace timezone unavailable')}</p>${group.reviewCount?`<p>${group.reviewCount} source ${group.reviewCount===1?'session needs':'sessions need'} review. Unverified work is excluded.</p>`:''}</div><div class="timesheet-total">${group.totalHours===null?'Verification unavailable':escapeHtml(group.totalHours.toFixed(2))+' verified hrs'}</div>${type==='weekly'&&group.start?`<button type="button" class="secondary-btn" data-vv-action-icon="calendar" data-staff-week="${escapeHtml(group.start)}">Open week</button>`:''}</div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Clock in</th><th>Clock out</th><th>Recorded break</th><th>Verified work</th><th>Source status</th><th>Notes</th></tr></thead><tbody>${group.rows.map(staffTimesheetRow).join('')}</tbody></table></div></section>`).join('');
 container.querySelectorAll('[data-staff-week]').forEach(button=>button.onclick=()=>selectStaffTimesheetWeek(button.dataset.staffWeek));
}
let selectedStaffTimesheetWeek='',staffTimesheetSelectionEpoch=0;
function markStaffTimesheetWeekLoading(){
 staffTimesheetSelectionEpoch++;timesheetLoadSequence++;currentWeekTimesheet=null;
 renderCurrentTimesheetWorkflow(null,null,{unavailable:true});setText('currentTimesheetStatus','Loading');setText('currentWeekRange','Loading the selected reporting week…');setText('timesheetSubmitReason','Wait for the selected week to load before submitting.');
 for(const id of ['weekHoursCount','timesheetRecordedSignal','timesheetApprovedSignal','timesheetVarianceSignal'])setText(id,'—');
 const tbody=document.getElementById('timesheetTableBody');if(tbody)tbody.innerHTML='<tr><td colspan="7">Loading the selected reporting week…</td></tr>';
}
function selectCurrentStaffTimesheetWeek(){selectedStaffTimesheetWeek='';markStaffTimesheetWeekLoading();return loadTimesheet();}
function selectStaffTimesheetWeek(value){
 const week=VoxelStaffTimesheets.week(value);if(!week.start)return;
 selectedStaffTimesheetWeek=week.start;markStaffTimesheetWeekLoading();const input=document.getElementById('staffTimesheetWeek');if(input)input.value=week.start;
 void loadTimesheet();document.getElementById('timesheetSection')?.scrollIntoView({block:'start'});
}
function shiftStaffTimesheetWeek(days){const current=document.getElementById('staffTimesheetWeek')?.value;const date=VoxelStaffTimesheets.move(current,days);if(date)selectStaffTimesheetWeek(date);}
async function openStaffTimesheetPdf(download=false){
 const week=VoxelStaffTimesheets.calendar(document.getElementById('staffTimesheetWeek')?.value);
 if(!week)return showToast('Select and load a reporting week first.',{kind:'error'});
 const buttons=document.querySelectorAll('[data-staff-week-pdf]');if([...buttons].some(button=>button.dataset.busy==='true'))return;
 buttons.forEach(button=>{button.disabled=true;button.dataset.busy='true';});
 try{await window.VoxelOperations.openPdf('/api/attendance/timesheets/week/pdf?week_start='+encodeURIComponent(week)+(download?'':'&disposition=inline'),{download});}
 catch(error){showToast(error.message||'The verified weekly PDF could not be loaded. Review source attendance and retry.',{kind:'error'});}
 finally{buttons.forEach(button=>{button.disabled=false;delete button.dataset.busy;});}
}


function installMobileShellControls() {
  document.querySelectorAll('[data-mobile-menu-action]').forEach((control) => {
    if (control.dataset.mobileMenuBound === 'true') return;
    control.dataset.mobileMenuBound = 'true';
    control.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const action = control.dataset.mobileMenuAction;
      if (action === 'close') toggleMobileMenu(false);
      else if (action === 'open') toggleMobileMenu(true);
      else toggleMobileMenu();
    });
  });

  const sidebar = document.getElementById('primarySidebar');
  if (sidebar) sidebar.setAttribute('aria-hidden', isMobileShellViewport() ? 'true' : 'false');
}

function showToast(message, outcome = {}) {
  window.VoxelFeedback?.notify(message, typeof outcome === 'string' ? {kind:outcome} : outcome);
}

function showAppNotificationBanner(title, body, variant = 'info') {
  let banner = document.getElementById('appNotificationBanner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'appNotificationBanner';
    banner.className = 'app-notification-banner';
    banner.innerHTML = `
      <div class="app-notification-icon">VV</div>
      <div class="app-notification-copy">
        <strong></strong>
        <span></span>
      </div>
    `;
    document.body.appendChild(banner);
  }

  banner.className = `app-notification-banner ${variant}`;
  banner.querySelector('strong').textContent = title || 'Voxel Veda';
  banner.querySelector('span').textContent = body || '';
  banner.classList.add('show');
  clearTimeout(window.__voxelBannerTimer);
  window.__voxelBannerTimer = setTimeout(() => banner.classList.remove('show'), 5200);
}

function sendNativeMobileNotification(title, body) {
  if (!window.VoxelVedaNative || typeof window.VoxelVedaNative.notify !== 'function') return false;
  window.VoxelVedaNative.notify(String(title || 'Voxel Veda'), String(body || 'New operation alert'));
  return true;
}

function showStaffDialog(title,bodyHtml,onPrimary,primaryText='Save',options={}){
 document.querySelector('#staffDialogBackdrop .dialog-panel')?.classList.remove('workflow-dialog','procurement-dialog');
 return window.VoxelDialog?.open({id:'staff-record-dialog',backdrop:'staffDialogBackdrop',title:'staffDialogTitle',body:'staffDialogBody',primary:'staffDialogPrimaryBtn',secondary:'staffDialogCancelBtn',heading:title,html:bodyHtml,onPrimary,primaryText,onClosed:()=>{stopShiftQrScanner();document.body.classList.remove('staff-dialog-open','shift-qr-dialog-open');document.getElementById('staffDialogBackdrop')?.classList.remove('shift-qr-dialog-backdrop');document.querySelector('#staffDialogBackdrop .dialog-panel')?.classList.remove('shift-qr-dialog-panel','workflow-dialog','procurement-dialog');},...options});
}
function hideStaffDialog(user=false){return window.VoxelDialog?.close('staff-record-dialog',{user:user===true});}
function closeStaffDialog(event){if(event?.target?.id==='staffDialogBackdrop')hideStaffDialog(true);}

function pickMessage(messages) {
  return messages[Math.floor(Math.random() * messages.length)];
}

function dailyMessage(messages, purpose = 'shift') {
  const today = new Date();
  const key = `${today.getFullYear()}-${today.getMonth() + 1}-${today.getDate()}-${purpose}`;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) % 100000;
  }
  return messages[hash % messages.length];
}

function initialsFromName(name, fallback = 'V') {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return fallback;
  return parts.slice(0, 2).map((part) => part[0]).join('').toUpperCase();
}

function titleCase(value) {
  return String(value || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

async function requestNotificationPermission() {
  if (!('Notification' in window)) return false;

  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;

  const permission = await Notification.requestPermission();
  return permission === 'granted';
}

async function sendShiftNotification(title, body) {
  if (sendNativeMobileNotification(title, body)) return;
  showAppNotificationBanner(title, body, 'success');
  const allowed = await requestNotificationPermission();

  if (!allowed) return;

  new Notification(title, {
    body,
    icon: '/Frame 1.png?v=20260703-brand'
  });
}

async function sendStaffNotification(title, body) {
  if (sendNativeMobileNotification(title, body)) return;
  showAppNotificationBanner(title, body, 'info');
  const allowed = await requestNotificationPermission();
  if (!allowed) return;

  new Notification(title, {
    body,
    icon: '/Frame 1.png?v=20260703-brand'
  });
}

function installAccessDeniedHandler() {
  if (window.__voxelAccessDeniedInstalled) return;
  window.__voxelAccessDeniedInstalled = true;
  const nativeFetch = window.fetch.bind(window);

  window.fetch = async (...args) => {
    const res = await nativeFetch(...args);
    if (res.status === 403) {
      res.clone().json().then((data) => {
        if (data?.accessDenied) {
          const message = data.message || "You don't have access to input or change data in this section. Please contact admin.";
          showToast(message, {kind:'error'});
          sendStaffNotification('Access not enabled', message);
        }
      }).catch(() => {});
    }
    return res;
  };
}

function announcementBadgeClass(priority) {
  const clean = String(priority || 'normal').toLowerCase();
  if (clean === 'urgent') return 'badge danger-badge';
  if (clean === 'high') return 'badge active-badge';
  return 'badge';
}

function renderAnnouncements(rows) {
  const list = document.getElementById('announcementList');
  const panel = document.getElementById('announcementPanel');
  if (!list) return;

  if (!rows.length) {
    panel?.classList.add('hidden-section');
    list.innerHTML = '';
    return;
  }

  panel?.classList.remove('hidden-section');
  list.innerHTML = rows.map((item) => `
    <div class="mobile-card announcement-card">
      <div class="section-head">
        <div>
          <h3>${escapeHtml(item.title)}</h3>
          <p>${escapeHtml(item.message)}</p>
        </div>
        <span class="${announcementBadgeClass(item.priority)}">${escapeHtml(item.priority || 'normal')}</span>
      </div>
      <p class="muted-text">Visible until ${escapeHtml(formatShortDate(item.expires_at))}</p>
    </div>
  `).join('');
}

async function notifyNewAnnouncements(rows) {
  const currentIds = new Set(rows.map((item) => Number(item.id)));

  if (!firstAnnouncementLoad) {
    const newItems = rows.filter((item) => !lastAnnouncementIds.has(Number(item.id)));
    for (const item of newItems) {
      showToast(`New announcement: ${item.title}`, {kind:'info'});
      await sendStaffNotification(item.title, item.message);
    }
  }

  lastAnnouncementIds = currentIds;
  firstAnnouncementLoad = false;
}

async function loadAnnouncements() {
  const list = document.getElementById('announcementList');
  if (!list) return;

  try {
    const res = await fetch('/api/tasks/announcements/my', {
      headers: { Authorization: `Bearer ${token}` }
    });

    const data = await safeJson(res);

    if (!res.ok) {
      document.getElementById('announcementPanel')?.classList.add('hidden-section');
      list.innerHTML = '';
      return;
    }

    const rows = data.announcements || [];
    renderAnnouncements(rows);
    await notifyNewAnnouncements(rows);
  } catch {
    document.getElementById('announcementPanel')?.classList.add('hidden-section');
    list.innerHTML = '';
  }
}


function staffAutoClockNote(note) {
  return /(^|\s)A(\s|$)|auto clock-out after 12 hours/i.test(String(note || ''));
}

async function checkAutoClockOutNotification(attendance) {
  if (!attendance?.clock_in || !attendance.clock_out || !staffAutoClockNote(attendance.notes)) return;
  const reminderKey = String(attendance.id || attendance.clock_out || attendance.clock_in);
  if (localStorage.getItem('twelveHourAutoClockOutAttendanceId') === reminderKey) return;

  localStorage.setItem('twelveHourAutoClockOutAttendanceId', reminderKey);
  const message = 'Your shift reached 12 hours and was closed automatically.';
  showToast(message, {kind:'info'});
  showShiftDialog(
    'Shift Auto Closed',
    message,
    'Please review your timesheet and contact admin if anything needs correction.'
  );
  await sendShiftNotification('Shift auto clocked-out', message);
}

async function checkTenHourReminder(attendance) {
  if (!attendance?.clock_in || attendance.clock_out) {
    tenHourReminderShown = false;
    localStorage.removeItem('tenHourReminderAttendanceId');
    return;
  }

  const clockInTime = new Date(attendance.clock_in).getTime();
  const elapsedMinutes = Math.floor((Date.now() - clockInTime) / 60000);
  const reminderKey = String(attendance.id || attendance.clock_in);

  if (
    elapsedMinutes >= 600 &&
    elapsedMinutes < 720 &&
    localStorage.getItem('tenHourReminderAttendanceId') !== reminderKey
  ) {
    tenHourReminderShown = true;
    localStorage.setItem('tenHourReminderAttendanceId', reminderKey);
    showToast('You have completed 10 hours. Please remember to clock out when your shift is finished.', {kind:'info'});
    showShiftDialog(
      '10 Hour Shift Reminder',
      'You have completed 10 hours. Please wrap up safely and remember to clock out when your shift is finished.',
      'Your shift will auto clock-out at 12 hours if it is still open.'
    );
    await sendShiftNotification(
      '10 hour shift reminder',
      'You are still clocked in. Please clock out when your shift is finished.'
    );
    return;
  }

  if (tenHourReminderShown && elapsedMinutes >= 720) {
    tenHourReminderShown = false;
  }
}

function showShiftDialog(title, message, subtext) {
  const dialog = document.getElementById('shiftDialog');
  const titleEl = document.getElementById('shiftTitle');
  const messageEl = document.getElementById('shiftMessage');
  const subtextEl = document.getElementById('shiftSubtext');

  if (!dialog || !titleEl || !messageEl || !subtextEl) {
    showToast(message, {kind:'info'});
    return;
  }

  showStaffDialog(title,`<p>${escapeHtml(message)}</p><p class="status-note">${escapeHtml(subtext||'')}</p>`,hideStaffDialog,'Close',{mode:'readonly',name:'shift-update'});
}

function updateShiftButtons(attendance) {
  const clockInBtn = document.getElementById('clockInBtn');
  const clockOutBtn = document.getElementById('clockOutBtn');
  const isClockedIn = Boolean(attendance?.clock_in && !attendance?.clock_out);
  currentShiftIsOpen = isClockedIn;

  if (clockInBtn) {
    clockInBtn.style.display = isClockedIn ? 'none' : 'inline-block';
  }

  if (clockOutBtn) {
    clockOutBtn.style.display = isClockedIn ? 'inline-block' : 'none';
  }
}

function openMissionShiftScanner() {
  openShiftQrScanner(currentShiftIsOpen ? 'out' : 'in');
}

function stopShiftQrScanner() {
  document.getElementById('shiftQrVideo')?.classList.remove('camera-active');
  if (shiftQrScannerTimer) {
    clearInterval(shiftQrScannerTimer);
    shiftQrScannerTimer = null;
  }

  if (shiftQrScannerStream) {
    shiftQrScannerStream.getTracks().forEach((track) => track.stop());
    shiftQrScannerStream = null;
  }
}

function normalizeShiftQrToken(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  try {
    const parsed = new URL(raw);
    return parsed.searchParams.get('shift_qr_token')
      || parsed.searchParams.get('qr_token')
      || parsed.searchParams.get('token')
      || raw;
  } catch (_) {
    return raw;
  }
}

function loadExternalScript(src) {
  const attendanceDecoder = src === '/vendor/jsQR.js';
  return new Promise((resolve, reject) => {
    let script = document.querySelector(`script[src="${src}"]`);
    if (attendanceDecoder && script?.dataset.decoderLoadState === 'failed') {
      script.remove();
      script = null;
    }
    const created = !script;
    if (!script) {
      script = document.createElement('script');
      script.src = src;
      script.async = true;
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      script.removeEventListener('load', loaded);
      script.removeEventListener('error', failed);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        if (attendanceDecoder) {
          script.dataset.decoderLoadState = 'failed';
          script.remove();
        }
        reject(error);
      } else {
        script.dataset.loaded = 'true';
        if (attendanceDecoder) script.dataset.decoderLoadState = 'loaded';
        resolve();
      }
    };
    const failed = () => finish(Object.assign(new Error('QR decoder download failed. Retry camera to try again.'), { code: attendanceDecoder ? 'QR_DECODER_LOAD_FAILED' : 'EXTERNAL_SCRIPT_LOAD_FAILED' }));
    const loaded = () => {
      if (attendanceDecoder && typeof window.jsQR !== 'function') { failed(); return; }
      finish();
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('QR decoder loading timed out. Retry camera to try again.'), { code: attendanceDecoder ? 'QR_DECODER_LOAD_FAILED' : 'EXTERNAL_SCRIPT_LOAD_FAILED' })), 8000);
    script.addEventListener('load', loaded, { once: true });
    script.addEventListener('error', failed, { once: true });
    if (script.dataset.loaded === 'true' || attendanceDecoder && typeof window.jsQR === 'function') { loaded(); return; }
    if (attendanceDecoder) script.dataset.decoderLoadState = 'loading';
    if (created) document.head.appendChild(script);
  });
}

async function getShiftQrDecoder() {
  if ('BarcodeDetector' in window) {
    return {
      type: 'native',
      detector: new BarcodeDetector({ formats: ['qr_code'] })
    };
  }

  if (!shiftQrDecoderPromise) {
    shiftQrDecoderPromise = loadExternalScript('/vendor/jsQR.js');
  }

  const loading = shiftQrDecoderPromise;
  try { await loading; }
  catch (error) {
    if (shiftQrDecoderPromise === loading) shiftQrDecoderPromise = null;
    throw error;
  }

  if (typeof window.jsQR !== 'function') {
    throw new Error('QR decoder unavailable');
  }

  return { type: 'canvas' };
}

async function detectShiftQr(video, decoder) {
  if (decoder.type === 'native') {
    const codes = await decoder.detector.detect(video);
    return codes?.[0]?.rawValue || '';
  }

  const width = video.videoWidth || 640;
  const height = video.videoHeight || 480;
  if (!width || !height) return '';

  shiftQrScannerCanvas ||= document.createElement('canvas');
  shiftQrScannerCanvas.width = width;
  shiftQrScannerCanvas.height = height;
  const ctx = shiftQrScannerCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);
  const code = window.jsQR(imageData.data, width, height, { inversionAttempts: 'attemptBoth' });
  return code?.data || '';
}

async function openShiftQrCameraStream() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      },
      audio: false
    });
  } catch (err) {
    document.querySelector('video')?.classList.remove('camera-active');
    const message = String(err?.name || err?.message || '').toLowerCase();
    if (message.includes('notfound') || message.includes('overconstrained') || message.includes('constraint')) {
      return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    throw err;
  }
}

function setShiftQrPermissionActions(visible) {
  const actions = document.getElementById('shiftQrPermissionActions');
  if (actions) actions.classList.toggle('hidden-section', !visible);
}

async function startShiftQrCamera(mode) {
  const statusEl = document.getElementById('shiftQrScanStatus');
  const video = document.getElementById('shiftQrVideo');

  if (!video) return;

  if (!navigator.mediaDevices?.getUserMedia) {
    if (statusEl) statusEl.innerText = 'Camera unavailable.';
    setShiftQrPermissionActions(true);
    return;
  }

  try {
    stopShiftQrScanner();
    setShiftQrPermissionActions(false);
    if (statusEl) statusEl.innerText = 'Requesting camera access...';
    shiftQrScannerStream = await openShiftQrCameraStream();
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('autoplay', '');
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    document.querySelector('video')?.classList.remove('camera-active');
    video.srcObject = shiftQrScannerStream;
    await video.play();
    video.classList.add('camera-active');

    if (statusEl) statusEl.innerText = 'Calibrating scanner...';
    const decoder = await getShiftQrDecoder();
    setShiftQrPermissionActions(false);
    if (statusEl) statusEl.innerText = 'Scanning live QR...';

    shiftQrScannerTimer = setInterval(async () => {
      try {
        const value = await detectShiftQr(video, decoder);
        if (!value) return;
        stopShiftQrScanner();
        if (statusEl) statusEl.innerText = 'Verifying secure token...';
        await submitShiftQr(mode, normalizeShiftQrToken(value));
      } catch (_) {
        if (statusEl) statusEl.innerText = 'Scanning live QR...';
      }
    }, 650);
  } catch (err) {
    document.querySelector('video')?.classList.remove('camera-active');
    const message = String(err?.name || err?.message || '').toLowerCase();
    if (statusEl) {
      if (message.includes('notallowed') || message.includes('permission')) {
        statusEl.innerText = 'Camera permission is required for QR verification.';
        setShiftQrPermissionActions(true);
      } else if (message.includes('decoder') || message.includes('script')) {
        statusEl.innerText = 'QR decoder unavailable.';
        setShiftQrPermissionActions(true);
      } else {
        statusEl.innerText = 'Scanner offline.';
        setShiftQrPermissionActions(true);
      }
    }
  }
}

function openShiftQrScanner(mode) {
  activeShiftQrMode = mode === 'out' ? 'out' : 'in';

  showStaffDialog(``, `
    <div class="shift-scan-panel simple-shift-scanner vv-plain-qr-scanner">
      <div class="shift-scan-camera" aria-label="Live QR camera preview">
        <video id="shiftQrVideo" autoplay playsinline webkit-playsinline muted></video>
        <div class="shift-scan-reticle"></div>
      </div>
      <strong id="shiftQrScanStatus" class="shift-scan-status-text">Opening camera...</strong>
      <div id="shiftQrPermissionActions" class="shift-camera-actions hidden-section">
        <button class="primary-btn" type="button" onclick="return startShiftQrCamera(activeShiftQrMode)">Allow Camera</button>
      </div>
    </div>
  `);

  document.body.classList.add('shift-qr-dialog-open');
  document.getElementById('staffDialogBackdrop')?.classList.add('shift-qr-dialog-backdrop');
  document.querySelector('#staffDialogBackdrop .dialog-panel')?.classList.add('shift-qr-dialog-panel');
  startShiftQrCamera(activeShiftQrMode);
}

async function submitAuthorizedShiftException() {
  if (!canUseQrException()) {
    showToast('Authorized exception is not enabled for your account.', {kind:'info'});
    return;
  }
  await submitShiftQr(activeShiftQrMode, '');
}

async function submitShiftQr(mode, qrToken) {
  const ok = mode === 'out'
    ? await clockOut(qrToken)
    : await clockIn(qrToken);

  if (ok) hideStaffDialog();
}

function hideShiftDialog() {
  if(window.VoxelDialog?.active?.name==='shift-update')hideStaffDialog(true);
  document.getElementById('shiftDialog')?.classList.remove('active');
}

function closeShiftDialog(event) {
  if (event?.target?.id === 'shiftDialog') hideShiftDialog();
}

/* ================= NAVIGATION ================= */

function setupStaffNavigation() {
  document.querySelectorAll('.nav-btn[data-section]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.section;

      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');

      document.querySelectorAll('.page-section').forEach((section) => {
        section.classList.add('hidden-section');
      });

      document.getElementById(target)?.classList.remove('hidden-section');

      if (target === 'staffRfqSection') loadStaffRfqs();
      if (target === 'staffInvoiceSection') loadStaffInvoices();
      if (target === 'staffCustomerSection') loadStaffCustomers();
      if (target === 'staffSupplierSection') loadStaffSuppliers();
      if (target === 'stockInSection') loadStaffStock();
      if (target === 'stockOutSection') loadStaffStockOut();
      if (target === 'rawMaterialSection') loadStaffMaterials('raw_material');
      if (target === 'packagingSection') loadStaffMaterials('packaging');
      if (target === 'staffExpenseSection') loadStaffExpenses(1);
      if (target === 'staffComplianceSection') loadStaffCompliance();
      if (target === 'staffCompetitorSection') loadStaffCompetitors();
      if (target === 'meetingsSection') loadMyMeetings();
      if (target === 'rosterSection') loadMyRoster();
      if (target === 'staffTrashSection') loadStaffTrash(1);
      if (target === 'approvalsSection') window.VoxelWorkflowUI?.load();
      if (target === 'procurementSection') window.VoxelProcurementUI?.load();
      toggleMobileMenu(false);
    });
  });
}

function goStaffSection(sectionId) {
  document.querySelector(`[data-section="${sectionId}"]`)?.click();
}

async function refreshGrantedStaffData() {
  const jobs = [];
  if (hasPermission('rfqs')) jobs.push(loadStaffRfqs());
  if (hasPermission('invoices')) jobs.push(loadStaffInvoices());
  if (hasPermission('customers')) jobs.push(loadStaffCustomers());
  if (hasPermission('suppliers')) jobs.push(loadStaffSuppliers());
  if (hasPermission('stock_in')) jobs.push(loadStaffStock());
  if (hasPermission('stock_out')) jobs.push(loadStaffStockOut());
  if (hasPermission('raw_material')) jobs.push(loadStaffMaterials('raw_material'));
  if (hasPermission('packaging')) jobs.push(loadStaffMaterials('packaging'));
  if (hasPermission('expenses')) jobs.push(loadStaffExpenses(staffExpensePage));
  if (hasPermission('compliance')) jobs.push(loadStaffCompliance());
  if (hasPermission('competitors')) jobs.push(loadStaffCompetitors());
  if (hasPermission('meetings')) jobs.push(loadMyMeetings());
  if (hasPermission('roster')) jobs.push(loadMyRoster());
  if (hasPermission('procurement')) jobs.push(window.VoxelProcurementUI?.load());
  await Promise.allSettled(jobs);
}

async function refreshVisibleStaffSection() {
  const visible = Array.from(document.querySelectorAll('.page-section'))
    .find((section) => !section.classList.contains('hidden-section'));
  const id = visible?.id;

  if (id === 'staffRfqSection') return loadStaffRfqs();
  if (id === 'staffInvoiceSection') return loadStaffInvoices();
  if (id === 'staffCustomerSection') return loadStaffCustomers();
  if (id === 'staffSupplierSection') return loadStaffSuppliers();
  if (id === 'rawMaterialSection') return loadStaffMaterials('raw_material');
  if (id === 'packagingSection') return loadStaffMaterials('packaging');
  if (id === 'staffComplianceSection') return loadStaffCompliance();
  if (id === 'staffCompetitorSection') return loadStaffCompetitors();
  if (id === 'stockInSection') return loadStaffStock();
  if (id === 'stockOutSection') return loadStaffStockOut();
  if (id === 'staffExpenseSection') return loadStaffExpenses(staffExpensePage);
  if (id === 'staffTrashSection') return loadStaffTrash(staffTrashState.page);
  if (id === 'approvalsSection') return window.VoxelWorkflowUI?.load() || Promise.resolve();
  if (id === 'procurementSection') return window.VoxelProcurementUI?.load() || Promise.resolve();
  return Promise.resolve();
}

function openStaffViewFromUrl() {
  const view = new URLSearchParams(window.location.search).get('view');
  if (!view) return;
  const sections = {
    rfqs: 'staffRfqSection', invoices: 'staffInvoiceSection', customers: 'staffCustomerSection',
    suppliers: 'staffSupplierSection', procurement: 'procurementSection', stock: 'stockInSection', 'stock-in': 'stockInSection',
    'stock-out': 'stockOutSection', 'raw-material': 'rawMaterialSection', packaging: 'packagingSection',
    expenses: 'staffExpenseSection', workforce: 'timesheetSection', timesheets: 'timesheetSection',
    roster: 'rosterSection', meetings: 'meetingsSection', tasks: 'tasksSection',
    compliance: 'staffComplianceSection', competitors: 'staffCompetitorSection',
    forms: 'formsSection', settings: 'profileSection', approvals: 'approvalsSection', trash: 'staffTrashSection'
  };
  if (sections[view]) window.setTimeout(() => goStaffSection(sections[view]), 0);
}

/* ================= STAFF INFO ================= */

async function loadStaffInfo() {
  const staffInfo = document.getElementById('staffInfo');
  const sidebarStaffName = document.getElementById('sidebarStaffName');

  if (!staffInfo) return;

  try {
    const res = await fetch('/api/auth/me', {
      headers: { Authorization: `Bearer ${token}` }
    });

    const data = await safeJson(res);

    if (!res.ok) {
      staffInfo.innerText = data.message || 'Failed to load user';
      if (sidebarStaffName) sidebarStaffName.innerText = 'Staff';
      return null;
    }

    const role = String(data.user.role || '').trim().toLowerCase();
    const user = { ...data.user, role };

    currentUser = user;
    currentRole = role;
    localStorage.setItem('user', JSON.stringify(user));
    localStorage.setItem('role', role);
    applyPermissionUI();
    loadWorkHubModules();

    if (['admin', 'super_admin'].includes(role)) {
      window.location.href = '/admin';
      return null;
    }

    staffInfo.innerText = `${user.name} | ${user.email} | ${role}`;

    if (sidebarStaffName) {
      sidebarStaffName.innerText = user.name || 'Staff User';
    }

    renderStaffProfile(user);

    if (hasPermission('stock')) {
      await loadStaffStock();
      await loadStaffStockOut();
    }

    return user;
  } catch {
    if (!redirectingToLogin) {
      staffInfo.innerText = 'Server error loading staff info';
      if (sidebarStaffName) sidebarStaffName.innerText = 'Staff';
    }
    return null;
  }
}

function renderStaffProfile(user) {
  const displayName = user.name || 'Staff User';
  const username = user.username || user.email || 'staff';
  const roleLabel = titleCase(user.role || 'staff');
  const initials = initialsFromName(displayName);

  const mappings = {
    profileName: displayName,
    profileFullName: displayName,
    profileUsername: `@${username}`,
    profileEmail: user.email || '-',
    profileRole: roleLabel,
    profileRoleBadge: roleLabel,
    sidebarProfileName: displayName,
    sidebarProfileUsername: `@${username}`,
    sidebarProfileRole: roleLabel
  };

  Object.entries(mappings).forEach(([id, value]) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  });

  document.querySelectorAll('#profileAvatar, #sidebarAvatar').forEach((el) => {
    if (window.VoxelAvatar) window.VoxelAvatar.mount(el, { self: true, name: displayName });
    else el.textContent = initials;
  });
}

/* ================= TASKS ================= */

function taskDisplayStatus(task) {
  const due = task.due_date ? String(task.due_date).slice(0, 10) : '';
  const status = String(task.status || 'pending').toLowerCase();

  if (status !== 'done' && due && due < todayISO()) {
    return 'overdue';
  }

  return status;
}

function taskBadgeClass(status) {
  if (status === 'done') return 'badge';
  if (status === 'overdue') return 'badge danger-badge';
  if (status === 'in_progress') return 'badge active-badge';
  return 'badge';
}

function buildTaskCard(task) {
  const status = taskDisplayStatus(task);
  const due = task.due_date ? String(task.due_date).slice(0, 10) : '-';

  let actions = '';

  if (status !== 'done') {
    actions += `
      <button class="secondary-btn" data-vv-action-icon="start" onclick="return updateMyTaskStatus(${Number(task.id)}, 'in_progress')">
        Start / In Progress
      </button>

      <button class="primary-btn" data-vv-action-icon="complete" onclick="return updateMyTaskStatus(${Number(task.id)}, 'done')">
        Mark Done
      </button>

      <button class="secondary-btn" data-vv-action-icon="restore" onclick="return updateMyTaskStatus(${Number(task.id)}, 'pending')">
        Not Complete
      </button>
    `;
  } else {
    actions += `<span class="badge">Completed</span>`;
  }

  return `
    <div class="mobile-card">
      <h3>${escapeHtml(task.title)}</h3>
      <p><strong>Description:</strong> ${escapeHtml(task.description || '-')}</p>
      <p><strong>Priority:</strong> ${escapeHtml(task.priority || 'medium')}</p>
      <p><strong>Due Date:</strong> ${escapeHtml(due)}</p>
      <span class="${taskBadgeClass(status)}">${escapeHtml(status)}</span>

      <div class="card-actions vv-action-toolbar">
        ${actions}
      </div>
    </div>
  `;
}

function updateTaskCounters(tasks) {
  const todayCountEl = document.getElementById('todayTaskCount');
  const overdueCountEl = document.getElementById('overdueTaskCount');
  const alertDueEl = document.getElementById('taskAlertDueCount');
  const alertOverdueEl = document.getElementById('taskAlertOverdueCount');

  const today = todayISO();

  const todayCount = tasks.filter((task) => {
    const due = task.due_date ? String(task.due_date).slice(0, 10) : '';
    return due === today && String(task.status || '').toLowerCase() !== 'done';
  }).length;

  const overdueCount = tasks.filter((task) => taskDisplayStatus(task) === 'overdue').length;

  if (todayCountEl) todayCountEl.innerText = todayCount;
  if (overdueCountEl) overdueCountEl.innerText = overdueCount;
  if (alertDueEl) alertDueEl.innerText = todayCount;
  if (alertOverdueEl) alertOverdueEl.innerText = overdueCount;
  setText('staffMissionStatus', overdueCount > 0
    ? `${overdueCount} overdue task${overdueCount === 1 ? '' : 's'} need priority attention.`
    : todayCount > 0
      ? `${todayCount} task${todayCount === 1 ? '' : 's'} due today. Keep the flow moving.`
      : 'No urgent task pressure. Stay ready for new work updates.');

  const alertBtn = document.querySelector('.staff-task-alert');
  if (alertBtn) {
    alertBtn.classList.toggle('has-overdue', overdueCount > 0);
    alertBtn.classList.toggle('has-due', todayCount > 0);
  }
}

function notifyNewTasks(tasks) {
  const currentIds = new Set(tasks.map((task) => Number(task.id)));

  if (!firstTaskLoad) {
    const newTasks = tasks.filter((task) => !lastTaskIds.has(Number(task.id)));

    if (newTasks.length > 0) {
      showToast(`${newTasks.length} new task assigned`, {kind:'info'});
      const firstTask = newTasks[0];
      sendStaffNotification('New task assigned', firstTask.title || 'A new task has been assigned to you.');
    }
  }

  lastTaskIds = currentIds;
  firstTaskLoad = false;
}

async function loadMyTasks() {
  const list = document.getElementById('taskList');

  if (!list) return;

  try {
    const res = await fetch('/api/tasks/my', {
      headers: { Authorization: `Bearer ${token}` }
    });

    const data = await safeJson(res);

    if (!res.ok) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(data.message || 'Failed to load tasks')}</div>`;
      return;
    }

    const tasks = data.tasks || [];

    updateTaskCounters(tasks);
    notifyNewTasks(tasks);

    if (!tasks.length) {
      list.innerHTML = `<div class="empty-state">You do not have any assigned tasks yet.</div>`;
      return;
    }

    list.innerHTML = tasks.map(buildTaskCard).join('');
  } catch {
    list.innerHTML = `<div class="empty-state">Server error loading tasks.</div>`;
  }
}

async function updateMyTaskStatus(taskId, status) {
  try {
    const res = await fetch('/api/tasks/status', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        task_id: taskId,
        status
      })
    });

    const data = await safeJson(res);

    if (!res.ok) {
      showToast(data.message || 'Task update failed', {kind:'error'});
      return;
    }

    showToast(data.message || 'Task updated', {kind:'success',httpStatus:res.status});

    await loadMyTasks();
  } catch {
    showToast('Task update failed', {kind:'error'});
  }
}

/* ================= STOCK ================= */

function updateStaffStockMetrics(rows) {
  const valueEl = document.getElementById('staffStockValue');
  const unitsEl = document.getElementById('staffStockUnits');
  const lowEl = document.getElementById('staffLowStockCount');

  const totalValue = rows.reduce((sum, item) => sum + Number(item.current_value || 0), 0);
  const totalUnits = rows.reduce((sum, item) => sum + Number(item.current_unit_qty || 0), 0);
  const lowCount = rows.filter((item) => Number(item.current_unit_qty || 0) <= 5).length;

  if (valueEl) valueEl.innerText = formatMoney(totalValue);
  if (unitsEl) unitsEl.innerText = String(totalUnits);
  if (lowEl) lowEl.innerText = String(lowCount);
}

async function loadStaffStock() {
  if (!hasPermission('stock_in')) return;

  const tbody = document.getElementById('staffStockTableBody');
  if (!tbody) return;
  const canEditStockIn = canInput('stock_in');
  const canIssueStock = canInput('stock_out');

  const search = document.getElementById('staffStockSearch')?.value.trim() || '';
  const res = await fetch(`/api/stock?search=${encodeURIComponent(search)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  const data = await safeJson(res);

  if (!res.ok) {
    tbody.innerHTML = `<tr><td colspan="9">${escapeHtml(data.message || 'Failed to load stock')}</td></tr>`;
    return;
  }

  const rows = data.stock || [];
  staffStockCache = rows;
  updateStaffStockMetrics(rows);

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="9">No stock items yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((item) => `
    <tr>
      <td>${escapeHtml(formatShortDate(item.created_at))}</td>
      <td>
        <strong>${escapeHtml(item.product_name)}</strong><br>
        <span class="muted-text">${escapeHtml(item.category || '-')}</span>
      </td>
      <td>
        <strong>${escapeHtml(item.batch_code || '-')}</strong><br>
        <span>Received: ${escapeHtml(formatShortDate(item.manufacture_date))}</span>
      </td>
      <td>${escapeHtml(item.unit_qty || 0)} pcs</td>
      <td>
        <strong>${escapeHtml(item.current_unit_qty || 0)} pcs</strong><br>
        <span class="muted-text">Issued: ${escapeHtml(item.issued_unit_qty || 0)}</span>
      </td>
      <td>${escapeHtml(formatMoney(item.unit_price))}</td>
      <td><strong>${escapeHtml(formatMoney(item.current_value))}</strong></td>
      <td>
        <strong>Created: ${escapeHtml(item.created_by_name || '-')}</strong><br>
        <span>Updated: ${escapeHtml(item.updated_by_name || '-')}</span>
      </td>
      <td><div class="vv-action-toolbar">
        ${canEditStockIn ? `<button class="icon-btn" data-vv-action-icon="edit" onclick="return openStaffStockDialog(${Number(item.id)})">Edit</button>` : ''}
        ${canIssueStock ? `<button class="icon-btn" data-vv-action-icon="issue" onclick="return openStaffStockOutDialog(${Number(item.id)})">Out</button>` : ''}
        ${!canEditStockIn && !canIssueStock ? '<span class="muted-text">View only</span>' : ''}
      </div></td>
    </tr>
  `).join('');
}

function openStaffStockDialog(stockId = null) {
  if (!canInput('stock_in')) {
    showToast("You don't have access to add or edit stock in. Please contact admin.", {kind:'info'});
    return;
  }

  const item = staffStockCache.find((row) => Number(row.id) === Number(stockId)) || {};

  showStaffDialog(
    stockId ? 'Edit Stock In' : 'Add Stock In',
    `
      <div class="stock-dialog-grid">
        <div class="dialog-card">
          <h4>Part Identity</h4>
          <input id="staffStockProductName" placeholder="Part / Product Name" value="${escapeHtml(item.product_name || '')}" />
          <input id="staffStockCategory" placeholder="Category / Material" value="${escapeHtml(item.category || '')}" />
          <div class="split-grid">
            <input id="staffStockDate" type="date" value="${escapeHtml(formatShortDate(item.manufacture_date) === '-' ? todayISO() : String(item.manufacture_date || '').slice(0, 10))}" />
            <input id="staffStockBatch" placeholder="Reference / Batch Number" value="${escapeHtml(item.batch_code || '')}" />
          </div>
        </div>
        <div class="dialog-card">
          <h4>Quantity & Value</h4>
          <div class="split-grid">
            <input id="staffStockQty" type="number" min="0" placeholder="Unit Quantity" value="${escapeHtml(item.unit_qty || 0)}" oninput="updateStaffStockTotalPreview()" />
            <input id="staffStockPrice" type="number" min="0" step="0.01" placeholder="Unit Price" value="${escapeHtml(item.unit_price || 0)}" oninput="updateStaffStockTotalPreview()" />
          </div>
          <p class="muted-text">Calculated stock value: <strong id="staffStockTotalPreview">${escapeHtml(formatMoney(Number(item.unit_qty || 0) * Number(item.unit_price || 0)))}</strong></p>
          ${stockId ? `<p class="muted-text">Available now: <strong>${escapeHtml(item.current_unit_qty || 0)} pcs</strong></p>` : ''}
        </div>
      </div>
    `,
    async () => {
      const body = {
        id: item.id,
        product_name: document.getElementById('staffStockProductName')?.value.trim(),
        category: document.getElementById('staffStockCategory')?.value.trim(),
        manufacture_date: document.getElementById('staffStockDate')?.value,
        batch_code: document.getElementById('staffStockBatch')?.value.trim(),
        unit_qty: Number(document.getElementById('staffStockQty')?.value || 0),
        unit_price: Number(document.getElementById('staffStockPrice')?.value || 0)
      };

      const res = await fetch('/api/stock', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body)
      });

      const data = await safeJson(res);

      if (!res.ok) {
        showToast(data.message || 'Stock save failed', {kind:'error'});
        return;
      }

      hideStaffDialog();
      showToast(data.message || 'Stock saved', {kind:'success',httpStatus:res.status});
      await loadStaffStock();
      await loadStaffStockOut();
    },
    stockId ? 'Update Stock' : 'Save Stock'
  );
}

function updateStaffStockTotalPreview() {
  const qty = Number(document.getElementById('staffStockQty')?.value || 0);
  const price = Number(document.getElementById('staffStockPrice')?.value || 0);
  const preview = document.getElementById('staffStockTotalPreview');
  if (preview) preview.textContent = formatMoney(qty * price);
}

async function loadStaffStockOut() {
  if (!hasPermission('stock_out')) return;

  const tbody = document.getElementById('staffStockOutTableBody');
  if (!tbody) return;
  const canEditStockOut = canInput('stock_out');

  const res = await fetch('/api/stock/movements', {
    headers: { Authorization: `Bearer ${token}` }
  });

  const data = await safeJson(res);

  if (!res.ok) {
    tbody.innerHTML = `<tr><td colspan="9">${escapeHtml(data.message || 'Failed to load stock out')}</td></tr>`;
    return;
  }

  const rows = data.movements || [];
  staffStockOutCache = rows;

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="9">No stock out entries yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((item) => `
    <tr>
      <td>${escapeHtml(formatShortDate(item.created_at))}</td>
      <td>
        <strong>${escapeHtml(item.product_name || '-')}</strong><br>
        <span class="muted-text">${escapeHtml(item.batch_code || '-')}</span>
      </td>
      <td><strong>${escapeHtml(item.quantity || 0)} pcs</strong></td>
      <td>${escapeHtml(formatMoney(item.unit_price))}</td>
      <td><strong>${escapeHtml(formatMoney(item.total_price))}</strong></td>
      <td>${escapeHtml(item.issued_to || '-')}</td>
      <td>${escapeHtml(item.notes || '-')}</td>
      <td>${escapeHtml(item.created_by_name || '-')}</td>
      <td><div class="vv-action-toolbar">
        ${canEditStockOut ? `<button class="icon-btn" data-vv-action-icon="edit" onclick="return openStaffStockOutById(${Number(item.id)})">Edit</button>` : ''}
        ${canEditStockOut ? `<button class="icon-btn danger-icon" data-vv-action-icon="delete" onclick="return deleteStaffStockOut(${Number(item.id)})">Delete</button>` : ''}
        ${!canEditStockOut ? '<span class="muted-text">View only</span>' : ''}
      </div></td>
    </tr>
  `).join('');
}

function openStaffStockOutDialog(stockId = null, movement = null) {
  if (!canInput('stock_out')) {
    showToast("You don't have access to issue or edit stock out. Please contact admin.", {kind:'info'});
    return;
  }

  if (!staffStockCache.length) {
    showToast('Add stock before issuing it', {kind:'info'});
    return;
  }

  const selectedId = movement ? movement.stock_id : stockId;
  const selected = staffStockCache.find((row) => Number(row.id) === Number(selectedId)) || staffStockCache[0];
  const options = staffStockCache.map((item) => `
    <option value="${escapeHtml(item.id)}" ${Number(item.id) === Number(selected.id) ? 'selected' : ''}>
      ${escapeHtml(item.product_name)} - ${escapeHtml(item.batch_code || 'No ref')} (${escapeHtml(item.current_unit_qty || 0)} pcs left)
    </option>
  `).join('');

  showStaffDialog(
    movement ? 'Edit Stock Out' : 'Stock Out',
    `
      <div class="stock-dialog-grid">
        <div class="dialog-card">
          <h4>Outgoing Stock</h4>
          <select id="staffOutStockId" onchange="updateStaffOutPreview()">${options}</select>
          <div class="split-grid">
            <input id="staffOutQty" type="number" min="1" placeholder="Quantity out" value="${escapeHtml(movement?.quantity || '')}" oninput="updateStaffOutPreview()" />
            <input id="staffOutTo" placeholder="Sold / Issued To" value="${escapeHtml(movement?.issued_to || '')}" />
          </div>
          <textarea id="staffOutNotes" rows="3" placeholder="Job number, customer, machine, or internal notes">${escapeHtml(movement?.notes || '')}</textarea>
        </div>
        <div class="dialog-card">
          <h4>Batch Deduction</h4>
          <p class="muted-text">Available after selecting: <strong id="staffOutAvailable">-</strong></p>
          <p class="muted-text">Unit price: <strong id="staffOutUnitPrice">-</strong></p>
          <p class="muted-text">Outgoing value: <strong id="staffOutTotal">-</strong></p>
        </div>
      </div>
    `,
    async () => {
      const body = {
        stock_id: Number(document.getElementById('staffOutStockId')?.value || 0),
        quantity: Number(document.getElementById('staffOutQty')?.value || 0),
        issued_to: document.getElementById('staffOutTo')?.value.trim(),
        notes: document.getElementById('staffOutNotes')?.value.trim()
      };

      const res = await fetch(movement ? '/api/stock/movement/update' : '/api/stock/issue', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(movement ? { ...body, id: movement.id } : body)
      });

      const data = await safeJson(res);

      if (!res.ok) {
        showToast(data.message || 'Stock out failed', {kind:'error'});
        return;
      }

      hideStaffDialog();
      showToast(data.message || 'Stock out saved', {kind:'success',httpStatus:res.status});
      await loadStaffStock();
      await loadStaffStockOut();
    },
    movement ? 'Update Stock Out' : 'Save Stock Out'
  );

  setTimeout(updateStaffOutPreview, 0);
}

function updateStaffOutPreview() {
  const stockId = Number(document.getElementById('staffOutStockId')?.value || 0);
  const qty = Number(document.getElementById('staffOutQty')?.value || 0);
  const item = staffStockCache.find((row) => Number(row.id) === stockId) || {};
  const unitPrice = Number(item.unit_price || 0);

  const availableEl = document.getElementById('staffOutAvailable');
  const unitPriceEl = document.getElementById('staffOutUnitPrice');
  const totalEl = document.getElementById('staffOutTotal');

  if (availableEl) availableEl.textContent = `${item.current_unit_qty || 0} pcs`;
  if (unitPriceEl) unitPriceEl.textContent = formatMoney(unitPrice);
  if (totalEl) totalEl.textContent = formatMoney(qty * unitPrice);
}

function openStaffStockOutById(id) {
  if (!canInput('stock_out')) {
    showToast("You don't have access to edit stock out. Please contact admin.", {kind:'info'});
    return;
  }

  const movement = staffStockOutCache.find((row) => Number(row.id) === Number(id));
  if (!movement) {
    showToast('Stock out entry not found', {kind:'info'});
    return;
  }
  openStaffStockOutDialog(movement.stock_id, movement);
}

async function deleteStaffStockOut(id) {
  if (!canInput('stock_out')) {
    showToast("You don't have access to delete stock out entries. Please contact admin.", {kind:'info'});
    return;
  }

  if (!(await VoxelFeedback.confirm('Delete this stock out entry and restore quantity?', {"title":"Delete stock issue","confirmLabel":"Delete stock issue"}))) return;

  const res = await fetch('/api/stock/movement/delete', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ id })
  });

  const data = await safeJson(res);

  if (!res.ok) {
    showToast(data.message || 'Stock out delete failed', {kind:'error'});
    return;
  }

  showToast(data.message || 'Stock out deleted', {kind:'success',httpStatus:res.status});
  await loadStaffStock();
  await loadStaffStockOut();
}

function meetingDaysUntil(dateValue) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(`${toDateOnly(dateValue)}T00:00:00`);
  return Math.ceil((target.getTime() - today.getTime()) / 86400000);
}

function meetingTypeLabel(value) {
  const labels = {
    internal: 'Internal',
    client: 'Client / Customer',
    council: 'Council',
    government: 'Government Body',
    inspection: 'Inspection',
    supplier: 'Supplier',
    conference: 'Conference'
  };
  return labels[value] || value || '-';
}

function renderMyMeetings(rows) {
  const list = document.getElementById('staffMeetingList');
  if (!list) return;

  if (!rows.length) {
    list.innerHTML = `<div class="empty-state">No upcoming meetings or inspections assigned to you.</div>`;
    return;
  }

  list.innerHTML = rows.map((meeting) => {
    const days = meetingDaysUntil(meeting.meeting_date);
    const reminder = days >= 0 && days <= 3
      ? `<span class="badge active-badge">${days === 0 ? 'Today' : `${days} day${days === 1 ? '' : 's'} left`}</span>`
      : `<span class="badge">${escapeHtml(meeting.status || 'scheduled')}</span>`;

    return `
      <div class="mobile-card announcement-card">
        <div class="section-head">
          <div>
            <h3>${escapeHtml(meeting.title)}</h3>
            <p>${escapeHtml(meetingTypeLabel(meeting.meeting_type))}${meeting.organisation ? ` - ${escapeHtml(meeting.organisation)}` : ''}</p>
          </div>
          ${reminder}
        </div>
        <p><strong>When:</strong> ${escapeHtml(formatShortDate(meeting.meeting_date))} at ${escapeHtml(String(meeting.meeting_time || '').slice(0, 5))}</p>
        <p><strong>Where:</strong> ${escapeHtml(meeting.location_details || meeting.location_type || '-')}</p>
        <p><strong>Who to meet:</strong> ${escapeHtml(meeting.contact_person || '-')} ${meeting.contact_details ? `(${escapeHtml(meeting.contact_details)})` : ''}</p>
        <p><strong>Agenda:</strong> ${escapeHtml(meeting.agenda || '-')}</p>
        <p><strong>Prepare:</strong> ${escapeHtml(meeting.required_preparation || '-')}</p>
      </div>
    `;
  }).join('');
}

async function notifyMeetingReminders(rows) {
  for (const meeting of rows) {
    const days = meetingDaysUntil(meeting.meeting_date);
    if (days < 0 || days > 3) continue;

    const todayKey = new Date().toISOString().slice(0, 10);
    const reminderKey = `meetingReminder:${meeting.id}:${todayKey}`;
    if (localStorage.getItem(reminderKey)) continue;

    localStorage.setItem(reminderKey, '1');
    const when = days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`;
    const message = `${meeting.title} is ${when}. Please prepare required documents and details.`;
    showToast(message, {kind:'info'});
    await sendStaffNotification('Meeting / inspection reminder', message);
  }
}

async function loadMyMeetings() {
  if (!hasPermission('meetings')) return;

  const list = document.getElementById('staffMeetingList');
  if (!list) return;

  try {
    const res = await fetch('/api/meetings/my', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await safeJson(res);

    if (!res.ok) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(data.message || 'Failed to load meetings')}</div>`;
      return;
    }

    const rows = data.meetings || [];
    staffMeetingCache = rows;
    renderMyMeetings(rows);
    await notifyMeetingReminders(rows);
  } catch {
    list.innerHTML = `<div class="empty-state">Server error loading meetings.</div>`;
  }
}

/* ================= ROSTER ================= */

function rosterShiftHours(shift) {
  const start = shift.start_time || '00:00';
  const end = shift.end_time || '00:00';
  const [startHour, startMinute] = start.split(':').map(Number);
  const [endHour, endMinute] = end.split(':').map(Number);
  let minutes = ((endHour * 60) + endMinute) - ((startHour * 60) + startMinute);
  if (minutes < 0) minutes += 24 * 60;
  return minutes / 60;
}

function updateStaffRosterMetrics(rows) {
  latestRosterRows = Array.isArray(rows) ? rows : [];
  const next = latestRosterRows[0];
  const rosterHours = latestRosterRows.reduce((sum, row) => sum + rosterShiftHours(row), 0);
  const today = todayISO();
  const todayRows = latestRosterRows.filter((row) => String(row.shift_date || '').slice(0, 10) === today);
  const missingLocation = latestRosterRows.filter((row) => !row.location).length;
  const missingNotes = latestRosterRows.filter((row) => !row.notes).length;
  const scheduleStatus = missingLocation || missingNotes ? 'Review' : 'Ready';

  setText('staffRosterCount', latestRosterRows.length);
  setText('staffRosterHours', rosterHours.toFixed(2));
  setText('staffNextShiftDate', next ? formatShortDate(next.shift_date) : '-');
  setText('staffNextShiftTime', next ? `${next.start_time} - ${next.end_time}` : 'No upcoming shift');
  setText('staffHomeNextShiftDate', next ? formatShortDate(next.shift_date) : '-');
  setText('staffHomeNextShiftTime', next ? `${next.start_time} - ${next.end_time}` : 'No upcoming shift');
  setText('staffRosterTodayCount', `${todayRows.length} shift${todayRows.length === 1 ? '' : 's'}`);
  setText('staffRosterTodaySignal', todayRows.length ? todayRows.map((row) => `${row.start_time} - ${row.end_time}`).join(', ') : 'No shift scheduled today');
  setText('staffRosterComplianceSignal', scheduleStatus);
  setText('staffRosterBudgetSignal', `${rosterHours.toFixed(2)} hrs`);
  updateTimesheetVarianceSignals();
}

function updateTimesheetVarianceSignals(totalHours = null) {
  const recordedEl = document.getElementById('weekHoursCount');
  const recorded = totalHours === null ? Number(recordedEl?.innerText || 0) : Number(totalHours || 0);
  if(!Number.isFinite(recorded)){setText('timesheetRecordedSignal','Unavailable');setText('timesheetVarianceSignal','Unavailable');setText('timesheetVarianceDetail','Reload this reporting week before comparing scheduled and verified work.');return;}
  const start=String(currentWeekTimesheet?.week_start||'').slice(0,10),end=String(currentWeekTimesheet?.week_end||'').slice(0,10);
  const selectedRoster=latestRosterRows.filter(row=>{const day=String(row.shift_date||'').slice(0,10);return start&&end&&day>=start&&day<=end&&!['cancelled','canceled','deleted'].includes(String(row.status||'').toLowerCase());});
  const rostered = selectedRoster.reduce((sum, row) => sum + rosterShiftHours(row), 0);
  const variance = recorded - rostered;
  setText('timesheetRecordedSignal', `${recorded.toFixed(2)} hrs`);
  setText('staffRosterVarianceSignal', rostered ? `${Math.abs(variance).toFixed(2)} hrs` : 'No roster');
  setText('timesheetVarianceSignal', rostered ? `${variance >= 0 ? '+' : '-'}${Math.abs(variance).toFixed(2)} hrs` : 'No roster');
  setText('timesheetVarianceDetail', rostered ? `${recorded.toFixed(2)} verified vs ${rostered.toFixed(2)} scheduled in this reporting week` : 'No scheduled roster in this reporting week');
  if (!currentWeekTimesheet) {
    setText('timesheetPayrollSignal','In progress');
  }
}

function timesheetStatusLabel(status) {
  const labels={IN_PROGRESS:'In progress',FINAL:'Final',REVIEW_REQUIRED:'Attendance review required',APPROVED:'Approved historical record',ARCHIVED:'Archived',DRAFT:'In progress',PENDING_APPROVAL:'In progress',CORRECTION_RESUBMITTED:'In progress',CORRECTION_REQUIRED:'Attendance review required',REJECTED:'Attendance review required'};
  return labels[String(status||'IN_PROGRESS').toUpperCase()]||'In progress';
}

function renderCurrentTimesheetWorkflow(timesheet,totalHours,source={}) {
  currentWeekTimesheet=timesheet?{...timesheet,source_review_required:source.review_required,source_review_issues:source.review_issues}:null;
  const status=String(timesheet?.lifecycle_status||timesheet?.status||'IN_PROGRESS').toUpperCase();
  const statusEl=document.getElementById('currentTimesheetStatus');
  if(statusEl){statusEl.className=`timesheet-status-chip ${status.toLowerCase()}`;statusEl.textContent=source.unavailable?'Unavailable':timesheetStatusLabel(status);}
  document.getElementById('submitTimesheetBtn')?.remove();
  document.getElementById('timesheetSubmitReason')?.remove();
  setText('timesheetPayrollSignal',source.unavailable?'Unavailable':source.review_required?'Attendance review required':timesheetStatusLabel(status));
  const policy=document.getElementById('currentTimesheetPolicy');
  if(policy)policy.textContent=source.unavailable?'Timesheet unavailable. Retry loading your saved records.':source.review_required?'Some attendance requires an authorised correction. You can request a correction; no submission or routine approval is needed.':Number(totalHours)===0?'No eligible completed work is recorded for this period. Zero-hour weeks are not emailed. No submission or approval is needed.':status==='FINAL'?'This completed week is final. Its individual report is scheduled for Monday delivery to your registered account email. Only an authorised reviewer can correct source records.':status==='APPROVED'?'This historical approved record is preserved. New reporting weeks finalise automatically without submission or approval.':'This reporting week is in progress. Verified completed work will become final automatically after the week ends. Only an authorised reviewer can correct a shift.';
  const managerNote=document.getElementById('currentTimesheetManagerNote');
  if(managerNote){const note=String(timesheet?.manager_comments||'').trim();managerNote.classList.toggle('hidden-section',!note);managerNote.innerHTML=note?`<strong>Recorded reviewer note:</strong> ${escapeHtml(note)}`:'';}
}

async function submitCurrentTimesheet() {
  showToast('No timesheet submission or approval is needed. Completed verified weeks finalise automatically.',{kind:'info'});
  return loadTimesheet();
}

function renderMyRoster(rows) {
  const list = document.getElementById('staffRosterList');
  if (!list) return;

  updateStaffRosterMetrics(rows);

  if (!rows.length) {
    list.innerHTML = '<div class="empty-state">No rostered shifts are assigned yet.</div>';
    return;
  }

  list.innerHTML = rows.map((shift) => {
    const hours = rosterShiftHours(shift);
    const readiness = shift.location && shift.notes ? 'Ready' : 'Check details';
    return `
      <article class="roster-shift-card roster-shift-pro-card">
        <div class="roster-date-block">
          <strong>${escapeHtml(formatShortDate(shift.shift_date))}</strong>
          <span>${escapeHtml(shift.status || 'scheduled')}</span>
        </div>
        <div class="roster-shift-main">
          <div class="roster-shift-title-row">
            <h3>${escapeHtml(shift.role_label || 'Assigned shift')}</h3>
            <span class="roster-readiness-pill">${escapeHtml(readiness)}</span>
          </div>
          <p>${escapeHtml(shift.start_time)} - ${escapeHtml(shift.end_time)} | ${escapeHtml(hours.toFixed(2))} hrs</p>
          <small>${escapeHtml(shift.location || 'Location not set')}</small>
          <div class="roster-shift-signals">
            <span>Clock QR required</span>
            <span>${hours >= 8 ? 'Break planning advised' : 'Standard shift'}</span>
            <span>Payroll visible after clock-out</span>
          </div>
          ${shift.notes ? `<div class="roster-note">${escapeHtml(shift.notes)}</div>` : ''}
        </div>
      </article>
    `;
  }).join('');
}

async function loadMyRoster() {
  if (!hasPermission('roster')) return;

  const list = document.getElementById('staffRosterList');
  if (!list) return;

  try {
    const res = await fetch('/api/roster/my', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = await safeJson(res);

    if (!res.ok) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(data.message || 'Failed to load roster')}</div>`;
      updateStaffRosterMetrics([]);
      return;
    }

    renderMyRoster(data.roster || []);
  } catch {
    list.innerHTML = '<div class="empty-state">Server error loading roster.</div>';
    updateStaffRosterMetrics([]);
  }
}

/* ================= ATTENDANCE ================= */

async function loadAttendanceStatus() {
  const status = document.getElementById('attendanceStatus');
  if (!status) return;

  try {
    const res = await fetch('/api/attendance/today', {
      headers: { Authorization: `Bearer ${token}` }
    });

    const data = await safeJson(res);

    if (!res.ok) {
      status.innerText = data.message || 'Attendance unavailable';
      return;
    }

    if (!data.attendance) {
      status.innerText = 'Not clocked in today.';
      setText('staffMissionActionLabel', 'Attendance');
      setText('staffMissionActionText', 'Start Shift');
      setText('staffShiftSubline', 'Ready to start your shift.');
      updateShiftButtons(null);
      await checkTenHourReminder(null);
      return;
    }

    const row = data.attendance;

    status.innerText =
      `Clock In: ${formatDateTime(row.clock_in)} | ` +
      `Clock Out: ${formatDateTime(row.clock_out)} | ` +
      `Hours: ${Number(row.total_hours || 0).toFixed(2)}`;
    const isOpen = Boolean(row.clock_in && !row.clock_out);
    setText('staffMissionActionLabel', 'Attendance');
    setText('staffMissionActionText', isOpen ? 'End Shift' : 'Start Shift');
    setText('staffShiftSubline', isOpen
      ? 'Shift is live.'
      : 'Today is recorded. You can start another approved shift if needed.');

    updateShiftButtons(row);
    await checkTenHourReminder(row);
    await checkAutoClockOutNotification(row);
  } catch {
    status.innerText = 'Server error loading attendance';
    updateShiftButtons(null);
  }
}

async function clockIn(shiftQrToken = '') {
  try {
    const res = await fetch('/api/attendance/clock-in', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ shift_qr_token: shiftQrToken })
    });

    const data = await safeJson(res);

    showToast(data.message || 'Clock in response', {kind:'info'});

    if (res.ok) {
      const message = dailyMessage(clockInMessages, 'clock-in');
      const subtext = 'Your shift has started. Stay safe, stay sharp, and keep the work moving.';
      showShiftDialog('Shift Started', message, subtext);
      await sendShiftNotification('Your shift has started', message);
    }

    await loadAttendanceStatus();
    await loadTimesheet();
    return res.ok;
  } catch {
    showToast('Clock in failed', {kind:'error'});
    return false;
  }
}

async function clockOut(shiftQrToken = '') {
  try {
    const res = await fetch('/api/attendance/clock-out', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ shift_qr_token: shiftQrToken })
    });

    const data = await safeJson(res);

    showToast(data.message || 'Clock out response', {kind:'info'});

    if (res.ok) {
      const message = dailyMessage(clockOutMessages, 'clock-out');
      const subtext = 'Your shift is closed. Thank you for your contribution today.';
      showShiftDialog('Shift Complete', message, subtext);
      await sendShiftNotification('Your shift is complete', message);
    }

    await loadAttendanceStatus();
    await loadTimesheet();
    return res.ok;
  } catch {
    showToast('Clock out failed', {kind:'error'});
    return false;
  }
}

/* ================= TIMESHEET ================= */

let timesheetLoadSequence = 0;
function clearStaffTimesheetPrivateView(){
 timesheetLoadSequence++;staffTimesheetSelectionEpoch++;selectedStaffTimesheetWeek='';currentWeekTimesheet=null;staffTimesheetTimezone=null;
 const picker=document.getElementById('staffTimesheetWeek');if(picker){picker.value='';picker.removeAttribute('max');}setText('currentWeekRange','Verifying your own reporting period…');
 const tbody=document.getElementById('timesheetTableBody');if(tbody)tbody.innerHTML='<tr><td colspan="7">Verifying your own timesheet records…</td></tr>';
 for(const id of ['weeklyTimesheetGroups','monthlyTimesheetGroups']){const node=document.getElementById(id);if(node)node.textContent='Verifying your own attendance history…';}
 for(const id of ['timesheetRecordedSignal','timesheetApprovedSignal','timesheetVarianceSignal','weekHoursCount'])setText(id,'—');
 renderCurrentTimesheetWorkflow(null,null,{unavailable:true});
}
window.clearStaffTimesheetPrivateView=clearStaffTimesheetPrivateView;
async function loadTimesheet() {
  const sequence=++timesheetLoadSequence,owner=Number(currentUser.id);
  const tbody = document.getElementById('timesheetTableBody');
  const weeklyGroupsEl = document.getElementById('weeklyTimesheetGroups');
  const monthlyGroupsEl = document.getElementById('monthlyTimesheetGroups');
  const currentWeekRange = document.getElementById('currentWeekRange');
  const weekHours = document.getElementById('weekHoursCount');

  if (!tbody && !weeklyGroupsEl && !monthlyGroupsEl) return;

  try {
    const [weekRes, historyRes] = await Promise.all([
      fetch('/api/attendance/week'+(selectedStaffTimesheetWeek?'?week_start='+encodeURIComponent(selectedStaffTimesheetWeek):''), {
        cache:'no-store',headers: { Authorization: `Bearer ${token}` }
      }),
      fetch('/api/attendance/my', {
        cache:'no-store',headers: { Authorization: `Bearer ${token}` }
      })
    ]);

    const weekData = await safeJson(weekRes);
    const historyData = await safeJson(historyRes);
    if(sequence!==timesheetLoadSequence||owner!==Number(currentUser.id)||owner!==Number(getStoredUser().id))return;
    if((weekRes.ok&&((weekData.attendance||[]).some(row=>Number(row.user_id)!==owner)||weekData.timesheet?.user_id!=null&&Number(weekData.timesheet.user_id)!==owner))||(historyRes.ok&&(historyData.attendance||[]).some(row=>Number(row.user_id)!==owner)))throw new Error('The timesheet owner did not match your verified account. Retry after confirming the signed-in account.');

    if (tbody) {
      if (!weekRes.ok) {
        renderCurrentTimesheetWorkflow(null,null,{unavailable:true});setText('weekHoursCount','—');setText('timesheetApprovedSignal','Unavailable');setText('timesheetRecordedSignal','Unavailable');
        tbody.innerHTML = `<tr><td colspan="7">${escapeHtml(weekData.message || 'Failed to load weekly timesheet')}</td></tr>`;
      } else {
        const rows = weekData.attendance || [];
        const totalHours = Number(weekData.total_hours || 0);
        staffTimesheetTimezone=weekData.company_timezone||null;
        const weekInput=document.getElementById('staffTimesheetWeek');if(weekInput&&weekData.week_start){weekInput.value=weekData.week_start;weekInput.max=weekData.current_week_start||weekData.week_start;}
        const nextWeek=document.getElementById('staffTimesheetNextWeek');if(nextWeek)nextWeek.disabled=weekData.week_start===(weekData.current_week_start||weekData.week_start);
        const finalStatus=String(weekData.timesheet?.lifecycle_status||weekData.timesheet?.status||'IN_PROGRESS').toUpperCase(),finalHours=weekData.timesheet?.final_hours??(finalStatus==='APPROVED'?weekData.timesheet?.approved_hours:null);
        setText('timesheetApprovedSignal',['FINAL','APPROVED'].includes(finalStatus)&&finalHours!==null&&finalHours!==''&&Number.isFinite(Number(finalHours))?Number(finalHours).toFixed(2)+' hrs':finalStatus==='REVIEW_REQUIRED'?'Attendance review required':'Week in progress');
        renderCurrentTimesheetWorkflow(weekData.timesheet, totalHours, weekData);

        if (currentWeekRange) {
          currentWeekRange.innerText = `${VoxelStaffTimesheets.dateLabel(weekData.week_start)} to ${VoxelStaffTimesheets.dateLabel(weekData.week_end)} · ${staffTimesheetTimezone||'Timezone unavailable'} · Whole shifts allocated to their local start date`;
        }

        if (weekHours) {
          weekHours.innerText = totalHours.toFixed(2);
          updateTimesheetVarianceSignals(totalHours);
        }

        if (!rows.length) {
          tbody.innerHTML = `<tr><td colspan="7">No records for the current week yet.</td></tr>`;
        } else {
          tbody.innerHTML = rows.map(staffTimesheetRow).join('');
        }
      }
    }

    if (weeklyGroupsEl || monthlyGroupsEl) {
      if (!historyRes.ok) {
        const message = `<div class="empty-state">${escapeHtml(historyData.message || 'Failed to load personal timesheet history')}</div>`;
        if (weeklyGroupsEl) weeklyGroupsEl.innerHTML = message;
        if (monthlyGroupsEl) monthlyGroupsEl.innerHTML = message;
      } else {
        const historyRows = historyData.attendance || [];
        staffTimesheetTimezone=historyData.company_timezone||staffTimesheetTimezone;
        renderGroupedTimesheets(weeklyGroupsEl, groupRows(historyRows, weekRangeFor), 'weekly');
        renderGroupedTimesheets(monthlyGroupsEl, groupRows(historyRows, monthRangeFor), 'monthly');
      }
    }
  } catch {
    if(sequence!==timesheetLoadSequence||owner!==Number(currentUser.id)||owner!==Number(getStoredUser().id))return;
    currentWeekTimesheet = null;
    renderCurrentTimesheetWorkflow(null, null, {unavailable:true});setText('weekHoursCount','—');setText('timesheetApprovedSignal','Unavailable');setText('timesheetRecordedSignal','Unavailable');
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="7">Server error loading weekly timesheet.</td></tr>`;
    }

    if (weeklyGroupsEl) {
      weeklyGroupsEl.innerHTML = `<div class="empty-state">Server error loading weekly timesheet history.</div>`;
    }

    if (monthlyGroupsEl) {
      monthlyGroupsEl.innerHTML = `<div class="empty-state">Server error loading monthly timesheet history.</div>`;
    }
  }
}

/* ================= BACKWARD COMPATIBILITY ================= */

function scrollToTasks() {
  document.querySelector('[data-section="tasksSection"]')?.click();
}

function scrollToTimesheet() {
  document.querySelector('[data-section="timesheetSection"]')?.click();
}

/* ================= AUTO REFRESH ================= */

function startAutoRefresh() {
  setInterval(async () => {
    await refreshStaffSession();
    await loadMyTasks();
    await loadAnnouncements();
    await loadAttendanceStatus();
    await loadTimesheet();
    await loadStaffFinanceOverview();
    await refreshVisibleStaffSection();
  }, 10000);
}

/* ================= STAFF WORK HUB ================= */

const staffDocumentLibrary = [
  { id: 'safety-policy', category: 'Safety', title: 'Workshop Safety Policy', summary: 'Core PPE, hazard reporting and safe workshop conduct.' },
  { id: 'machine-sop', category: 'SOP', title: 'Machine Pre-start SOP', summary: 'Daily checks before printers, tools, compressors or workshop machinery are used.' },
  { id: 'quality-release', category: 'Quality', title: 'Quality Release Standard', summary: 'Inspection, hold, release and corrective-action requirements for production work.' },
  { id: 'privacy', category: 'Policy', title: 'Privacy & Confidentiality', summary: 'Customer, invoice, staff and supplier information handling rules.' }
];

function staffWorkIdentity() {
  const user = getStoredUser();
  return String(user.id || user.email || user.username || 'staff').replace(/[^a-z0-9_-]/gi, '_');
}

function staffWorkKey(name) {
  return `voxel-staff-${staffWorkIdentity()}-${name}`;
}

function readStaffWorkStore(name) {
  try {
    const value = JSON.parse(localStorage.getItem(staffWorkKey(name)) || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function writeStaffWorkStore(name, rows) {
  localStorage.setItem(staffWorkKey(name), JSON.stringify(Array.isArray(rows) ? rows : []));
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function staffUserLabel() {
  const user = getStoredUser();
  return user.name || user.username || user.email || 'Staff';
}

function renderStaffModuleList(targetId, rows, emptyText, template) {
  const el = document.getElementById(targetId);
  if (!el) return;
  if (!rows.length) {
    el.innerHTML = `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
    return;
  }
  el.innerHTML = rows.map(template).join('');
}

async function sendStaffWorkRequest(type, title, body, payload = {}) {
  try {
    const res = await fetch('/api/tasks/workhub', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ request_type: type, title, body, payload })
    });
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.message || 'Request send failed');
    return data;
  } catch (err) {
    console.warn('STAFF WORK REQUEST SYNC FAILED', err);
    showToast('Saved locally, but admin sync failed', {kind:'error'});
    return null;
  }
}
async function submitLeaveRequest(event) {
  event.preventDefault();
  const type = document.getElementById('leaveType')?.value || '';
  const from = document.getElementById('leaveFrom')?.value || '';
  const to = document.getElementById('leaveTo')?.value || '';
  const reason = document.getElementById('leaveReason')?.value.trim() || '';
  if (!type || !from || !to || !reason) {
    showToast('Please fill required fields', {kind:'error'});
    return;
  }
  if (new Date(to) < new Date(from)) {
    showToast('Leave end date must be after start date', {kind:'error'});
    return;
  }
  const sync = await sendStaffWorkRequest('leave', type + ' leave request', reason, { type, from, to, reason });
  const rows = readStaffWorkStore('leave');
  rows.push({ id: sync?.request_id || Date.now(), type, from, to, reason, status: sync ? 'Sent to admin' : 'Local sync failed', created_at: new Date().toISOString(), staff: staffUserLabel() });
  writeStaffWorkStore('leave', rows);
  event.target.reset();
  renderStaffLeaveRequests();
  sendStaffNotification('Leave request submitted', `${type} from ${from} to ${to}`);
  showToast(sync ? 'Sent to admin successfully' : 'Saved locally. Admin did not receive it yet.', {kind:'info'});
}

function renderStaffLeaveRequests() {
  const rows = readStaffWorkStore('leave');
  renderStaffModuleList('staffLeaveList', rows, 'No leave requests yet.', (row) => `
    <article class="staff-mini-card">
      <div><strong>${escapeHtml(row.type)}</strong><span>${escapeHtml(row.from)} to ${escapeHtml(row.to)}</span><small>${escapeHtml(row.reason)}</small></div>
      <span class="staff-status-pill pending">${escapeHtml(row.status)}</span>
    </article>
  `);
}

async function saveAvailability(event) {
  event.preventDefault();
  const date = document.getElementById('availabilityDate')?.value || '';
  const status = document.getElementById('availabilityStatus')?.value || '';
  const notes = document.getElementById('availabilityNotes')?.value.trim() || '';
  if (!date || !status) {
    showToast('Please fill required fields', {kind:'error'});
    return;
  }
  const sync = await sendStaffWorkRequest('availability', status + ' availability', notes || status, { date, status, notes });
  const rows = readStaffWorkStore('availability');
  rows.push({ id: sync?.request_id || Date.now(), date, status, notes, sync_status: sync ? 'Sent to admin' : 'Local sync failed', created_at: new Date().toISOString() });
  writeStaffWorkStore('availability', rows);
  event.target.reset();
  renderStaffAvailability();
  sendStaffNotification('Availability saved', `${status} on ${date}`);
  showToast(sync ? 'Sent to admin successfully' : 'Saved locally. Admin did not receive it yet.', {kind:'info'});
}

function renderStaffAvailability() {
  const rows = readStaffWorkStore('availability');
  renderStaffModuleList('staffAvailabilityList', rows, 'No availability records yet.', (row) => `
    <article class="staff-mini-card">
      <div><strong>${escapeHtml(row.date)}</strong><span>${escapeHtml(row.status)}</span><small>${escapeHtml(row.notes || 'No notes')}</small></div>
      <button type="button" class="secondary-btn compact-btn" data-vv-action-icon="delete" onclick="return deleteStaffWorkRecord('availability', ${Number(row.id)}, renderStaffAvailability)">Delete</button>
    </article>
  `);
}

function renderStaffDocuments() {
  const readRows = readStaffWorkStore('documents');
  const readIds = new Set(readRows.map((row) => row.id));
  const el = document.getElementById('staffDocumentList');
  if (!el) return;
  el.innerHTML = staffDocumentLibrary.map((doc) => {
    const read = readIds.has(doc.id);
    return `
      <article class="card staff-document-card">
        <span>${escapeHtml(doc.category)}</span>
        <h3>${escapeHtml(doc.title)}</h3>
        <p>${escapeHtml(doc.summary)}</p>
        ${read ? '<span class="staff-status-pill">Read confirmed</span>' : ''}
        <button class="${read ? 'secondary-btn' : 'primary-btn'}" type="button" data-vv-action-icon="complete" onclick="return markStaffDocumentRead(${escapeHtml(JSON.stringify(doc.id))})">${read ? 'Read Confirmed' : 'Mark Read'}</button>
      </article>`;
  }).join('');
}

async function markStaffDocumentRead(id) {
  const doc = staffDocumentLibrary.find((item) => item.id === id);
  if (!doc) return;
  const rows = readStaffWorkStore('documents').filter((row) => row.id !== id);
  const sync = await sendStaffWorkRequest('documents', 'Document read: ' + doc.title, doc.summary || 'Staff confirmed document review', { document_id: id, title: doc.title, read_at: new Date().toISOString() });
  rows.push({ id, title: doc.title, read_at: new Date().toISOString(), sync_status: sync ? 'Sent to admin' : 'Local sync failed' });
  writeStaffWorkStore('documents', rows);
  renderStaffDocuments();
  showToast(sync ? 'Sent to admin successfully' : 'Saved locally. Admin did not receive it yet.', {kind:'info'});
}

async function submitStaffChecklist(event) {
  event.preventDefault();
  const type = document.getElementById('staffFormType')?.value || '';
  const result = document.getElementById('staffFormResult')?.value || '';
  const notes = document.getElementById('staffFormNotes')?.value.trim() || '';
  if (!type || !result) {
    showToast('Please fill required fields', {kind:'error'});
    return;
  }
  const sync = await sendStaffWorkRequest('forms', type + ' checklist', notes || result, { type, result, notes });
  const rows = readStaffWorkStore('forms');
  rows.push({ id: sync?.request_id || Date.now(), type, result, notes, sync_status: sync ? 'Sent to admin' : 'Local sync failed', submitted_at: new Date().toISOString(), staff: staffUserLabel() });
  writeStaffWorkStore('forms', rows);
  event.target.reset();
  renderStaffFormSubmissions();
  sendStaffNotification('Form submitted', `${type}: ${result}`);
  showToast(sync ? 'Sent to admin successfully' : 'Saved locally. Admin did not receive it yet.', {kind:'info'});
}

function renderStaffFormSubmissions() {
  const rows = readStaffWorkStore('forms');
  renderStaffModuleList('staffFormList', rows, 'No form submissions yet.', (row) => `
    <article class="staff-mini-card">
      <div><strong>${escapeHtml(row.type)}</strong><span>${escapeHtml(row.result)}</span><small>${escapeHtml(new Date(row.submitted_at).toLocaleString())}</small><small>${escapeHtml(row.notes || '')}</small></div>
      <button type="button" class="secondary-btn compact-btn" data-vv-action-icon="delete" onclick="return deleteStaffWorkRecord('forms', ${Number(row.id)}, renderStaffFormSubmissions)">Delete</button>
    </article>
  `);
}

async function sendStaffMessage(event) {
  event.preventDefault();
  const priority = document.getElementById('staffMessagePriority')?.value || 'Normal';
  const body = document.getElementById('staffMessageBody')?.value.trim() || '';
  if (!body) {
    showToast('Please fill required fields', {kind:'error'});
    return;
  }

  try {
    const res = await fetch('/api/tasks/messages', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ priority, body })
    });
    const data = await safeJson(res);
    if (!res.ok) {
      showToast(data.message || 'Message send failed', {kind:'error'});
      return;
    }

    event.target.reset();
    await renderStaffMessages();
    sendStaffNotification('Message sent', `${priority} message delivered to admin`);
    showToast(data.message || 'Message sent to admin', {kind:'success',httpStatus:res.status});
  } catch (err) {
    showToast('Message send failed', {kind:'error'});
  }
}

async function renderStaffMessages() {
  const list = document.getElementById('staffMessageList');
  if (list) list.innerHTML = '<div class="empty-state compact">Loading messages...</div>';
  try {
    const res = await fetch('/api/tasks/messages/my', { headers: authHeaders() });
    const data = await safeJson(res);
    if (!res.ok) throw new Error(data.message || 'Failed to load messages');
    const rows = Array.isArray(data.messages) ? data.messages : [];
    renderStaffModuleList('staffMessageList', rows, 'No messages yet.', (row) => `
      <article class="staff-mini-card">
        <div><strong>${escapeHtml(row.priority || 'Normal')}</strong><span>${escapeHtml(row.body || '')}</span><small>${escapeHtml(new Date(row.created_at || row.sent_at || Date.now()).toLocaleString())}</small></div>
        <span class="staff-status-pill">${escapeHtml(row.status || 'Open')}</span>
      </article>
    `);
  } catch (err) {
    const rows = readStaffWorkStore('messages');
    renderStaffModuleList('staffMessageList', rows, 'No messages yet.', (row) => `
      <article class="staff-mini-card">
        <div><strong>${escapeHtml(row.priority)}</strong><span>${escapeHtml(row.body)}</span><small>${escapeHtml(new Date(row.sent_at).toLocaleString())}</small></div>
        <span class="staff-status-pill">Local only</span>
      </article>
    `);
  }
}

function deleteStaffWorkRecord(store, id, renderFn) {
  const rows = readStaffWorkStore(store).filter((row) => Number(row.id) !== Number(id));
  writeStaffWorkStore(store, rows);
  if (typeof renderFn === 'function') renderFn();
  showToast('Deleted successfully', {kind:'info'});
}

function loadWorkHubModules() {
  renderStaffLeaveRequests();
  renderStaffAvailability();
  renderStaffDocuments();
  renderStaffFormSubmissions();
  renderStaffMessages();
}

const staffTrashState = { items: [], page: 1, pages: 1, total: 0, loading: false };

function renderStaffTrash() {
  const list = document.getElementById('staffTrashList');
  const summary = document.getElementById('staffTrashPageSummary');
  const previous = document.getElementById('staffTrashPrevious');
  const next = document.getElementById('staffTrashNext');
  if (!list || !summary || !previous || !next) return;

  summary.textContent = staffTrashState.loading
    ? 'Loading recoverable items...'
    : `${staffTrashState.total} record${staffTrashState.total === 1 ? '' : 's'} | Page ${staffTrashState.page} of ${staffTrashState.pages}`;
  previous.disabled = staffTrashState.loading || staffTrashState.page <= 1;
  next.disabled = staffTrashState.loading || staffTrashState.page >= staffTrashState.pages;

  if (staffTrashState.loading) {
    list.innerHTML = '<div class="empty-state">Loading recoverable archives...</div>';
    return;
  }
  if (!staffTrashState.items.length) {
    list.innerHTML = '<div class="empty-state">No recoverable items match this view.</div>';
    return;
  }

  list.innerHTML = staffTrashState.items.map((item) => `
    <article class="staff-trash-item">
      <div class="staff-trash-item-main">
        <span class="trash-module-chip">${escapeHtml(item.source_module || 'Other')}</span>
        <strong>${escapeHtml(item.entity_display_name || `${item.entity_type} #${item.entity_id}`)}</strong>
        <small>Archived ${escapeHtml(formatDateTime(item.deleted_at))}</small>
        <small>${escapeHtml(item.delete_reason || 'No archive reason recorded')}</small>
      </div>
      <div class="staff-trash-item-action">
        <span class="trash-module-chip">Recoverable archive</span>
        <button class="primary-btn compact-btn" data-vv-action-icon="restore" type="button" onclick="return restoreStaffTrashItem(${Number(item.id)})">Restore</button>
      </div>
    </article>
  `).join('');
}

async function loadStaffTrash(page = 1) {
  staffTrashState.page = Math.max(1, Number(page || 1));
  staffTrashState.loading = true;
  renderStaffTrash();
  try {
    const params = new URLSearchParams({
      page: String(staffTrashState.page),
      limit: '20',
      q: document.getElementById('staffTrashSearch')?.value.trim() || '',
      module: document.getElementById('staffTrashModule')?.value || '',
      sort: document.getElementById('staffTrashSort')?.value || 'deleted_desc'
    });
    const response = await fetch(`/api/trash?${params}`, { headers: authHeaders() });
    const data = await safeJson(response);
    if (!response.ok) throw new Error(data.message || 'Trash could not be loaded');
    staffTrashState.items = data.items || [];
    staffTrashState.page = Number(data.page || 1);
    staffTrashState.pages = Number(data.pages || 1);
    staffTrashState.total = Number(data.total || 0);
  } catch (error) {
    staffTrashState.items = [];
    staffTrashState.pages = 1;
    staffTrashState.total = 0;
    showToast(error.message || 'Trash could not be loaded', {kind:'error'});
  } finally {
    staffTrashState.loading = false;
    renderStaffTrash();
  }
}

function scheduleStaffTrashSearch() {
  clearTimeout(window.__staffTrashSearchTimer);
  window.__staffTrashSearchTimer = setTimeout(() => loadStaffTrash(1), 250);
}

async function restoreStaffTrashItem(id) {
  const response = await fetch(`/api/trash/${Number(id)}/restore`, { method: 'POST', headers: authHeaders() });
  const data = await safeJson(response);
  if (!response.ok) return showToast(data.message || 'Item could not be restored', {kind:'error'});
  showToast(data.message || 'Record restored successfully', {kind:'success',httpStatus:response.status});
  await Promise.allSettled([loadStaffTrash(staffTrashState.page), loadStaffNotifications(), refreshGrantedStaffData()]);
}

const staffNotificationState = { items: [], tab: 'all', category: '', unread: 0, loading: false };

function staffNotificationAge(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return 'Now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function renderStaffNotifications() {
  if (window.VoxelNotificationCenter) return;
  const list = document.getElementById('staffNotificationList');
  const empty = document.getElementById('staffNotificationEmpty');
  const badge = document.getElementById('staffNotificationBadge');
  const count = document.getElementById('staffNotificationCount');
  if (!list || !empty || !badge || !count) return;
  badge.textContent = staffNotificationState.unread > 99 ? '99+' : String(staffNotificationState.unread);
  badge.classList.toggle('hidden-section', staffNotificationState.unread === 0);
  count.textContent = staffNotificationState.loading ? 'Loading' : (staffNotificationState.unread ? `${staffNotificationState.unread} unread` : 'All caught up');
  empty.style.display = !staffNotificationState.loading && !staffNotificationState.items.length ? 'block' : 'none';
  list.innerHTML = staffNotificationState.items.map((item) => `
    <article class="notification-item ${Number(item.is_read) ? 'is-read' : 'is-unread'}">
      <button class="notification-open" type="button" onclick="return openStaffNotification(${Number(item.id)})">
        <span class="notification-dot ${escapeHtml(String(item.category || 'system').toLowerCase())}"></span>
        <span class="notification-copy"><span class="notification-meta"><b>${escapeHtml(item.category || 'SYSTEM')}</b><time>${escapeHtml(staffNotificationAge(item.created_at))}</time></span><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.message || '')}</small></span>
      </button>
      <div class="notification-actions"><button type="button" onclick="return setStaffNotificationRead(${Number(item.id)}, ${Number(item.is_read) ? 'false' : 'true'})">${Number(item.is_read) ? 'Unread' : 'Read'}</button><button type="button" class="notification-remove" aria-label="Delete notification" onclick="return deleteStaffNotification(${Number(item.id)})">&times;</button></div>
    </article>
  `).join('');
}

async function loadStaffNotifications() {
  if (window.VoxelNotificationCenter) return window.VoxelNotificationCenter.refresh();
  if (staffNotificationState.loading) return;
  staffNotificationState.loading = true;
  renderStaffNotifications();
  try {
    const params = new URLSearchParams({ tab: staffNotificationState.tab, category: staffNotificationState.category, limit: '40' });
    const [listResponse, countResponse] = await Promise.all([
      fetch(`/api/notifications?${params}`, { headers: authHeaders() }),
      fetch('/api/notifications/unread-count', { headers: authHeaders() })
    ]);
    const listData = await safeJson(listResponse);
    const countData = await safeJson(countResponse);
    if (!listResponse.ok) throw new Error(listData.message || 'Notifications could not be loaded');
    staffNotificationState.items = listData.notifications || [];
    staffNotificationState.unread = countResponse.ok ? Number(countData.unread || 0) : staffNotificationState.items.filter((item) => !Number(item.is_read)).length;
  } catch (error) {
    staffNotificationState.items = [];
  } finally {
    staffNotificationState.loading = false;
    renderStaffNotifications();
  }
}

function closeStaffNotificationPanel() {
  if (window.VoxelNotificationCenter) return window.VoxelNotificationCenter.close();
  const panel = document.getElementById('staffNotificationPanel');
  if (panel) panel.hidden = true;
  document.getElementById('staffNotificationBell')?.setAttribute('aria-expanded', 'false');
}

function toggleStaffNotificationPanel(event) {
  if (window.VoxelNotificationCenter) return window.VoxelNotificationCenter.toggle(event);
  event?.stopPropagation?.();
  const panel = document.getElementById('staffNotificationPanel');
  if (!panel) return;
  const open = panel.hidden;
  panel.hidden = !open;
  document.getElementById('staffNotificationBell')?.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) { toggleMobileMenu(false); loadStaffNotifications(); }
}

function setStaffNotificationTab(tab) {
  staffNotificationState.tab = ['all', 'unread', 'important'].includes(tab) ? tab : 'all';
  document.querySelectorAll('[data-staff-notification-tab]').forEach((button) => button.classList.toggle('active', button.dataset.staffNotificationTab === staffNotificationState.tab));
  loadStaffNotifications();
}

function setStaffNotificationCategory(category) {
  staffNotificationState.category = String(category || '').toUpperCase();
  document.querySelectorAll('[data-staff-notification-category]').forEach((button) => button.classList.toggle('active', button.dataset.staffNotificationCategory === staffNotificationState.category));
  loadStaffNotifications();
}

async function setStaffNotificationRead(id, read) {
  const response = await fetch(`/api/notifications/${id}/${read ? 'read' : 'unread'}`, { method: 'PATCH', headers: authHeaders() });
  const data = await safeJson(response);
  if (!response.ok) return showToast(data.message || 'Notification could not be updated', {kind:'error'});
  await loadStaffNotifications();
}

async function openStaffNotification(id) {
  const item = staffNotificationState.items.find((notification) => Number(notification.id) === Number(id));
  if (!item) return;
  if (!Number(item.is_read)) await setStaffNotificationRead(id, true);
  closeStaffNotificationPanel();
  const actionPath = staffNotificationActionPath(item.action_url);
  if (actionPath) window.location.assign(actionPath);
}

function showStaffNotificationUndo(message, ids) {
  let toast = document.getElementById('staffNotificationUndoToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'staffNotificationUndoToast';
    toast.className = 'notification-undo-toast';
    document.body.appendChild(toast);
  }
  toast.innerHTML = `<span>${escapeHtml(message)}</span><button type="button">Undo</button>`;
  toast.classList.add('show');
  toast.querySelector('button').onclick = () => restoreStaffNotifications(ids);
  clearTimeout(window.__staffNotificationUndoTimer);
  window.__staffNotificationUndoTimer = setTimeout(() => toast.classList.remove('show'), 8000);
}

async function restoreStaffNotifications(ids) {
  const results = await Promise.all([...new Set((ids || []).map(Number).filter(Boolean))].map((id) => fetch(`/api/notifications/${id}/restore`, { method: 'POST', headers: authHeaders() })));
  const restored = results.filter((response) => response.ok).length;
  document.getElementById('staffNotificationUndoToast')?.classList.remove('show');
  showToast(restored ? `${restored} notification${restored === 1 ? '' : 's'} restored` : 'Notification restore failed', {kind:'info'});
  await loadStaffNotifications();
}

async function deleteStaffNotification(id) {
  const response = await fetch(`/api/notifications/${id}`, { method: 'DELETE', headers: authHeaders(), body: JSON.stringify({ reason: 'Removed from Notification Centre' }) });
  const data = await safeJson(response);
  if (!response.ok) return showToast(data.message || 'Notification could not be removed', {kind:'error'});
  showStaffNotificationUndo('Notification moved to Trash', [id]);
  await loadStaffNotifications();
}

async function markAllStaffNotificationsRead() {
  const response = await fetch('/api/notifications/mark-all-read', { method: 'POST', headers: authHeaders() });
  const data = await safeJson(response);
  if (!response.ok) return showToast(data.message || 'Notifications could not be updated', {kind:'error'});
  await loadStaffNotifications();
}

async function clearStaffNotifications(scope) {
  const response = await fetch(`/api/notifications/${scope === 'read' ? 'read' : 'all'}`, { method: 'DELETE', headers: authHeaders() });
  const data = await safeJson(response);
  if (!response.ok && response.status !== 207) return showToast(data.message || 'Notifications could not be cleared', {kind:'error'});
  showStaffNotificationUndo(`${Number(data.deleted || 0)} notification${Number(data.deleted || 0) === 1 ? '' : 's'} moved to Trash`, data.deleted_ids || []);
  await loadStaffNotifications();
}

async function openStaffNotificationPreferences() {
  closeStaffNotificationPanel();
  const response = await fetch('/api/notifications/preferences', { headers: authHeaders() });
  const data = await safeJson(response);
  if (!response.ok) return showToast(data.message || 'Notification preferences could not be loaded', {kind:'error'});

  const existing = new Map((data.preferences || []).map((item) => [String(item.category).toUpperCase(), item]));
  const categories = ['FINANCE', 'PRODUCTION', 'QUALITY', 'SECURITY', 'HR', 'TASKS', 'SYSTEM'];
  showStaffDialog('Notification Preferences', `
    <p>Choose how each business area can contact you.</p>
    <div class="notification-preference-list">
      ${categories.map((category) => {
        const preference = existing.get(category) || {};
        const digest = String(preference.digest_frequency || 'IMMEDIATE').toUpperCase();
        const quietStart = String(preference.quiet_hours_start || '').slice(0, 5);
        const quietEnd = String(preference.quiet_hours_end || '').slice(0, 5);
        return `<div class="notification-preference-row" data-staff-preference-category="${category}">
          <strong>${category}</strong>
          <label class="preference-switch"><span>In app</span><input data-staff-preference-field="in_app_enabled" type="checkbox" ${preference.in_app_enabled === undefined || Number(preference.in_app_enabled) ? 'checked' : ''}></label>
          <label class="preference-switch"><span>Email</span><input data-staff-preference-field="email_enabled" type="checkbox" ${Number(preference.email_enabled) ? 'checked' : ''}></label>
          <label class="preference-switch"><span>Push</span><input data-staff-preference-field="push_enabled" type="checkbox" ${Number(preference.push_enabled) ? 'checked' : ''}></label>
          <select data-staff-preference-field="digest_frequency" aria-label="${category} digest frequency"><option value="IMMEDIATE" ${digest === 'IMMEDIATE' ? 'selected' : ''}>Immediate</option><option value="DAILY" ${digest === 'DAILY' ? 'selected' : ''}>Daily digest</option><option value="WEEKLY" ${digest === 'WEEKLY' ? 'selected' : ''}>Weekly digest</option><option value="OFF" ${digest === 'OFF' ? 'selected' : ''}>Off</option></select>
          <label class="preference-time"><span>Quiet from</span><input data-staff-preference-field="quiet_hours_start" type="time" value="${escapeHtml(quietStart)}"></label>
          <label class="preference-time"><span>Quiet until</span><input data-staff-preference-field="quiet_hours_end" type="time" value="${escapeHtml(quietEnd)}"></label>
        </div>`;
      }).join('')}
    </div>
  `, async () => {
    const rows = [...document.querySelectorAll('[data-staff-preference-category]')];
    const results = await Promise.all(rows.map((row) => fetch('/api/notifications/preferences', {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({
        category: row.dataset.staffPreferenceCategory,
        in_app_enabled: row.querySelector('[data-staff-preference-field="in_app_enabled"]').checked,
        email_enabled: row.querySelector('[data-staff-preference-field="email_enabled"]').checked,
        push_enabled: row.querySelector('[data-staff-preference-field="push_enabled"]').checked,
        digest_frequency: row.querySelector('[data-staff-preference-field="digest_frequency"]').value,
        quiet_hours_start: row.querySelector('[data-staff-preference-field="quiet_hours_start"]').value || null,
        quiet_hours_end: row.querySelector('[data-staff-preference-field="quiet_hours_end"]').value || null
      })
    })));
    if (results.some((item) => !item.ok)) return showToast('Some notification preferences could not be saved', {kind:'error',httpStatus:response.status});
    hideStaffDialog();
    showToast('Notification preferences saved successfully', {kind:'success',httpStatus:response.status});
  }, 'Save Preferences');
}

document.addEventListener('click', (event) => {
  if (window.VoxelNotificationCenter) return;
  if (!event.target.closest?.('.notification-center')) closeStaffNotificationPanel();
});

/* ================= STARTUP ================= */

async function bootStaffDashboard() {
  try {
    installAccessDeniedHandler();
    installMobileShellControls();
    setupStaffNavigation();
    openStaffViewFromUrl();
    startResponsiveTableObserver();

    const user = await loadStaffInfo();
    if (!user || redirectingToLogin) return;
    updateStaffMissionBase();
    loadStaffNotifications();
    setInterval(loadStaffNotifications, 60000);

    applyPermissionUI();
    loadWorkHubModules();

    await Promise.all([
      loadMyTasks(),
      loadAnnouncements(),
      loadAttendanceStatus(),
      loadTimesheet(),
      loadMyRoster(),
      loadStaffFinanceOverview(),
      hasPermission('expenses') ? loadStaffExpenses(1) : Promise.resolve()
    ]);

    await refreshGrantedStaffData();

    startAutoRefresh();
  } catch (err) {
    document.querySelector('video')?.classList.remove('camera-active');
    if (!redirectingToLogin) {
      console.error('STAFF DASHBOARD STARTUP ERROR:', err);
    }
  }
}

document.addEventListener('DOMContentLoaded', bootStaffDashboard);
