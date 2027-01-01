const iconPaths = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.4"></rect><rect x="14" y="3" width="7" height="7" rx="1.4"></rect><rect x="3" y="14" width="7" height="7" rx="1.4"></rect><rect x="14" y="14" width="7" height="7" rx="1.4"></rect>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"></rect><path d="M16 3v4M8 3v4M3 10h18M8 14h3M8 17h7"></path>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"></path>',
  flag: '<path d="M5 21V5"></path><path d="M5 5c5-3 9 3 14 0v10c-5 3-9-3-14 0"></path>',
  chart: '<path d="M3 3v18h18"></path><path d="m19 9-5 5-4-4-5 5"></path>',
  search: '<circle cx="11" cy="11" r="7"></circle><path d="m20 20-4-4"></path>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"></path>',
  check: '<path d="m5 12 4 4L19 6"></path>',
  clock: '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path>',
  alert: '<path d="m10.3 3.9-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.1l-8-14a2 2 0 0 0-3.4 0Z"></path><path d="M12 9v4m0 4h.01"></path>',
  wrench: '<path d="M14.7 6.3a5 5 0 0 0-6.4 6.4L3 18l3 3 5.3-5.3a5 5 0 0 0 6.4-6.4l-3 3-3-3 3-3Z"></path>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><path d="m7 10 5 5 5-5M12 15V3"></path>',
  plus: '<path d="M12 5v14M5 12h14"></path>',
  chat: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z"></path>',
  home: '<path d="m3 10 9-7 9 7"></path><path d="M5 9v11h14V9M9 20v-6h6v6"></path><path d="m10 11 2-2 2 2"></path>',
  logout: '<path d="M10 17l5-5-5-5"></path><path d="M15 12H3"></path><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"></path>'
};

function icon(name, className) {
  return '<svg class="' + (className || '') + '" viewBox="0 0 24 24" aria-hidden="true">' + (iconPaths[name] || '') + '</svg>';
}

document.querySelectorAll('[data-icon]').forEach(function (node) {
  node.innerHTML = icon(node.dataset.icon);
});

let workers = [];
let bookings = [];
let complaints = [];
let records = { customers: [], services: [], payments: [], reviews: [], notifications: [] };
let serviceCategories = [];
let settingsData = null;
let dashboardMetrics = {};
let reportData = { areas: [], services: [], workers: [], activity: {} };
let listMeta = {};
let currentAdmin = null;
let loading = false;
let loadError = '';
let currentView = 'overview';
let bookingFilter = 'all';
let workerFilter = 'pending';
let complaintFilter = 'open';
let supportAudience = '';
let supportFilter = 'open';
let supportConversations = [];
let supportThread = null;
let supportTimer;
let supportRequest;
let supportSelectedId = '';
let supportActiveCount = 0;
let recordFilters = { customers: 'all', services: 'all', payments: 'all', reviews: 'all', notifications: 'all' };
let searchValues = { bookings: '', workers: '', complaints: '', support: '', customers: '', services: '', payments: '', reviews: '', notifications: '' };
let pageState = { bookings: 1, workers: 1, complaints: 1, support: 1, customers: 1, services: 1, payments: 1, reviews: 1, notifications: 1 };
let toastTimer;
let searchTimer;
let loadGeneration = 0;

const viewNames = { overview: 'Overview', bookings: 'Bookings', customers: 'Customers', workers: 'Workers', support: 'Live Support', services: 'Services', payments: 'Payments', reviews: 'Reviews', notifications: 'Notifications', reports: 'Reports', settings: 'Settings' };
const main = document.getElementById('main-content');
const modalRoot = document.getElementById('modal-root');
const loginRoot = document.getElementById('login-root');

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
  });
}

async function apiRequest(path, options) {
  const requestOptions = Object.assign({ credentials: 'same-origin' }, options || {});
  requestOptions.headers = Object.assign({}, requestOptions.headers || {});
  const csrf = document.cookie.split(';').map(function (c) { return c.trim(); })
    .find(function (c) { return c.startsWith('apna_admin_csrf='); });
  if (csrf && requestOptions.method && requestOptions.method !== 'GET') {
    requestOptions.headers['X-CSRF-Token'] = decodeURIComponent(csrf.slice('apna_admin_csrf='.length));
  }
  if (requestOptions.body && typeof requestOptions.body !== 'string') {
    requestOptions.headers['Content-Type'] = 'application/json';
    requestOptions.body = JSON.stringify(requestOptions.body);
  }
  let response;
  try {
    response = await fetch(path, requestOptions);
  } catch (error) {
    throw new Error('Could not reach the admin server. Check that the dashboard server is running.');
  }
  if (response.status === 401 && currentAdmin && !requestOptions.signal?.aborted) {
    currentAdmin = null;
    document.body.classList.remove('is-authenticated');
    renderLogin('Your session expired. Please sign in again.');
  }
  if (!response.ok) {
    const payload = await response.json().catch(function () { return {}; });
    const error = new Error(payload.error && payload.error.message ? payload.error.message : 'The request could not be completed.');
    error.status = response.status;
    error.code = payload.error && payload.error.code;
    throw error;
  }
  return response;
}

async function apiData(path, options) {
  const response = await apiRequest(path, options);
  const payload = await response.json();
  return payload.meta ? { data: payload.data, meta: payload.meta } : payload.data;
}

function initials(name) {
  return String(name || '').split(/\s+/).filter(Boolean).slice(0, 2).map(function (part) {
    return part.charAt(0).toUpperCase();
  }).join('') || '—';
}

function displayDate(value) {
  if (!value) return '—';
  const date = new Date(value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z'));
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString();
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length < 4 ? 'Not provided' : '••• ••• ' + digits.slice(-4);
}

function mapWorker(row) {
  return {
    id: row.id,
    name: row.name,
    initials: initials(row.name),
    trade: row.trade,
    area: row.area,
    status: row.verificationStatus,
    accountStatus: row.accountStatus,
    rejectionReason: row.rejectionReason,
    phone: maskPhone(row.phone),
    skills: row.skills,
    experience: row.experienceYears + ' years',
    joined: displayDate(row.createdAt),
    jobs: row.completedJobs,
    rating: row.rating == null ? '—' : Number(row.rating).toFixed(1)
  };
}

function mapBooking(row) {
  const min = row.estimateMin == null ? null : Number(row.estimateMin);
  const max = row.estimateMax == null ? null : Number(row.estimateMax);
  return {
    id: row.id,
    customer: row.customerName,
    initials: initials(row.customerName),
    worker: row.workerName || 'Unassigned',
    trade: row.trade || row.serviceName,
    area: row.area,
    status: row.status,
    time: displayDate(row.createdAt),
    description: row.description,
    estimate: min == null ? 'Not estimated' : 'Rs. ' + min.toLocaleString() + (max == null ? '' : ' – ' + max.toLocaleString())
  };
}

function mapComplaint(row) {
  return {
    id: row.id,
    booking: row.bookingId,
    customer: row.customerName,
    worker: row.workerName || 'Unassigned',
    trade: row.trade,
    area: row.area,
    date: displayDate(row.createdAt),
    status: row.status,
    text: row.description,
    outcome: row.outcome === 'not_upheld' ? 'not-upheld' : (row.outcome || ''),
    note: row.resolutionNote || ''
  };
}

function renderLogin(errorMessage) {
  ++loadGeneration;
  stopSupportRefresh();
  supportThread = null;
  supportSelectedId = '';
  supportConversations = [];
  document.body.classList.remove('is-authenticated');
  loginRoot.innerHTML = '<section class="login-card"><div class="login-brand"><span class="brand-mark" aria-hidden="true">' + icon('home') + '</span><span class="brand-copy"><strong>Apna Mistri Admin</strong><small>Work Today · Grow Tomorrow</small></span></div><h1>Administrator sign in</h1><p>Sign in with the administrator account configured for this dashboard.</p><form class="login-form" id="login-form"><label>Email address<input name="email" type="email" autocomplete="username" required maxlength="254"></label><label>Password<input name="password" type="password" autocomplete="current-password" required maxlength="200"></label><p class="login-error" id="login-error" role="alert">' + escapeHtml(errorMessage || '') + '</p><button class="button button-primary" type="submit">Sign in</button></form><p class="login-security">Only authorized administrator accounts can access customer and worker records.</p></section>';
}

function setAuthenticated(admin) {
  currentAdmin = admin;
  document.body.classList.add('is-authenticated');
  loginRoot.innerHTML = '';
  document.querySelector('.admin-mini .avatar').textContent = initials(admin.name);
  document.getElementById('sign-out').setAttribute('aria-label', 'Logout ' + admin.name);
  document.querySelector('.admin-mini strong').textContent = admin.name;
  document.querySelector('.admin-mini small').textContent = admin.role === 'admin'
    ? 'Super Admin'
    : admin.role.charAt(0).toUpperCase() + admin.role.slice(1);
}

function queryFor(view) {
  const params = new URLSearchParams({ page: String(pageState[view] || 1), limit: '10' });
  if (searchValues[view]) params.set('search', searchValues[view].trim());
  if (view === 'support') {
    params.set('audience', supportAudience);
    params.set('status', supportFilter);
    return params.toString();
  }
  if (view === 'workers' && workerFilter === 'suspended') {
    params.set('accountStatus', 'suspended');
    return params.toString();
  }
  const filter = { bookings: bookingFilter, workers: workerFilter, complaints: complaintFilter }[view] || recordFilters[view];
  if (filter && filter !== 'all') {
    if (view === 'services') params.set('active', filter);
    else params.set('status', filter);
  }
  return params.toString();
}

async function loadCurrentData(quiet) {
  if (!currentAdmin) return;
  const generation = ++loadGeneration;
  stopSupportRefresh();
  const activeSearch = document.activeElement && document.activeElement.matches('[data-search-key]')
    ? { key: document.activeElement.dataset.searchKey, start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd }
    : null;
  loading = true;
  loadError = '';
  if (!quiet) renderApp();
  try {
    if (currentView === 'overview') {
      const results = await Promise.all([
        apiData('/api/admin/dashboard'),
        apiData('/api/admin/reports'),
        apiData('/api/admin/workers?status=pending&limit=3'),
        apiData('/api/admin/bookings?limit=4')
      ]);
      if (generation !== loadGeneration) return;
      dashboardMetrics = results[0];
      reportData = results[1];
      workers = results[2].data.map(mapWorker);
      bookings = results[3].data.map(mapBooking);
      complaints = [];
    } else if (currentView === 'support' && !supportAudience) {
      const results = await Promise.all([apiData('/api/admin/dashboard')]);
      if (generation !== loadGeneration) return;
      dashboardMetrics = results[0];
      supportConversations = [];
      supportThread = null;
      workers = [];
      bookings = [];
      complaints = [];
    } else if (currentView === 'support') {
      const results = await Promise.all([
        apiData('/api/admin/support/conversations?' + queryFor(currentView)),
        apiData('/api/admin/dashboard')
      ]);
      if (generation !== loadGeneration) return;
      supportConversations = results[0].data;
      listMeta.support = results[0].meta;
      dashboardMetrics = results[1];
      supportActiveCount = Number(dashboardMetrics.openSupportChats || 0);
      const thread = supportSelectedId
        ? await apiData('/api/admin/support/conversations/' + encodeURIComponent(supportSelectedId))
        : null;
      if (generation !== loadGeneration) return;
      supportThread = thread;
      workers = [];
      bookings = [];
      complaints = [];
    } else if (currentView === 'reports') {
      const results = await Promise.all([apiData('/api/admin/reports'), apiData('/api/admin/dashboard')]);
      if (generation !== loadGeneration) return;
      reportData = results[0];
      dashboardMetrics = results[1];
      workers = [];
      bookings = [];
      complaints = [];
    } else if (currentView === 'settings') {
      const results = await Promise.all([apiData('/api/admin/settings'), apiData('/api/admin/dashboard')]);
      if (generation !== loadGeneration) return;
      settingsData = results[0].admin;
      dashboardMetrics = results[1];
      workers = [];
      bookings = [];
      complaints = [];
    } else if (currentView === 'services') {
      const results = await Promise.all([
        apiData('/api/admin/services?' + queryFor(currentView)),
        apiData('/api/admin/service-categories?limit=100'),
        apiData('/api/admin/dashboard')
      ]);
      if (generation !== loadGeneration) return;
      records.services = results[0].data;
      listMeta.services = results[0].meta;
      serviceCategories = results[1].data;
      dashboardMetrics = results[2];
      workers = [];
      bookings = [];
      complaints = [];
    } else {
      const results = await Promise.all([
        apiData('/api/admin/' + currentView + '?' + queryFor(currentView)),
        apiData('/api/admin/dashboard')
      ]);
      if (generation !== loadGeneration) return;
      const result = results[0];
      dashboardMetrics = results[1];
      listMeta[currentView] = result.meta;
      if (currentView === 'workers') workers = result.data.map(mapWorker);
      if (currentView === 'bookings') bookings = result.data.map(mapBooking);
      if (currentView === 'complaints') complaints = result.data.map(mapComplaint);
      if (records[currentView]) records[currentView] = result.data;
    }
  } catch (error) {
    if (generation !== loadGeneration) return;
    loadError = error.message;
  } finally {
    if (generation !== loadGeneration) return;
    loading = false;
    renderApp();
    if (activeSearch) {
      const replacement = document.querySelector('[data-search-key="' + activeSearch.key + '"]');
      if (replacement) {
        replacement.focus();
        replacement.setSelectionRange(activeSearch.start, activeSearch.end);
      }
    }
  }
}

function statusLabel(status) {
  const labels = { pending: 'Pending review', approved: 'Verified', rejected: 'Not approved', requested: 'Awaiting response', accepted: 'Accepted', in_progress: 'In progress', declined: 'Declined', completed: 'Completed', cancelled: 'Cancelled', open: 'Open', waiting: 'Waiting', investigating: 'Investigating', resolved: 'Resolved', closed: 'Closed', dismissed: 'Dismissed', active: 'Active', inactive: 'Inactive', succeeded: 'Succeeded', failed: 'Failed', refunded: 'Refunded', visible: 'Visible', hidden: 'Hidden', queued: 'Queued', sent: 'Sent', read: 'Read', suspended: 'Suspended' };
  return labels[status] || status;
}

function statusClass(status) {
  return 'status-' + status;
}

function badge(status) {
  return '<span class="status-badge ' + statusClass(status) + '">' + escapeHtml(statusLabel(status)) + '</span>';
}

function avatar(initials, tone) {
  return '<span class="person-avatar tone-' + (tone || 1) + '" aria-hidden="true">' + escapeHtml(initials) + '</span>';
}

function metricCard(label, value, foot, iconName) {
  return '<article class="metric-card"><div class="metric-top"><span class="metric-label">' + label + '</span><span class="metric-icon">' + icon(iconName) + '</span></div><div class="metric-value">' + value + '</div><div class="metric-foot">' + foot + '</div></article>';
}

function heading(eyebrow, title, description, actions) {
  return '<div class="page-heading"><div><div class="eyebrow">' + eyebrow + '</div><h1>' + title + '</h1><p>' + description + '</p></div>' + (actions ? '<div class="heading-actions">' + actions + '</div>' : '') + '</div>';
}

function sectionPanel(title, subtitle, body, action) {
  return '<section class="panel"><div class="panel-header"><div><h2>' + title + '</h2>' + (subtitle ? '<p>' + subtitle + '</p>' : '') + '</div>' + (action || '') + '</div><div class="panel-body">' + body + '</div></section>';
}

function personCell(name, initials, detail, tone) {
  return '<div class="person-cell">' + avatar(initials, tone) + '<span><strong>' + escapeHtml(name) + '</strong><small>' + escapeHtml(detail) + '</small></span></div>';
}

function bookingRow(booking, index, showAction) {
  return '<tr><td><strong>' + escapeHtml(booking.id) + '</strong></td><td>' + personCell(booking.customer, booking.initials, booking.time, index % 4 + 1) + '</td><td>' + escapeHtml(booking.trade) + '</td><td>' + escapeHtml(booking.area) + '</td><td>' + badge(booking.status) + '</td><td>' + (showAction ? '<button class="table-action" type="button" data-booking-detail="' + escapeHtml(booking.id) + '">Details</button>' : escapeHtml(booking.worker)) + '</td></tr>';
}

function workerRow(worker, index) {
  const action = currentAdmin && currentAdmin.role !== 'support' && worker.status === 'pending'
    ? '<button class="table-action" type="button" data-worker-review="' + escapeHtml(worker.id) + '">Review</button>'
    : '<button class="table-action" type="button" data-worker-review="' + escapeHtml(worker.id) + '">View</button>';
  return '<tr><td>' + personCell(worker.name, worker.initials, worker.id, index % 4 + 1) + '</td><td>' + escapeHtml(worker.trade) + '</td><td>' + escapeHtml(worker.area) + '</td><td>' + escapeHtml(worker.joined) + '</td><td>' + badge(worker.status) + '</td><td>' + badge(worker.accountStatus || 'active') + '</td><td>' + action + '</td></tr>';
}

function filterBar(type, items, selected) {
  return '<div class="filter-group" role="group" aria-label="' + type + ' filters">' + items.map(function (item) {
    return '<button class="filter-chip ' + (selected === item[0] ? 'is-selected' : '') + '" type="button" data-filter-type="' + type + '" data-filter="' + item[0] + '" aria-pressed="' + (selected === item[0]) + '">' + item[1] + '</button>';
  }).join('') + '</div>';
}

function searchBox(key, placeholder) {
  return '<label class="search-wrap">' + icon('search') + '<input class="search-input" id="data-search" data-search-key="' + key + '" type="search" value="' + escapeHtml(searchValues[key]) + '" placeholder="' + placeholder + '" aria-label="' + placeholder + '"></label>';
}

function emptyState(title, description) {
  return '<div class="table-empty"><strong>' + title + '</strong><p>' + description + '</p></div>';
}

function paginationControls(type) {
  const meta = listMeta[type];
  if (!meta || meta.pages < 2) return '';
  return '<div class="table-footer"><span>Page ' + meta.page + ' of ' + meta.pages + ' · ' + meta.total + ' total</span><span class="pagination-actions"><button class="button button-sm" type="button" data-page-type="' + type + '" data-page="' + (meta.page - 1) + '"' + (meta.page <= 1 ? ' disabled' : '') + '>Previous</button><button class="button button-sm" type="button" data-page-type="' + type + '" data-page="' + (meta.page + 1) + '"' + (meta.page >= meta.pages ? ' disabled' : '') + '>Next</button></span></div>';
}

function renderOverview() {
  const pendingCount = dashboardMetrics.pendingWorkers || 0;
  const openSupportCount = dashboardMetrics.openSupportChats || 0;
  const activeBookingCount = dashboardMetrics.activeBookings || 0;
  const completed = dashboardMetrics.completedBookings || 0;
  const recentWorkers = workers.slice(0, 3);
  const recentBookings = bookings.slice(0, 4);
  const demand = reportData.services.slice(0, 4);
  const maxDemand = demand.length ? demand[0].value : 0;
  const demandHtml = demand.map(function (item) {
    const percent = Math.round(item.value / maxDemand * 100);
    return '<div class="demand-row"><span>' + escapeHtml(item.label) + '</span><div class="demand-track"><div class="demand-fill" style="width:' + percent + '%"></div></div><span class="demand-count">' + item.value + '</span></div>';
  }).join('');
  const workerRows = recentWorkers.map(function (worker, index) {
    return '<tr><td>' + personCell(worker.name, worker.initials, worker.id, index + 1) + '</td><td>' + escapeHtml(worker.trade) + '</td><td>' + escapeHtml(worker.area) + '</td><td>' + badge(worker.status) + '</td><td><button class="table-action" type="button" data-worker-review="' + escapeHtml(worker.id) + '">Review</button></td></tr>';
  }).join('');
  const bookingRows = recentBookings.map(function (booking, index) { return bookingRow(booking, index, true); }).join('');

  return heading('Operations', 'Platform overview', 'Here is what needs attention across your Lahore service areas.', '')
    + '<section class="metric-grid" aria-label="Platform summary">'
    + metricCard('Active bookings', activeBookingCount, '<span class="neutral">Requested, accepted, and in progress</span>', 'calendar')
    + metricCard('Workers to verify', pendingCount, '<strong>Needs review</strong> · keep search trusted', 'users')
    + metricCard('Open support chats', openSupportCount, '<strong>Needs response</strong> · customer and worker help', 'chat')
    + metricCard('Gross service value', 'Rs. ' + (Number(dashboardMetrics.revenue || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }), '<span class="neutral">Completed bookings agreed value</span>', 'check')
    + '</section>'
    + '<div class="content-grid">'
    + '<section class="panel"><div class="panel-header"><div><h2>Service demand</h2><p>Current bookings by service category</p></div><button class="text-button" type="button" data-view="reports">View report <span aria-hidden="true">→</span></button></div><div class="panel-body">' + (demandHtml ? '<div class="demand-list">' + demandHtml + '</div>' : emptyState('No booking activity yet', 'Service demand will appear when bookings are added.')) + '<p class="demand-note">Aggregated from the database.</p></div></section>'
    + '<section class="panel"><div class="panel-header"><div><h2>Needs your attention</h2><p>Review these items to keep things moving</p></div></div><div class="panel-body"><div class="attention-list">'
    + '<button class="attention-item" type="button" data-view="workers"><span class="attention-icon">' + icon('users') + '</span><span class="attention-copy"><strong>' + pendingCount + ' worker applications</strong><small>Check identity and trade details</small></span><span class="attention-arrow" aria-hidden="true">›</span></button>'
    + '<button class="attention-item" type="button" data-view="support"><span class="attention-icon red">' + icon('chat') + '</span><span class="attention-copy"><strong>' + openSupportCount + ' open support chats</strong><small>Respond to customers and workers</small></span><span class="attention-arrow" aria-hidden="true">›</span></button>'
    + '<button class="attention-item" type="button" data-view="bookings"><span class="attention-icon green">' + icon('calendar') + '</span><span class="attention-copy"><strong>' + activeBookingCount + ' active bookings</strong><small>Review current request status</small></span><span class="attention-arrow" aria-hidden="true">›</span></button>'
    + '</div></div></section>'
    + '</div>'
    + '<section class="panel compact-panel"><div class="panel-header"><div><h2>Worker applications</h2><p>Latest profiles waiting for verification</p></div><button class="text-button" type="button" data-view="workers">All workers <span aria-hidden="true">→</span></button></div>'
    + (loading ? '<p class="table-empty">Loading dashboard data…</p>' : (workerRows ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>Worker</th><th>Trade</th><th>Area</th><th>Status</th><th><span class="sr-only">Action</span></th></tr></thead><tbody>' + workerRows + '</tbody></table></div>' : emptyState('All caught up', 'There are no worker applications waiting for review.')))
    + '</section>'
    + '<section class="panel compact-panel"><div class="panel-header"><div><h2>Recent bookings</h2><p>Latest customer requests and job updates</p></div><button class="text-button" type="button" data-view="bookings">All bookings <span aria-hidden="true">→</span></button></div>'
    + '<div class="table-wrap"><table class="data-table"><thead><tr><th>Booking</th><th>Customer</th><th>Service</th><th>Area</th><th>Status</th><th><span class="sr-only">Action</span></th></tr></thead><tbody>' + bookingRows + '</tbody></table></div></section>';
}

function renderBookings() {
  const search = searchValues.bookings.trim().toLowerCase();
  const filtered = bookings.filter(function (booking) {
    const matchesStatus = bookingFilter === 'all' || booking.status === bookingFilter;
    const haystack = [booking.id, booking.customer, booking.worker, booking.trade, booking.area, booking.status].join(' ').toLowerCase();
    return matchesStatus && haystack.includes(search);
  });
  const filterItems = [['all', 'All'], ['requested', 'Awaiting response'], ['accepted', 'Accepted'], ['in_progress', 'In progress'], ['completed', 'Completed'], ['cancelled', 'Cancelled'], ['declined', 'Declined']];
  const rows = filtered.map(function (booking, index) { return bookingRow(booking, index, true); }).join('');
  return heading('Marketplace', 'Bookings', 'Review customer requests and current job progress.', '')
    + '<section class="panel"><div class="panel-toolbar"><div class="toolbar">' + searchBox('bookings', 'Search bookings, customers, or workers') + filterBar('bookings', filterItems, bookingFilter) + '</div></div>'
    + (loading ? '<p class="table-empty">Loading bookings…</p>' : (rows ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>Booking</th><th>Customer</th><th>Service</th><th>Area</th><th>Status</th><th><span class="sr-only">Action</span></th></tr></thead><tbody>' + rows + '</tbody></table></div><div class="table-footer"><span>Showing <strong>' + filtered.length + '</strong> of <strong>' + ((listMeta.bookings && listMeta.bookings.total) || 0) + '</strong> bookings</span><span>Statuses follow the booking lifecycle</span></div>' + paginationControls('bookings') : emptyState('No bookings found', 'Try another search or status filter.')))
    + '</section><div class="info-note"><span aria-hidden="true">ⓘ</span><span><strong>Admin view:</strong> booking records and details come from SQLite. Status changes and assignment are available through the protected API lifecycle.</span></div>';
}

function renderWorkers() {
  const search = searchValues.workers.trim().toLowerCase();
  const filtered = workers.filter(function (worker) {
    const matchesStatus = workerFilter === 'all'
      || (workerFilter === 'suspended' ? worker.accountStatus === 'suspended' : worker.status === workerFilter);
    const haystack = [worker.id, worker.name, worker.trade, worker.area, worker.status, worker.accountStatus].join(' ').toLowerCase();
    return matchesStatus && haystack.includes(search);
  });
  const counts = {
    pending: dashboardMetrics.pendingWorkers || 0,
    approved: dashboardMetrics.approvedWorkers || 0,
    rejected: Math.max(0, (dashboardMetrics.workers || 0) - (dashboardMetrics.pendingWorkers || 0) - (dashboardMetrics.approvedWorkers || 0)),
    suspended: dashboardMetrics.suspendedWorkers || 0
  };
  const filterItems = [['pending', 'Pending (' + counts.pending + ')'], ['approved', 'Verified (' + counts.approved + ')'], ['rejected', 'Not approved (' + counts.rejected + ')'], ['suspended', 'Suspended (' + counts.suspended + ')'], ['all', 'All workers']];
  const rows = filtered.map(workerRow).join('');
  return heading('People', 'Workers', 'Review registrations and manage verification status.', '<button class="button" type="button" data-refresh>Refresh records</button>')
    + '<section class="panel"><div class="panel-toolbar"><div class="toolbar">' + searchBox('workers', 'Search by worker, trade, or area') + filterBar('workers', filterItems, workerFilter) + '</div></div>'
    + (loading ? '<p class="table-empty">Loading workers…</p>' : (rows ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>Worker</th><th>Trade</th><th>Area</th><th>Joined</th><th>Verification</th><th>Account</th><th><span class="sr-only">Action</span></th></tr></thead><tbody>' + rows + '</tbody></table></div><div class="table-footer"><span>Showing <strong>' + filtered.length + '</strong> of <strong>' + ((listMeta.workers && listMeta.workers.total) || 0) + '</strong> workers</span><span>Identity documents are not stored in this provisional schema</span></div>' + paginationControls('workers') : emptyState('No workers found', 'Try another search or status filter.')))
    + '</section><div class="info-note"><span aria-hidden="true">ⓘ</span><span><strong>Verification:</strong> approval requires confirmation checks. Identity documents are intentionally not stored in this initial admin database; align secure document storage with the worker module before production verification.</span></div>';
}

function supportAudienceButton(audience, label, description) {
  const selected = supportAudience === audience;
  return '<button class="support-audience-choice ' + (selected ? 'is-selected' : '') + '" type="button" data-support-audience="' + audience + '" aria-pressed="' + selected + '"><span class="support-audience-icon">' + icon(audience === 'customer' ? 'users' : 'wrench') + '</span><span><strong>' + label + '</strong><small>' + description + '</small></span><span class="support-audience-arrow" aria-hidden="true">›</span></button>';
}

function supportConversationRow(conversation) {
  const name = conversation.audience === 'customer' ? conversation.customerName : conversation.workerName;
  const message = conversation.lastMessage || conversation.subject;
  const selected = supportThread && supportThread.id === conversation.id;
  return '<button class="support-conversation ' + (selected ? 'is-selected' : '') + '" type="button" data-support-conversation="' + escapeHtml(conversation.id) + '" aria-pressed="' + Boolean(selected) + '">'
    + avatar(initials(name), conversation.audience === 'customer' ? 1 : 3)
    + '<span class="support-conversation-copy"><span class="support-conversation-title"><strong>' + escapeHtml(name || 'Account') + '</strong><span class="support-audience-tag ' + conversation.audience + '">' + escapeHtml(conversation.audience) + '</span><time>' + escapeHtml(displayDate(conversation.lastMessageAt || conversation.updatedAt)) + '</time></span>'
    + '<span class="support-subject">' + escapeHtml(conversation.subject) + '</span><span class="support-preview">' + escapeHtml(message) + '</span><span class="support-booking-ref">' + (conversation.bookingId ? 'Booking ' + escapeHtml(conversation.bookingId) : 'General support') + '</span></span>'
    + (conversation.unreadCount ? '<span class="support-unread">' + Number(conversation.unreadCount) + '</span>' : '') + '</button>';
}

function supportMessageBubble(message) {
  const adminMessage = message.senderType === 'admin';
  const photo = /^data:image\/(jpeg|png|webp);base64,/.test(message.photoUrl || '')
    ? '<img src="' + escapeHtml(message.photoUrl) + '" alt="Support photo" loading="lazy" decoding="async">'
    : '';
  const body = message.body ? '<p>' + escapeHtml(message.body) + '</p>' : '';
  return '<div class="support-message-row ' + (adminMessage ? 'is-admin' : '') + '"><div class="support-message">' + photo + body + '<small>' + escapeHtml(adminMessage ? 'Admin' : message.senderName) + ' · ' + escapeHtml(new Date(String(message.createdAt).replace(' ', 'T') + (String(message.createdAt).endsWith('Z') ? '' : 'Z')).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) + '</small></div></div>';
}

function supportThreadPanel() {
  if (!supportThread) {
    return '<section class="panel support-thread support-thread-empty"><div class="support-thread-placeholder"><span class="support-placeholder-icon">' + icon('chat') + '</span><h2>Select a support conversation</h2><p>Choose a conversation from the inbox to read the messages and respond.</p></div></section>';
  }
  const conversation = supportThread;
  const participant = conversation.audience === 'customer' ? conversation.customerName : conversation.workerName;
  const active = ['open', 'waiting'].includes(conversation.status);
  const messages = conversation.messages.map(supportMessageBubble).join('');
  const bookingLine = conversation.bookingId
    ? '<div class="support-linked-booking"><strong>Linked booking:</strong> Booking ' + escapeHtml(conversation.bookingId) + ' · ' + escapeHtml(conversation.subject) + (conversation.bookingStatus ? ' · ' + escapeHtml(statusLabel(conversation.bookingStatus)) : '') + (conversation.bookingArea ? ' · ' + escapeHtml(conversation.bookingArea) : '') + '</div>'
    : '<div class="support-linked-booking"><strong>Topic:</strong> ' + escapeHtml(conversation.subject) + ' · Not linked to a booking</div>';
  const canReply = currentAdmin && currentAdmin.role !== 'support';
  const actions = !canReply
    ? ''
    : (active
      ? '<button class="button button-primary button-sm" type="button" data-support-status="resolved" data-support-id="' + escapeHtml(conversation.id) + '">' + icon('check') + ' Mark as resolved</button><button class="button button-danger button-sm" type="button" data-support-status="closed" data-support-id="' + escapeHtml(conversation.id) + '">Close chat</button>'
      : '<button class="button button-sm" type="button" data-support-status="open" data-support-id="' + escapeHtml(conversation.id) + '">Reopen chat</button>');
  const replyArea = !canReply
    ? '<div class="support-closed-note">You have read-only access to this conversation.</div>'
    : (active
      ? '<form class="support-reply-form" data-support-reply="' + escapeHtml(conversation.id) + '"><textarea name="body" maxlength="5000" required placeholder="Reply to ' + escapeHtml(participant || 'participant') + '…" aria-label="Write a support reply"></textarea><button class="button button-primary" type="submit">' + icon('arrow') + ' Send</button></form>'
      : '<div class="support-closed-note">' + (conversation.status === 'resolved' ? 'This conversation is resolved.' : 'This conversation is closed.') + ' Reopen it to send another reply.</div>');
  return '<section class="panel support-thread"><header class="support-thread-header">' + avatar(initials(participant), conversation.audience === 'customer' ? 1 : 3) + '<div class="support-thread-person"><strong>' + escapeHtml(participant || 'Account') + '</strong><span class="support-audience-tag ' + conversation.audience + '">' + escapeHtml(conversation.audience) + '</span><small>Live Support · separate from job chats</small></div>' + badge(conversation.status) + '<div class="support-thread-actions">' + actions + '</div></header>'
    + '<div class="support-thread-content">' + bookingLine + '<div class="support-message-list">' + (messages || emptyState('No messages yet', 'A participant message will appear here.')) + '</div></div>'
    + replyArea + '</section>';
}

function renderSupport() {
  const audienceControls = '<div class="support-audience-step"><div><div class="eyebrow">Step 1</div><h2>Choose who needs support</h2><p>Customer and worker help conversations are kept in separate inboxes.</p></div><div class="support-audience-choices">'
    + supportAudienceButton('customer', 'Customer', 'Customer help chats')
    + supportAudienceButton('worker', 'Worker', 'Worker help chats')
    + '</div></div>';
  if (!supportAudience) {
    return heading('Trust & support', 'Live Support', 'Handle customer and worker help conversations, separately from booking complaints.', '')
      + '<section class="panel support-audience-panel">' + audienceControls + '<div class="support-first-step-note">Choose Customer or Worker to load that support inbox.</div></section>';
  }

  const counts = listMeta.support && listMeta.support.counts ? listMeta.support.counts : {};
  const statusItems = [['open', 'Open ' + (counts.open || 0)], ['waiting', 'Waiting ' + (counts.waiting || 0)], ['resolved', 'Resolved ' + (counts.resolved || 0)], ['closed', 'Closed ' + (counts.closed || 0)], ['all', 'All']];
  const inboxRows = supportConversations.map(supportConversationRow).join('');
  const inbox = '<section class="panel support-inbox"><div class="support-inbox-header"><h2>' + (supportAudience === 'customer' ? 'Customer' : 'Worker') + ' Support Inbox</h2><p>Help conversations · separate from job chats</p></div><div class="support-inbox-toolbar">' + searchBox('support', 'Search name or booking ID…') + filterBar('support-status', statusItems, supportFilter) + '</div><div class="support-conversation-list">'
    + (loading ? '<p class="table-empty">Loading conversations…</p>' : (inboxRows || emptyState('No conversations found', 'Try another status or search, or check the other participant inbox.')))
    + '</div>' + paginationControls('support') + '</section>';
  return heading('Trust & support', 'Live Support', 'Handle customer and worker help conversations, separately from booking complaints.', '')
    + '<div class="support-audience-bar"><span class="support-step-label">Step 1 · Participant type</span>' + supportAudienceButton('customer', 'Customer', 'Customer inbox') + supportAudienceButton('worker', 'Worker', 'Worker inbox') + '</div>'
    + '<div class="support-layout">' + inbox + supportThreadPanel() + '</div>';
}

function stopSupportRefresh() {
  clearTimeout(supportTimer);
  if (supportRequest) supportRequest.abort();
  supportRequest = null;
}

function nearSupportEnd(list) {
  return list.scrollHeight - list.clientHeight - list.scrollTop <= 32;
}

function appendSupportMessages(thread, messages) {
  const list = main.querySelector('.support-message-list');
  const atEnd = nearSupportEnd(list);
  if (!thread.messages.length) list.replaceChildren();
  list.insertAdjacentHTML('beforeend', messages.map(supportMessageBubble).join(''));
  thread.messages.push(...messages);
  if (atEnd) list.scrollTop = list.scrollHeight;

  const row = supportConversations.find(item => item.id === thread.id);
  if (row) {
    const last = messages[messages.length - 1];
    row.lastMessage = last.body;
    row.lastMessageAt = last.createdAt;
    const selected = main.querySelector('.support-conversation.is-selected');
    selected.querySelector('.support-preview').textContent = last.body || row.subject;
    selected.querySelector('time').textContent = displayDate(last.createdAt);
  }
}

// Keep one request in flight, scoped to this visible selection and its message IDs.
function watchSupportThread(resume = false) {
  stopSupportRefresh();
  const thread = supportThread;
  if (!currentAdmin || currentView !== 'support' || loading || document.hidden || !thread ||
      thread.id !== supportSelectedId || thread.audience !== supportAudience) return;

  const active = () => ['open', 'waiting'].includes(thread.status);
  const path = '/api/admin/support/conversations/' + encodeURIComponent(thread.id);
  const unread = message => message.senderType !== 'admin' && !message.readAt;
  if (thread.needsRead === undefined) thread.needsRead = thread.messages.some(unread);
  let delay = 2500;

  async function refresh(fetchChanges) {
    const request = new AbortController();
    supportRequest = request;
    const signal = request.signal;
    const timeout = setTimeout(() => request.abort(), 12000);
    let more = false;
    try {
      if (fetchChanges) {
        const after = thread.messages.at(-1)?.id || 0;
        const next = await apiData(path + '?after=' + after, { signal, cache: 'no-store' });
        if (signal.aborted || document.hidden || next.id !== thread.id || next.audience !== thread.audience) return;
        const fresh = next.messages.filter(message => message.id > after);
        if (fresh.length) {
          appendSupportMessages(thread, fresh);
          thread.needsRead = thread.needsRead || fresh.some(unread);
        }
        more = next.more;
        if (!more && thread.status !== next.status) {
          thread.status = next.status;
          if (active()) {
            main.querySelector('.support-thread-header .status-badge').outerHTML = badge(thread.status);
          } else {
            const list = main.querySelector('.support-message-list');
            const scrollTop = nearSupportEnd(list) ? list.scrollHeight : list.scrollTop;
            main.querySelector('.support-thread').outerHTML = supportThreadPanel();
            main.querySelector('.support-message-list').scrollTop = scrollTop;
          }
        }
      }
      if (thread.needsRead && currentAdmin.role !== 'support') {
        await apiData(path + '/read', { method: 'POST', body: { through: thread.messages.at(-1).id }, signal });
        if (signal.aborted) return;
        thread.needsRead = false;
        const row = supportConversations.find(item => item.id === thread.id);
        if (row) row.unreadCount = 0;
        main.querySelector('.support-conversation.is-selected .support-unread')?.remove();
      }
      delay = 2500;
    } catch (error) {
      if ([401, 403, 404].includes(error.status)) return;
      more = false;
      delay = Math.min(delay * 2, 30000);
    } finally {
      clearTimeout(timeout);
    }
    if (supportRequest === request && active() && !document.hidden) {
      supportTimer = setTimeout(() => refresh(true), more ? 0 : delay);
    }
  }
  refresh(resume && active());
}

document.addEventListener('visibilitychange', () => watchSupportThread(true));
window.addEventListener('pagehide', stopSupportRefresh);
window.addEventListener('pageshow', event => { if (event.persisted) watchSupportThread(true); });

async function selectSupportConversation(conversationId) {
  const generation = ++loadGeneration;
  stopSupportRefresh();
  supportSelectedId = conversationId;
  supportThread = null;
  loading = true;
  renderApp();
  try {
    const thread = await apiData('/api/admin/support/conversations/' + encodeURIComponent(conversationId));
    if (generation === loadGeneration) supportThread = thread;
  } catch (error) {
    if (generation === loadGeneration) showToast(error.message);
  } finally {
    if (generation !== loadGeneration) return;
    loading = false;
    renderApp();
  }
}

function complaintCard(complaint) {
  const outcome = complaint.outcome === 'upheld' ? 'Upheld' : (complaint.outcome === 'not-upheld' ? 'Not upheld' : '');
  const resolution = complaint.note ? '<p class="resolution-note"><strong>Resolution note:</strong> ' + escapeHtml(complaint.note) + '</p>' : '';
  const active = complaint.status === 'open' || complaint.status === 'investigating';
  const action = active
    ? '<button class="button button-primary button-sm" type="button" data-complaint-review="' + escapeHtml(complaint.id) + '">' + (currentAdmin.role === 'support' ? 'View complaint' : 'Review complaint') + '</button>'
    : '<span class="resolved-note">' + escapeHtml(outcome || statusLabel(complaint.status)) + '<br>Decision recorded</span>';
  return '<article class="complaint-card"><div class="complaint-main"><span class="complaint-mark">' + icon('flag') + '</span><div class="complaint-copy"><div class="complaint-title"><strong>' + escapeHtml(complaint.id) + ' · ' + escapeHtml(complaint.trade) + '</strong>' + badge(complaint.status) + '</div><p>' + escapeHtml(complaint.text) + '</p>' + resolution + '<div class="complaint-meta"><span>' + escapeHtml(complaint.customer) + ' → ' + escapeHtml(complaint.worker) + '</span><span>' + escapeHtml(complaint.booking) + '</span><span>' + escapeHtml(complaint.area) + '</span><span>' + escapeHtml(complaint.date) + '</span></div></div></div><div class="complaint-actions">' + action + '</div></article>';
}

function renderComplaints() {
  const search = searchValues.complaints.trim().toLowerCase();
  const filtered = complaints.filter(function (complaint) {
    const matchesStatus = complaintFilter === 'all' || complaint.status === complaintFilter
      || (complaintFilter === 'open' && complaint.status === 'investigating');
    const haystack = [complaint.id, complaint.booking, complaint.customer, complaint.worker, complaint.trade, complaint.area, complaint.text].join(' ').toLowerCase();
    return matchesStatus && haystack.includes(search);
  });
  const counts = dashboardMetrics.complaintsByStatus || {};
  const openCount = (counts.open || 0) + (counts.investigating || 0);
  const filterItems = [['open', 'Open (' + openCount + ')'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed'], ['all', 'All']];
  return heading('Trust & support', 'Complaints', 'Review customer reports and record a clear outcome.', '')
    + '<section class="panel"><div class="panel-toolbar"><div class="toolbar">' + searchBox('complaints', 'Search complaints, booking, or people') + filterBar('complaints', filterItems, complaintFilter) + '</div></div>'
    + (loading ? '<p class="table-empty">Loading complaints…</p>' : (filtered.length ? '<div class="complaint-list" style="padding: 14px;">' + filtered.map(complaintCard).join('') + '</div><div class="table-footer"><span>Showing <strong>' + filtered.length + '</strong> of <strong>' + ((listMeta.complaints && listMeta.complaints.total) || 0) + '</strong> complaints</span><span>Resolution is recorded in SQLite</span></div>' + paginationControls('complaints') : emptyState('No complaints found', 'Try another search or status filter.')))
    + '</section><div class="info-note"><span aria-hidden="true">ⓘ</span><span><strong>Review fairly:</strong> record whether the complaint is upheld. An upheld complaint affects the worker trust score under the current SRS.</span></div>';
}

function chartRows(data) {
  if (!data.length) return emptyState('No report data yet', 'Bookings will appear here when available.');
  return data.map(function (item, index) {
    return '<div class="bar-chart-row"><span>' + escapeHtml(item.label) + '</span><div class="bar-chart-track"><div class="bar-chart-fill" style="width:' + item.percent + '%"></div></div><span class="chart-value">' + item.value + '</span></div>';
  }).join('');
}

function genericTablePage(view, title, description, headers, rows, action) {
  const search = searchBox(view, 'Search ' + title.toLowerCase());
  const options = {
    customers: [['all', 'All'], ['active', 'Active'], ['inactive', 'Inactive']],
    services: [['all', 'All'], ['true', 'Active'], ['false', 'Inactive']],
    payments: [['all', 'All'], ['pending', 'Pending'], ['succeeded', 'Succeeded'], ['failed', 'Failed'], ['refunded', 'Refunded']],
    reviews: [['all', 'All'], ['visible', 'Visible'], ['hidden', 'Hidden']],
    notifications: [['all', 'All'], ['queued', 'Queued'], ['sent', 'Sent'], ['failed', 'Failed'], ['read', 'Read']]
  }[view];
  const filters = options ? filterBar(view, options, recordFilters[view]) : '';
  const content = rows.length
    ? '<div class="table-wrap"><table class="data-table"><thead><tr>' + headers.map(function (header) { return '<th>' + header + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>' + paginationControls(view)
    : emptyState('No ' + title.toLowerCase() + ' found', 'Try another search or refresh the records.');
  return heading('Administration', title, description, action || '')
    + '<section class="panel"><div class="panel-toolbar"><div class="toolbar">' + search + filters + '</div></div>'
    + (loading ? '<p class="table-empty">Loading ' + title.toLowerCase() + '…</p>' : content) + '</section>';
}

function renderCustomers() {
  const rows = records.customers.map(function (item) {
    return '<tr><td><strong>' + escapeHtml(item.id) + '</strong></td><td>' + escapeHtml(item.name) + '</td><td>' + escapeHtml(item.email || '—') + '</td><td>' + escapeHtml(maskPhone(item.phone)) + '</td><td>' + escapeHtml(item.area || item.city || '—') + '</td><td>' + badge(item.status) + '</td><td><button class="table-action" type="button" data-customer-edit="' + escapeHtml(item.id) + '">' + (currentAdmin.role === 'support' ? 'View' : 'Edit') + '</button></td></tr>';
  });
  return genericTablePage('customers', 'Customers', 'Find existing customer accounts and make necessary corrections. New accounts are created through customer registration.', ['ID', 'Customer', 'Email', 'Phone', 'Area', 'Status', 'Action'], rows, '');
}

function renderServices() {
  const rows = records.services.map(function (item) {
    return '<tr><td><strong>' + escapeHtml(item.name) + '</strong><small class="table-subtext">' + escapeHtml(item.description || '') + '</small></td><td>' + escapeHtml(item.categoryName || '—') + '</td><td>PKR ' + (Number(item.basePrice || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</td><td>' + badge(item.active ? 'active' : 'inactive') + '</td><td>' + (currentAdmin.role === 'admin' ? '<button class="table-action" type="button" data-service-edit="' + escapeHtml(item.id) + '">Edit</button>' : '—') + '</td></tr>';
  });
  const action = currentAdmin && currentAdmin.role === 'admin' ? '<button class="button" type="button" data-category-create>Add category</button> <button class="button button-primary" type="button" data-service-create>' + icon('plus') + ' Add service</button>' : '';
  const page = genericTablePage('services', 'Services', 'Manage the service catalog and categories. Prices are stored as integer minor currency units.', ['Service', 'Category', 'Base price', 'Status', 'Action'], rows, action);
  const categoryRows = serviceCategories.map(function (item) {
    return '<tr><td><strong>' + escapeHtml(item.name) + '</strong></td><td>' + escapeHtml(item.description || '—') + '</td><td>' + badge(item.active ? 'active' : 'inactive') + '</td><td>' + (currentAdmin && currentAdmin.role === 'admin' ? '<button class="table-action" type="button" data-category-edit="' + escapeHtml(item.id) + '">Edit</button>' : '—') + '</td></tr>';
  }).join('');
  return page + sectionPanel('Service categories', 'Group related services for customer discovery.', categoryRows ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>Category</th><th>Description</th><th>Status</th><th>Action</th></tr></thead><tbody>' + categoryRows + '</tbody></table></div>' : emptyState('No categories found', 'Add a category to organize services.'), '');
}

function renderPayments() {
  const rows = records.payments.map(function (item) {
    return '<tr><td><strong>#' + escapeHtml(item.id) + '</strong></td><td>' + escapeHtml(item.bookingId) + '</td><td>' + escapeHtml(item.customerName || '—') + '</td><td>' + escapeHtml(item.currency || 'PKR') + ' ' + (Number(item.amount || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</td><td>' + escapeHtml(item.method || '—') + '</td><td>' + badge(item.status) + '</td><td>' + escapeHtml(displayDate(item.createdAt)) + '</td></tr>';
  });
  return genericTablePage('payments', 'Payments', 'Review payment records. Successful payments are confirmed only by a verified provider webhook.', ['Payment', 'Booking', 'Customer', 'Amount', 'Method', 'Status', 'Created'], rows, '');
}

function renderReviews() {
  const rows = records.reviews.map(function (item) {
    const action = currentAdmin && currentAdmin.role !== 'support'
      ? '<button class="table-action" type="button" data-review-moderate="' + escapeHtml(item.id) + '" data-next-status="' + (item.moderationStatus === 'hidden' ? 'visible' : 'hidden') + '">' + (item.moderationStatus === 'hidden' ? 'Show' : 'Hide') + '</button>'
      : '—';
    return '<tr><td><strong>' + escapeHtml(item.customerName || 'Customer') + '</strong><small class="table-subtext">' + escapeHtml(item.workerName || 'Worker') + '</small></td><td>' + '★'.repeat(Math.max(0, Math.min(5, Number(item.rating) || 0))) + ' ' + escapeHtml(item.rating) + '</td><td>' + escapeHtml(item.body || '') + '</td><td>' + badge(item.moderationStatus) + '</td><td>' + action + '</td></tr>';
  });
  return genericTablePage('reviews', 'Reviews', 'Review customer feedback and hide content that violates platform policy with a recorded reason.', ['People', 'Rating', 'Review', 'Visibility', 'Action'], rows, '');
}

function renderNotifications() {
  const rows = records.notifications.map(function (item) {
    const action = item.status !== 'read' && currentAdmin && currentAdmin.role !== 'support'
      ? '<button class="table-action" type="button" data-notification-read="' + escapeHtml(item.id) + '">Mark read</button>'
      : '—';
    return '<tr><td>' + escapeHtml(item.recipientType) + ' · ' + escapeHtml(item.recipientId) + '</td><td><strong>' + escapeHtml(item.title) + '</strong><small class="table-subtext">' + escapeHtml(item.body) + '</small></td><td>' + badge(item.status) + '</td><td>' + escapeHtml(displayDate(item.createdAt)) + '</td><td>' + action + '</td></tr>';
  });
  const action = currentAdmin && currentAdmin.role !== 'support' ? '<button class="button button-primary" type="button" data-notification-create>' + icon('plus') + ' Queue notification</button>' : '';
  return genericTablePage('notifications', 'Notifications', 'Queue in-app notifications for existing accounts. Delivery requires a configured notification worker.', ['Recipient', 'Message', 'Status', 'Created', 'Action'], rows, action);
}

function renderSettings() {
  if (!settingsData) return heading('Administration', 'Settings', 'Manage your administrator profile and password.', '');
  const canEdit = currentAdmin && currentAdmin.role === 'admin';
  return heading('Administration', 'Settings', 'Manage your administrator profile and password.', '')
    + '<div class="settings-grid"><section class="panel"><div class="panel-header"><div><h2>Administrator profile</h2><p>Changes apply to your signed-in account.</p></div></div><div class="panel-body"><form data-profile-form><label class="form-label" for="profile-name">Name</label><input class="form-input" id="profile-name" name="name" maxlength="120" required value="' + escapeHtml(settingsData.name) + '"' + (canEdit ? '' : ' disabled') + '><label class="form-label" for="profile-email">Email</label><input class="form-input" id="profile-email" name="email" type="email" maxlength="254" required value="' + escapeHtml(settingsData.email) + '"' + (canEdit ? '' : ' disabled') + '><button class="button button-primary" type="submit"' + (canEdit ? '' : ' disabled') + '>Save profile</button></form></div></section>'
    + '<section class="panel"><div class="panel-header"><div><h2>Change password</h2><p>Use at least 12 characters. Existing sessions will be revoked.</p></div></div><div class="panel-body"><form data-password-form><label class="form-label" for="current-password">Current password</label><input class="form-input" id="current-password" name="currentPassword" type="password" autocomplete="current-password" required maxlength="200"' + (canEdit ? '' : ' disabled') + '><label class="form-label" for="new-password">New password</label><input class="form-input" id="new-password" name="newPassword" type="password" autocomplete="new-password" minlength="12" required maxlength="200"' + (canEdit ? '' : ' disabled') + '><button class="button button-primary" type="submit"' + (canEdit ? '' : ' disabled') + '>Update password</button></form></div></section></div>';
}

function customerDialog(customerId) {
  const editing = Boolean(customerId);
  const canEdit = currentAdmin.role !== 'support';
  const disabled = canEdit ? '' : ' disabled';
  const customer = records.customers.find(function (item) { return item.id === customerId; });
  if (!customer) return;
  openModal('<div class="modal-header"><div><div class="eyebrow">Customer account · ' + escapeHtml(customer.id) + '</div><h2>' + (canEdit ? 'Edit customer' : 'Customer details') + '</h2></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div><form data-entity-form="customers" data-entity-id="' + escapeHtml(customerId) + '"><div class="modal-body">'
    + '<label class="form-label" for="customer-name">Name</label><input class="form-input" id="customer-name" name="name" maxlength="120" required value="' + escapeHtml(customer.name || '') + '"' + disabled + '>'
    + '<label class="form-label" for="customer-email">Email</label><input class="form-input" id="customer-email" name="email" type="email" maxlength="254" value="' + escapeHtml(customer.email || '') + '"' + disabled + '>'
    + '<label class="form-label" for="customer-phone">Phone</label><input class="form-input" id="customer-phone" name="phone" maxlength="40" required value="' + escapeHtml(customer.phone || '') + '"' + disabled + '>'
    + '<label class="form-label" for="customer-area">Area</label><input class="form-input" id="customer-area" name="area" maxlength="120" value="' + escapeHtml(customer.area || '') + '"' + disabled + '>'
    + '<label class="form-label" for="customer-city">City</label><input class="form-input" id="customer-city" name="city" maxlength="120" value="' + escapeHtml(customer.city || '') + '"' + disabled + '>'
    + (editing ? '<label class="form-label" for="customer-status">Account status</label><select class="form-select" id="customer-status" name="status"' + disabled + '><option value="active"' + (customer.status === 'active' ? ' selected' : '') + '>Active</option><option value="inactive"' + (customer.status === 'inactive' ? ' selected' : '') + '>Inactive</option></select>' : '')
    + '</div><div class="modal-footer"><button class="button" type="button" data-modal-close>Close</button>' + (canEdit ? '<button class="button button-primary" type="submit">Save changes</button>' : '') + '</div></form>');
}

function serviceDialog(serviceId) {
  const editing = Boolean(serviceId);
  const service = editing ? records.services.find(function (item) { return String(item.id) === String(serviceId); }) : {};
  const categories = serviceCategories.filter(function (item) { return item.active; }).map(function (item) {
    return '<option value="' + escapeHtml(item.id) + '"' + (String(item.id) === String(service.categoryId) ? ' selected' : '') + '>' + escapeHtml(item.name) + '</option>';
  }).join('');
  openModal('<div class="modal-header"><div><div class="eyebrow">Service catalog</div><h2>' + (editing ? 'Edit service' : 'Add service') + '</h2></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div><form data-entity-form="services" data-entity-id="' + escapeHtml(serviceId || '') + '"><div class="modal-body">'
    + '<label class="form-label" for="service-name">Name</label><input class="form-input" id="service-name" name="name" maxlength="120" required value="' + escapeHtml(service.name || '') + '">'
    + '<label class="form-label" for="service-category">Category</label><select class="form-select" id="service-category" name="categoryId" required>' + categories + '</select>'
    + '<label class="form-label" for="service-description">Description</label><textarea class="form-textarea" id="service-description" name="description" maxlength="1000">' + escapeHtml(service.description || '') + '</textarea>'
    + '<label class="form-label" for="service-price">Base price (paisa)</label><input class="form-input" id="service-price" name="basePrice" type="number" min="0" step="1" required value="' + escapeHtml(service.basePrice == null ? 0 : service.basePrice) + '">'
    + (editing ? '<label class="check-row"><input type="checkbox" name="active"' + (service.active ? ' checked' : '') + '> Available for new bookings</label>' : '')
    + '</div><div class="modal-footer"><button class="button" type="button" data-modal-close>Cancel</button><button class="button button-primary" type="submit">Save service</button></div></form>');
}

function categoryDialog(categoryId) {
  const category = categoryId ? serviceCategories.find(function (item) { return String(item.id) === String(categoryId); }) : null;
  openModal('<div class="modal-header"><div><div class="eyebrow">Service catalog</div><h2>' + (category ? 'Edit category' : 'Add category') + '</h2></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div><form data-entity-form="service-categories" data-entity-id="' + escapeHtml(category ? category.id : '') + '"><div class="modal-body"><label class="form-label" for="category-name">Name</label><input class="form-input" id="category-name" name="name" maxlength="100" required value="' + escapeHtml(category ? category.name : '') + '"><label class="form-label" for="category-description">Description</label><textarea class="form-textarea" id="category-description" name="description" maxlength="500">' + escapeHtml(category ? category.description : '') + '</textarea>' + (category ? '<label class="check-row"><input type="checkbox" name="active"' + (category.active ? ' checked' : '') + '> Available for new services</label>' : '') + '</div><div class="modal-footer"><button class="button" type="button" data-modal-close>Cancel</button><button class="button button-primary" type="submit">' + (category ? 'Save category' : 'Create category') + '</button></div></form>');
}

function notificationDialog() {
  openModal('<div class="modal-header"><div><div class="eyebrow">Notifications</div><h2>Queue notification</h2></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div><form data-entity-form="notifications"><div class="modal-body"><label class="form-label" for="recipient-type">Recipient type</label><select class="form-select" id="recipient-type" name="recipientType"><option value="customer">Customer</option><option value="worker">Worker</option><option value="admin">Admin</option></select><label class="form-label" for="recipient-id">Recipient ID</label><input class="form-input" id="recipient-id" name="recipientId" maxlength="50" required><label class="form-label" for="notification-title">Title</label><input class="form-input" id="notification-title" name="title" maxlength="120" required><label class="form-label" for="notification-body">Message</label><textarea class="form-textarea" id="notification-body" name="body" maxlength="1000" required></textarea><p class="form-help">This creates a queued in-app notification. It is not delivered until a notification worker is integrated.</p></div><div class="modal-footer"><button class="button" type="button" data-modal-close>Cancel</button><button class="button button-primary" type="submit">Queue notification</button></div></form>');
}

function reviewModerationDialog(reviewId, status) {
  const review = records.reviews.find(function (item) { return String(item.id) === String(reviewId); });
  if (!review) return;
  const hiding = status === 'hidden';
  openModal('<div class="modal-header"><div><div class="eyebrow">Review moderation · #' + escapeHtml(review.id) + '</div><h2>' + (hiding ? 'Hide review' : 'Make review visible') + '</h2></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div><div class="modal-body"><p>' + escapeHtml(review.body) + '</p>' + (hiding ? '<label class="form-label" for="moderation-note">Reason for hiding (required)</label><textarea class="form-textarea" id="moderation-note" maxlength="500" required></textarea>' : '') + '</div><div class="modal-footer"><button class="button" type="button" data-modal-close>Cancel</button><button class="button button-primary" type="button" data-review-save="' + escapeHtml(review.id) + '" data-review-status="' + status + '">Save moderation</button></div>');
}

function renderReports() {
  function chartData(rows) {
    const max = rows.length ? rows[0].value : 0;
    return rows.map(function (row) {
      return { label: row.label, value: row.value, percent: max ? Math.round(row.value / max * 100) : 0 };
    });
  }
  const areas = chartData(reportData.areas || []);
  const categories = chartData(reportData.services || []);
  const topWorkers = (reportData.workers || []).slice(0, 4);
  const rankings = topWorkers.map(function (worker, index) {
    return '<div class="ranking-row"><span class="rank-number">0' + (index + 1) + '</span>' + personCell(worker.name, initials(worker.name), worker.trade + ' · ' + worker.area, index + 1) + '<span class="rank-score">' + (worker.rating == null ? '—' : Number(worker.rating).toFixed(1)) + ' ★</span></div>';
  }).join('');
  const activity = reportData.activity || {};
  return heading('Insights', 'Reports', 'Demand and worker activity calculated from the database.', '<button class="button button-primary" type="button" data-download-report>' + icon('download') + ' Download CSV</button>')
    + '<div class="reports-grid">'
    + '<section class="panel report-panel"><div class="panel-header"><div><h2>Demand by area</h2><p>Bookings grouped by area</p></div><span class="period-pill">All records</span></div><div class="panel-body"><div class="bar-chart">' + chartRows(areas) + '</div><p class="report-footnote">Use this view to see where worker coverage may need attention.</p></div></section>'
    + '<section class="panel report-panel"><div class="panel-header"><div><h2>Popular services</h2><p>Bookings grouped by category</p></div><span class="period-pill">All records</span></div><div class="panel-body"><div class="bar-chart">' + chartRows(categories) + '</div><p class="report-footnote">Counts are aggregated directly from SQLite.</p></div></section>'
    + '<section class="panel report-panel"><div class="panel-header"><div><h2>Worker performance</h2><p>Verified workers with completed jobs</p></div></div><div class="panel-body"><div class="ranking-list">' + (rankings || emptyState('No verified workers yet', 'Worker performance will appear here after jobs are completed.')) + '</div><p class="report-footnote">Ratings and completed jobs come from the worker records.</p></div></section>'
    + '<section class="panel report-panel"><div class="panel-header"><div><h2>Activity summary</h2><p>Database-wide marketplace totals</p></div></div><div class="panel-body"><div class="detail-grid"><div class="detail-item"><span class="detail-label">Total bookings</span><span class="detail-value">' + (activity.totalBookings || 0) + '</span></div><div class="detail-item"><span class="detail-label">Completed</span><span class="detail-value">' + (activity.completedBookings || 0) + '</span></div><div class="detail-item"><span class="detail-label">Accepted</span><span class="detail-value">' + (activity.acceptedBookings || 0) + '</span></div><div class="detail-item"><span class="detail-label">Open complaints</span><span class="detail-value">' + (activity.openComplaints || 0) + '</span></div></div><p class="report-footnote">Gross service value: PKR ' + (Number(activity.verifiedRevenue || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '.</p></div></section>'
    + '</div>';
}

function updateNavCounts() {
  document.getElementById('booking-nav-count').textContent = dashboardMetrics.pendingBookings || 0;
  document.getElementById('worker-nav-count').textContent = dashboardMetrics.pendingWorkers || 0;
  document.getElementById('support-nav-count').textContent = supportActiveCount || dashboardMetrics.openSupportChats || 0;
}

function renderApp() {
  const renderers = { overview: renderOverview, bookings: renderBookings, customers: renderCustomers, workers: renderWorkers, support: renderSupport, services: renderServices, payments: renderPayments, reviews: renderReviews, notifications: renderNotifications, reports: renderReports, settings: renderSettings };
  const banner = loadError
    ? '<div class="demo-banner"><strong>Could not load data</strong><span>' + escapeHtml(loadError) + '</span></div>'
    : '<div class="demo-banner"><strong>Connected to admin API</strong><span>Records and decisions are stored in SQLite. Customer and worker modules can integrate through the documented API contract.</span></div>';
  main.innerHTML = banner + renderers[currentView]();
  document.getElementById('breadcrumb-current').textContent = viewNames[currentView];
  document.querySelectorAll('.nav-button').forEach(function (button) {
    const active = button.dataset.view === currentView;
    button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  });
  updateNavCounts();
  if (!loading && currentView === 'support' && supportThread) {
    const list = main.querySelector('.support-message-list');
    // A lazy photo can increase the height after its bubble has been appended.
    let following = true;
    list.addEventListener('scroll', () => { following = nearSupportEnd(list); });
    list.addEventListener('load', () => { if (following) list.scrollTop = list.scrollHeight; }, true);
    list.scrollTop = list.scrollHeight;
    watchSupportThread();
  }
}

function setView(view) {
  if (!viewNames[view]) return;
  currentView = view;
  document.getElementById('sidebar').classList.remove('is-open');
  document.getElementById('mobile-menu').setAttribute('aria-expanded', 'false');
  loadCurrentData();
}

function showToast(message) {
  const region = document.getElementById('toast-region');
  region.innerHTML = '<div class="toast">' + escapeHtml(message) + '</div>';
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(function () { region.innerHTML = ''; }, 3200);
}

function openModal(content) {
  modalRoot.innerHTML = '<dialog class="modal">' + content + '</dialog>';
  const dialog = modalRoot.querySelector('dialog');
  dialog.addEventListener('close', function () { modalRoot.innerHTML = ''; }, { once: true });
  dialog.addEventListener('click', function (event) {
    const rect = dialog.getBoundingClientRect();
    const outside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    if (outside) closeModal();
  });
  dialog.showModal();
}

function closeModal() {
  const dialog = modalRoot.querySelector('dialog');
  if (dialog && dialog.open) dialog.close();
  else modalRoot.innerHTML = '';
}

function workerDialog(workerId) {
  const worker = workers.find(function (item) { return item.id === workerId; });
  if (!worker) return;
  const pending = worker.status === 'pending';
  const canDecide = pending && currentAdmin.role !== 'support';
  openModal(
    '<div class="modal-header"><div><div class="eyebrow">Worker verification · ' + escapeHtml(worker.id) + '</div><h2>' + escapeHtml(worker.name) + '</h2><p>' + escapeHtml(worker.trade) + ' · ' + escapeHtml(worker.area) + '</p></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div>'
    + '<div class="modal-body"><div class="detail-grid">'
    + '<div class="detail-item"><span class="detail-label">Phone</span><span class="detail-value">' + escapeHtml(worker.phone) + '</span></div>'
    + '<div class="detail-item"><span class="detail-label">Account status</span><span class="detail-value">' + escapeHtml(worker.accountStatus || 'active') + '</span></div>'
    + '<div class="detail-item"><span class="detail-label">Experience</span><span class="detail-value">' + escapeHtml(worker.experience) + '</span></div>'
    + '<div class="detail-item"><span class="detail-label">Joined</span><span class="detail-value">' + escapeHtml(worker.joined) + '</span></div>'
    + (worker.rejectionReason ? '<div class="detail-item wide"><span class="detail-label">Rejection reason</span><span class="detail-value">' + escapeHtml(worker.rejectionReason) + '</span></div>' : '')
    + '<div class="detail-item wide"><span class="detail-label">Skills offered</span><span class="detail-value">' + escapeHtml(worker.skills) + '</span></div>'
    + '<div class="detail-item wide"><span class="detail-label">Current status</span><span class="detail-value">' + badge(worker.status) + '</span></div>'
    + '</div><p class="privacy-note">Identity documents are not stored in this provisional database. Confirm identity using the secure worker-module process before approval.</p>'
    + (canDecide ? '<div class="check-list"><label class="check-row"><input type="checkbox" data-verification-check> I checked the submitted identity using the approved secure process.</label><label class="check-row"><input type="checkbox" data-verification-check> I checked the worker’s trade and skills.</label></div><label class="form-label" for="worker-rejection-reason">Rejection reason (required to reject)</label><textarea class="form-textarea" id="worker-rejection-reason" maxlength="500" placeholder="Explain what needs correction or why the application is declined..."></textarea>' : '')
    + '</div>'
    + '<div class="modal-footer">' + (canDecide ? '<button class="button button-danger" type="button" data-worker-decision="rejected" data-worker-id="' + escapeHtml(worker.id) + '">Reject</button><button class="button button-primary" type="button" data-worker-decision="approved" data-worker-id="' + escapeHtml(worker.id) + '" disabled>Approve worker</button>' : '<button class="button" type="button" data-modal-close>Close</button>') + '</div>'
  );
}

async function bookingDialog(bookingId) {
  try {
    const results = await Promise.all([
      apiData('/api/admin/bookings/' + encodeURIComponent(bookingId)),
      apiData('/api/admin/workers?status=approved&limit=100')
    ]);
    const row = results[0];
    const booking = mapBooking(row);
    const canManage = currentAdmin.role !== 'support';
    const allowed = {
      requested: ['accepted', 'declined', 'cancelled'],
      accepted: ['in_progress', 'cancelled'],
      in_progress: ['completed', 'cancelled'],
      completed: [],
      declined: [],
      cancelled: []
    }[row.status] || [];
    const statuses = [row.status].concat(allowed);
    const statusOptions = statuses.map(function (status) {
      return '<option value="' + status + '"' + (row.status === status ? ' selected' : '') + '>' + escapeHtml(statusLabel(status)) + '</option>';
    }).join('');
    const workersOptions = results[1].data.filter(function (worker) { return worker.accountStatus === 'active'; }).map(function (worker) {
      return '<option value="' + escapeHtml(worker.id) + '"' + (worker.id === row.workerId ? ' selected' : '') + '>' + escapeHtml(worker.name + ' · ' + worker.trade) + '</option>';
    }).join('');
    openModal(
      '<div class="modal-header"><div><div class="eyebrow">Booking details · ' + escapeHtml(booking.id) + '</div><h2>' + escapeHtml(booking.trade) + ' request</h2><p>' + escapeHtml(booking.time) + ' · ' + escapeHtml(booking.area) + '</p></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div>'
      + '<div class="modal-body"><div class="detail-grid">'
      + '<div class="detail-item"><span class="detail-label">Customer</span><span class="detail-value">' + escapeHtml(booking.customer) + ' · ' + escapeHtml(row.customerId) + '</span></div>'
      + '<div class="detail-item"><span class="detail-label">Worker</span><span class="detail-value">' + escapeHtml(booking.worker) + (row.workerId ? ' · ' + escapeHtml(row.workerId) : '') + '</span></div>'
      + '<div class="detail-item"><span class="detail-label">Service area</span><span class="detail-value">' + escapeHtml(booking.area) + '</span></div>'
      + '<div class="detail-item"><span class="detail-label">Status</span><span class="detail-value">' + badge(booking.status) + '</span></div>'
      + '<div class="detail-item"><span class="detail-label">Estimated price</span><span class="detail-value">' + escapeHtml(booking.estimate) + '</span></div>'
      + '<div class="detail-item wide"><span class="detail-label">Customer description</span><span class="detail-value">' + escapeHtml(booking.description) + '</span></div>'
      + '</div>'
      + (canManage ? '<div class="booking-admin-fields" data-booking-id="' + escapeHtml(row.id) + '" data-current-status="' + escapeHtml(row.status) + '" data-current-worker="' + escapeHtml(row.workerId || '') + '"><label class="form-label" for="booking-status">Booking status</label><select class="form-select" id="booking-status">' + statusOptions + '</select><label class="form-label" for="booking-worker">Assigned worker</label><select class="form-select" id="booking-worker"><option value="">Unassigned</option>' + workersOptions + '</select><div id="booking-cancel-wrap" hidden><label class="form-label" for="booking-cancel-reason">Cancellation reason (required)</label><textarea class="form-textarea" id="booking-cancel-reason" maxlength="500"></textarea></div></div>' : '')
      + '</div><div class="modal-footer"><button class="button" type="button" data-modal-close>Close</button>' + (canManage ? '<button class="button button-primary" type="button" data-booking-update>Save changes</button>' : '') + '</div>'
    );
    if (canManage) {
      const status = modalRoot.querySelector('#booking-status');
      status.addEventListener('change', function () {
        modalRoot.querySelector('#booking-cancel-wrap').hidden = status.value !== 'cancelled';
      });
    }
  } catch (error) {
    showToast(error.message);
  }
}

function complaintDialog(complaintId) {
  const complaint = complaints.find(function (item) { return item.id === complaintId; });
  if (!complaint) return;
  const canDecide = currentAdmin.role !== 'support';
  openModal(
    '<div class="modal-header"><div><div class="eyebrow">Complaint review · ' + escapeHtml(complaint.id) + '</div><h2>Record a decision</h2><p>Booking ' + escapeHtml(complaint.booking) + ' · ' + escapeHtml(complaint.area) + '</p></div><button class="modal-close" type="button" data-modal-close aria-label="Close dialog">×</button></div>'
    + '<div class="modal-body"><div class="detail-item"><span class="detail-label">Customer report</span><span class="detail-value">' + escapeHtml(complaint.text) + '</span></div>'
    + '<div class="complaint-meta" style="margin-top: 10px;"><span>Customer: ' + escapeHtml(complaint.customer) + '</span><span>Worker: ' + escapeHtml(complaint.worker) + '</span></div>'
    + (canDecide ? '<div class="radio-list" role="radiogroup" aria-label="Complaint outcome"><label class="radio-row"><input type="radio" name="complaint-outcome" value="upheld"><span>Complaint upheld</span></label><label class="radio-row"><input type="radio" name="complaint-outcome" value="not_upheld"><span>Complaint not upheld</span></label></div>'
      + '<label class="form-label" for="resolution-note">Resolution note (required)</label><textarea class="form-textarea" id="resolution-note" maxlength="500" required placeholder="Record what was reviewed or agreed..."></textarea>'
      + '<p class="privacy-note">Only record an outcome after reviewing the complaint.</p>' : '')
    + '</div>'
    + '<div class="modal-footer"><button class="button" type="button" data-modal-close>Close</button>' + (canDecide ? '<button class="button button-primary" type="button" data-save-complaint="' + escapeHtml(complaint.id) + '" disabled>Save decision</button>' : '') + '</div>'
  );
}

async function downloadReport() {
  try {
    const response = await apiRequest('/api/admin/reports.csv');
    const blob = await response.blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'apna-mistri-admin-report.csv';
    link.click();
    window.setTimeout(function () { URL.revokeObjectURL(link.href); }, 0);
    showToast('Database report downloaded.');
  } catch (error) {
    showToast(error.message);
  }
}

document.addEventListener('click', function (event) {
  const viewTrigger = event.target.closest('[data-view]');
  if (viewTrigger) {
    event.preventDefault();
    setView(viewTrigger.dataset.view);
    return;
  }
  const audienceTrigger = event.target.closest('[data-support-audience]');
  if (audienceTrigger) {
    supportAudience = audienceTrigger.dataset.supportAudience;
    supportSelectedId = '';
    supportThread = null;
    searchValues.support = '';
    pageState.support = 1;
    listMeta.support = null;
    loadCurrentData();
    return;
  }
  const conversationTrigger = event.target.closest('[data-support-conversation]');
  if (conversationTrigger) {
    selectSupportConversation(conversationTrigger.dataset.supportConversation);
    return;
  }
  const supportStatusFilter = event.target.closest('[data-filter-type="support-status"]');
  if (supportStatusFilter) {
    supportFilter = supportStatusFilter.dataset.filter;
    pageState.support = 1;
    loadCurrentData();
    return;
  }
  const filterTrigger = event.target.closest('[data-filter-type]');
  if (filterTrigger) {
    const type = filterTrigger.dataset.filterType;
    if (type === 'bookings') bookingFilter = filterTrigger.dataset.filter;
    if (type === 'workers') workerFilter = filterTrigger.dataset.filter;
    if (type === 'complaints') complaintFilter = filterTrigger.dataset.filter;
    if (Object.prototype.hasOwnProperty.call(recordFilters, type)) recordFilters[type] = filterTrigger.dataset.filter;
    pageState[type] = 1;
    loadCurrentData();
    return;
  }
  const pageTrigger = event.target.closest('[data-page-type]');
  if (pageTrigger) {
    pageState[pageTrigger.dataset.pageType] = Number(pageTrigger.dataset.page);
    loadCurrentData();
    return;
  }
  const supportStatusAction = event.target.closest('[data-support-status]');
  if (supportStatusAction) {
    const conversationId = supportStatusAction.dataset.supportId;
    const generation = loadGeneration;
    apiData('/api/admin/support/conversations/' + encodeURIComponent(conversationId), {
      method: 'PATCH',
      body: { status: supportStatusAction.dataset.supportStatus }
    }).then(function () {
      if (generation !== loadGeneration) return;
      supportFilter = supportStatusAction.dataset.supportStatus;
      pageState.support = 1;
      return loadCurrentData().then(function () { showToast('Support conversation updated.'); });
    }).catch(function (error) { showToast(error.message); });
    return;
  }
  if (event.target.closest('[data-refresh]')) { loadCurrentData(); return; }
  if (event.target.closest('#sign-out')) {
    apiRequest('/api/admin-auth/logout', { method: 'POST' }).catch(function (error) { showToast(error.message); });
    currentAdmin = null;
    workers = [];
    bookings = [];
    complaints = [];
    document.body.classList.remove('is-authenticated');
    renderLogin();
    return;
  }
  const workerTrigger = event.target.closest('[data-worker-review]');
  if (workerTrigger) { workerDialog(workerTrigger.dataset.workerReview); return; }
  const bookingTrigger = event.target.closest('[data-booking-detail]');
  if (bookingTrigger) { bookingDialog(bookingTrigger.dataset.bookingDetail); return; }
  const complaintTrigger = event.target.closest('[data-complaint-review]');
  if (complaintTrigger) { complaintDialog(complaintTrigger.dataset.complaintReview); return; }
  const customerEdit = event.target.closest('[data-customer-edit]');
  if (customerEdit) { customerDialog(customerEdit.dataset.customerEdit); return; }
  if (event.target.closest('[data-service-create]')) { serviceDialog(); return; }
  const serviceEdit = event.target.closest('[data-service-edit]');
  if (serviceEdit) { serviceDialog(serviceEdit.dataset.serviceEdit); return; }
  if (event.target.closest('[data-category-create]')) { categoryDialog(); return; }
  const categoryEdit = event.target.closest('[data-category-edit]');
  if (categoryEdit) { categoryDialog(categoryEdit.dataset.categoryEdit); return; }
  if (event.target.closest('[data-notification-create]')) { notificationDialog(); return; }
  const reviewModerate = event.target.closest('[data-review-moderate]');
  if (reviewModerate) { reviewModerationDialog(reviewModerate.dataset.reviewModerate, reviewModerate.dataset.nextStatus); return; }
  const reviewSave = event.target.closest('[data-review-save]');
  if (reviewSave) {
    const body = { status: reviewSave.dataset.reviewStatus };
    if (body.status === 'hidden') {
      body.note = modalRoot.querySelector('#moderation-note').value.trim();
      if (!body.note) { showToast('Add a reason before hiding the review.'); return; }
    }
    apiData('/api/admin/reviews/' + encodeURIComponent(reviewSave.dataset.reviewSave) + '/moderation', { method: 'PATCH', body: body })
      .then(function () { closeModal(); return loadCurrentData(); })
      .then(function () { showToast('Review moderation saved.'); })
      .catch(function (error) { showToast(error.message); });
    return;
  }
  const markRead = event.target.closest('[data-notification-read]');
  if (markRead) {
    apiData('/api/admin/notifications/' + encodeURIComponent(markRead.dataset.notificationRead), { method: 'PATCH', body: { status: 'read' } })
      .then(function () { return loadCurrentData(); })
      .then(function () { showToast('Notification marked as read.'); })
      .catch(function (error) { showToast(error.message); });
    return;
  }
  if (event.target.closest('[data-modal-close]')) { closeModal(); return; }
  if (event.target.closest('[data-booking-update]')) {
    const form = modalRoot.querySelector('.booking-admin-fields');
    const status = modalRoot.querySelector('#booking-status').value;
    const workerId = modalRoot.querySelector('#booking-worker').value;
    const body = {};
    if (status !== form.dataset.currentStatus) body.status = status;
    if (workerId !== form.dataset.currentWorker) body.workerId = workerId;
    if (status === 'cancelled') {
      body.cancellationReason = modalRoot.querySelector('#booking-cancel-reason').value.trim();
      if (!body.cancellationReason) {
        showToast('Add a cancellation reason before saving.');
        return;
      }
    }
    if (!Object.keys(body).length) {
      showToast('There are no booking changes to save.');
      return;
    }
    apiData('/api/admin/bookings/' + encodeURIComponent(form.dataset.bookingId), { method: 'PATCH', body: body })
      .then(function () {
        closeModal();
        return loadCurrentData();
      })
      .then(function () { showToast('Booking updated.'); })
      .catch(function (error) { showToast(error.message); });
    return;
  }
  const decision = event.target.closest('[data-worker-decision]');
  if (decision) {
    const worker = workers.find(function (item) { return item.id === decision.dataset.workerId; });
    if (!worker) return;
    const nextStatus = decision.dataset.workerDecision;
    const body = { status: nextStatus };
    if (nextStatus === 'approved') {
      const checks = Array.from(modalRoot.querySelectorAll('[data-verification-check]'));
      if (!checks.every(function (input) { return input.checked; })) {
        showToast('Confirm both verification checks before approving.');
        return;
      }
      body.identityChecked = true;
      body.tradeChecked = true;
    } else {
      body.reason = modalRoot.querySelector('#worker-rejection-reason').value.trim();
      if (!body.reason) {
        showToast('Add a rejection reason before continuing.');
        return;
      }
    }
    apiData('/api/admin/workers/' + encodeURIComponent(worker.id) + '/decision', { method: 'PATCH', body: body })
      .then(function () {
        closeModal();
        return loadCurrentData();
      })
      .then(function () { showToast(worker.name + (nextStatus === 'approved' ? ' is now verified.' : ' was marked not approved.')); })
      .catch(function (error) { showToast(error.message); });
    return;
  }
  const saveComplaint = event.target.closest('[data-save-complaint]');
  if (saveComplaint) {
    const outcome = modalRoot.querySelector('input[name="complaint-outcome"]:checked');
    if (!outcome) return;
    const complaint = complaints.find(function (item) { return item.id === saveComplaint.dataset.saveComplaint; });
    if (!complaint) return;
    const resolutionNote = modalRoot.querySelector('#resolution-note').value.trim();
    if (!resolutionNote) {
      showToast('Add a resolution note before saving.');
      return;
    }
    apiData('/api/admin/complaints/' + encodeURIComponent(complaint.id), {
      method: 'PATCH',
      body: { status: 'resolved', outcome: outcome.value, resolutionNote: resolutionNote }
    }).then(function () {
      closeModal();
      return loadCurrentData();
    }).then(function () {
      showToast('Complaint decision recorded.');
    }).catch(function (error) { showToast(error.message); });
    return;
  }
  if (event.target.closest('[data-download-report]')) { downloadReport(); return; }
});

document.addEventListener('change', function (event) {
  if (event.target.matches('[data-verification-check]')) {
    const checks = Array.from(modalRoot.querySelectorAll('[data-verification-check]'));
    const approve = modalRoot.querySelector('[data-worker-decision="approved"]');
    if (approve) approve.disabled = !checks.every(function (input) { return input.checked; });
  }
  if (event.target.matches('input[name="complaint-outcome"]')) {
    const save = modalRoot.querySelector('[data-save-complaint]');
    const note = modalRoot.querySelector('#resolution-note');
    if (save) save.disabled = !note || !note.value.trim();
  }
});

document.addEventListener('input', function (event) {
  if (event.target.matches('#resolution-note')) {
    const save = modalRoot.querySelector('[data-save-complaint]');
    const outcome = modalRoot.querySelector('input[name="complaint-outcome"]:checked');
    if (save) save.disabled = !outcome || !event.target.value.trim();
    return;
  }
  if (!event.target.matches('[data-search-key]')) return;
  const input = event.target;
  const key = input.dataset.searchKey;
  searchValues[key] = input.value;
  pageState[key] = 1;
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(function () { loadCurrentData(true); }, 250);
});

document.addEventListener('submit', function (event) {
  if (event.target.matches('[data-support-reply]')) {
    event.preventDefault();
    const form = event.target;
    const message = form.elements.body.value.trim();
    if (!message) {
      showToast('Write a reply before sending.');
      return;
    }
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    const generation = loadGeneration;
    apiData('/api/admin/support/conversations/' + encodeURIComponent(form.dataset.supportReply) + '/messages', {
      method: 'POST',
      body: { body: message }
    }).then(function () {
      if (generation !== loadGeneration) return;
      supportFilter = 'waiting';
      pageState.support = 1;
      return loadCurrentData().then(function () { showToast('Reply sent.'); });
    }).catch(function (error) {
      submit.disabled = false;
      showToast(error.message);
    });
    return;
  }
  if (event.target.matches('[data-entity-form]')) {
    event.preventDefault();
    const form = event.target;
    const type = form.dataset.entityForm;
    const id = form.dataset.entityId;
    const body = Object.fromEntries(new FormData(form).entries());
    if (type === 'services') {
      body.categoryId = Number(body.categoryId);
      body.basePrice = Number(body.basePrice);
      if (id) body.active = Boolean(form.elements.active.checked);
    }
    if (type === 'service-categories' && id) body.active = Boolean(form.elements.active.checked);
    const method = id ? 'PATCH' : 'POST';
    const path = '/api/admin/' + type + (id ? '/' + encodeURIComponent(id) : '');
    apiData(path, { method: method, body: body })
      .then(function () { closeModal(); return loadCurrentData(); })
      .then(function () { showToast('Record saved.'); })
      .catch(function (error) { showToast(error.message); });
    return;
  }
  if (event.target.matches('[data-profile-form]')) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.target).entries());
    apiData('/api/admin/settings', { method: 'PATCH', body: body })
      .then(function (result) {
        setAuthenticated(result.admin);
        showToast('Administrator profile updated.');
        return loadCurrentData();
      })
      .catch(function (error) { showToast(error.message); });
    return;
  }
  if (event.target.matches('[data-password-form]')) {
    event.preventDefault();
    const form = event.target;
    apiData('/api/admin/settings/password', { method: 'PATCH', body: Object.fromEntries(new FormData(form).entries()) })
      .then(function () {
        currentAdmin = null;
        document.body.classList.remove('is-authenticated');
        renderLogin('Password changed. Sign in with your new password.');
      })
      .catch(function (error) { showToast(error.message); });
    return;
  }
  if (event.target.id !== 'login-form') return;
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('button[type="submit"]');
  const errorRegion = document.getElementById('login-error');
  button.disabled = true;
  errorRegion.textContent = '';
  apiData('/api/admin-auth/login', {
    method: 'POST',
    body: { email: form.elements.email.value.trim(), password: form.elements.password.value }
  }).then(function (result) {
    setAuthenticated(result.admin);
    setView('overview');
  }).catch(function (error) {
    errorRegion.textContent = error.message;
    button.disabled = false;
  });
});

document.getElementById('mobile-menu').addEventListener('click', function (event) {
  const sidebar = document.getElementById('sidebar');
  const open = sidebar.classList.toggle('is-open');
  event.currentTarget.setAttribute('aria-expanded', String(open));
  event.currentTarget.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
});

document.addEventListener('keydown', function (event) {
  if (event.key === 'Escape' && modalRoot.innerHTML) closeModal();
});

async function startApp() {
  renderLogin();
  try {
    const result = await apiData('/api/admin-auth/me');
    setAuthenticated(result.admin);
    await loadCurrentData();
  } catch (error) {
    if (error.status !== 401) renderLogin(error.message);
  }
}

startApp();
