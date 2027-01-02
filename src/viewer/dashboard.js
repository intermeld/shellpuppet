/** The dashboard's feed, arrangement, launch controls and human controls. */
/* global ShellPuppetPane, ShellPuppetDashboardLayout, ShellPuppetDashboardFolders, ShellPuppetDashboardLauncher */
(() => {
  'use strict';

  const proof = document.querySelector('meta[name="sp-csrf"]')?.content || '';
  const root = document.getElementById('panes');
  const empty = document.getElementById('empty');
  const error = document.getElementById('error');
  const connection = document.getElementById('connection');
  if (window.__shellpuppetAssetsReady !== true) return;
  const attentionCount = document.getElementById('attention-count');
  const messagesToggle = document.getElementById('messages-toggle');
  const messagesView = document.getElementById('messages-view');
  const messagesFilter = document.getElementById('messages-filter');
  const messagesFilterWrap = document.getElementById('messages-filter-wrap');
  const messagesHistory = document.getElementById('messages-history');
  const messagesUnreadAge = document.getElementById('messages-unread-age');
  const messagesContent = document.getElementById('messages-content');
  const messagesList = document.getElementById('messages-list');
  const messagesDetail = document.getElementById('messages-detail');
  const messagesOff = document.getElementById('messages-off');
  const messagesEmpty = document.getElementById('messages-empty');
  const shareCount = document.getElementById('share-count');
  const parentSelect = document.getElementById('parent-session');
  const profileSelect = document.getElementById('profile');
  const profilePurpose = document.getElementById('profile-purpose');
  const resumeField = document.getElementById('resume-field');
  const resumeId = document.getElementById('resume-id');
  const sessionName = document.getElementById('session-name');
  const folderField = document.getElementById('folder-field');
  const folderSelect = document.getElementById('folder');
  const folderFilter = document.getElementById('folder-filter');
  const recentFolders = document.getElementById('recent-folders');
  const boundedFolder = document.getElementById('bounded-folder');
  const anyFolder = document.getElementById('any-folder');
  const folderPath = document.getElementById('folder-path');
  const folderPathOptions = document.getElementById('folder-path-options');
  const browseFolder = document.getElementById('browse-folder');
  const watchOnly = document.getElementById('watch-only');
  const profileProblems = document.getElementById('profile-problems');
  const main = document.createElement('div');
  const strip = document.createElement('div');
  main.id = 'main-pane';
  strip.id = 'strip';
  const panes = new Map();
  let messageEntries = [];
  let unreadAgeEntries = [];
  let messageMode = 'history';
  let unreadCounts = {};
  let messageGroups = [];
  let messagingEnabled = false;
  let messageSelection = null;
  let messageFetching = false;
  let messageDirty = false;
  let messageTimer = null;
  let ageRefreshTimer = null;
  let lastMessageFetch = 0;
  let messageRetryDelay = 0;
  let messageFilter = '';
  // eslint-disable-next-line no-control-regex
  const visibleMessageText = (value) => value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);

  function unreadCount(id) {
    return unreadCounts[id] ?? 0;
  }
  function renderUnreadAge() {
    messagesFilterWrap.hidden = true;
    messagesDetail.hidden = true;
    messagesContent.classList.add('unread-age');
    messagesList.setAttribute('aria-label', 'Unread messages by age');
    messagesOff.hidden = true;
    messagesEmpty.textContent = 'No unread messages.';
    messagesEmpty.hidden = unreadAgeEntries.length > 0;
    messagesContent.hidden = unreadAgeEntries.length === 0;
    messagesList.replaceChildren();
    for (const entry of unreadAgeEntries) {
      const row = document.createElement('li');
      row.className = 'unread-age-row';
      const seconds = Math.floor(entry.ageMs / 1000);
      const age = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
      row.textContent = `${age} · ${entry.state} · ${entry.id} · ${entry.from.name} (${entry.from.id}) → ${entry.to.name} (${entry.to.id}) · sent ${new Date(entry.sentAt).toLocaleString()}`;
      messagesList.append(row);
    }
  }
  function renderMessages() {
    if (messageMode === 'unread') { renderUnreadAge(); return; }
    messagesFilterWrap.hidden = false;
    messagesDetail.hidden = false;
    messagesContent.classList.remove('unread-age');
    messagesList.setAttribute('aria-label', 'Message history');
    messagesEmpty.textContent = 'No messages yet.';
    const participantLabel = (participant) => `${participant.name}${participant.kind === 'claim' || participant.id.startsWith('claim_') ? ' (outside claim)' : ''}`;
    const options = [{ value: '', label: 'All' }];
    const participants = new Map();
    for (const entry of messageEntries) {
      participants.set(entry.from.id, participantLabel(entry.from));
      participants.set(entry.to.id, participantLabel(entry.to));
    }
    for (const [id, name] of [...participants].sort((a, b) => a[1].localeCompare(b[1])))
      options.push({ value: `session:${id}`, label: `${name} (${id})` });
    for (const group of messageGroups) options.push({ value: `group:${group.group}`, label: `Group: ${group.group}` });
    // A badge can open the view before the history arrives; keep its filter
    // rather than dropping it because no row has named that session yet.
    if (messageFilter && !options.some((option) => option.value === messageFilter)) {
      const id = messageFilter.startsWith('session:') ? messageFilter.slice(8) : messageFilter;
      const pane = panes.get(id);
      options.push({ value: messageFilter, label: pane ? `${pane.label.textContent} (${id})` : id });
    }
    messagesFilter.replaceChildren();
    for (const option of options) {
      const node = document.createElement('option');
      node.value = option.value;
      node.textContent = option.label;
      messagesFilter.append(node);
    }
    messagesFilter.value = messageFilter;
    if (messagesFilter.value !== messageFilter) messageFilter = '';
    // History arrives in send order. Show the newest send first on a time tie.
    const filtered = messageEntries.filter((entry) => {
      if (!messageFilter) return true;
      if (messageFilter.startsWith('session:')) {
        const id = messageFilter.slice(8);
        return entry.from.id === id || entry.to.id === id;
      }
      const group = messageGroups.find((item) => item.group === messageFilter.slice(6));
      return group?.members.includes(entry.from.name) || group?.members.includes(entry.to.name) ||
        group?.roles?.includes(entry.from.role) || group?.roles?.includes(panes.get(entry.to.id)?.summary.role);
    }).reverse().sort((a, b) => b.time - a.time);
    messagesOff.hidden = messagingEnabled;
    messagesEmpty.hidden = !messagingEnabled || filtered.length > 0;
    messagesContent.hidden = filtered.length === 0;
    const focusedId = document.activeElement?.dataset?.messageId;
    messagesList.replaceChildren();
    for (const entry of filtered) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'message-row';
      row.dataset.messageId = entry.id;
      row.setAttribute('aria-current', String(entry.id === messageSelection));
      const state = entry.withdrawalReason ? `${entry.state} (${entry.withdrawalReason})` : entry.state;
      row.textContent = `${participantLabel(entry.from)} → ${participantLabel(entry.to)} · ${new Date(entry.time).toLocaleString()} · ${entry.id} · ${state}`;
      row.addEventListener('click', () => { messageSelection = entry.id; renderMessages(); });
      const listItem = document.createElement('li');
      listItem.append(row);
      messagesList.append(listItem);
    }
    const selectedEntry = filtered.find((entry) => entry.id === messageSelection);
    messagesDetail.textContent = selectedEntry
      ? visibleMessageText(selectedEntry.text ?? '') : 'Select a message to read it.';
    if (focusedId) messagesList.querySelectorAll('button').forEach((row) => {
      if (row.dataset.messageId === focusedId) row.focus();
    });
  }
  function updateMessageBadge(item) {
    const count = unreadCount(item.id);
    const text = count ? `${count} ${count === 1 ? 'message' : 'messages'}` : '';
    for (const button of [item.messageCount, item.menuMessageCount]) {
      button.hidden = count === 0;
      button.textContent = text;
      button.title = text;
      button.setAttribute('aria-label', `${count} unread messages for ${item.label.textContent}`);
    }
    updateMenuStatus(item);
  }
  function updateMenuStatus(item) {
    const floor = item.floor.hidden ? '' : item.floor.textContent;
    const full = [item.role.textContent, item.badge.textContent, item.messageCount.textContent,
      item.state.textContent, item.size.textContent, floor].filter(Boolean).join(' · ');
    item.menuStatus.textContent = full;
    item.menuStatus.title = full;
    item.menuStatus.hidden = !full;
    const urgent = [item.badge.textContent, floor].filter(Boolean).join(' · ');
    item.menuButton.classList.toggle('has-status', Boolean(urgent));
    item.menuButton.title = urgent || 'More pane controls';
    item.menuButton.setAttribute('aria-description', item.menuButton.title);
  }
  async function loadMessages() {
    messageTimer = null;
    clearTimeout(ageRefreshTimer);
    ageRefreshTimer = null;
    if (messageFetching || !messageDirty) return;
    messageDirty = false;
    messageFetching = true;
    lastMessageFetch = Date.now();
    const full = !messagesView.hidden && messageMode === 'history';
    const unread = !messagesView.hidden && messageMode === 'unread';
    try {
      const response = await fetch(`/dashboard/messages${full ? '' : '?summary=1'}`, {
        headers: { 'x-shellpuppet-csrf': proof },
      });
      if (!response.ok) throw new Error('The message history could not be read.');
      const result = await response.json();
      messagingEnabled = result.enabled === true;
      unreadCounts = result.counts;
      for (const item of panes.values()) updateMessageBadge(item);
      if (full && !messagesView.hidden && messageMode === 'history') {
        messageEntries = result.messages;
        messageGroups = result.groups;
        renderMessages();
      }
      if (unread && !messagesView.hidden && messageMode === 'unread') {
        const ageResponse = await fetch('/dashboard/messages/unread-age', {
          headers: { 'x-shellpuppet-csrf': proof },
        });
        if (!ageResponse.ok) throw new Error('The unread message ages could not be read.');
        const ageResult = await ageResponse.json();
        unreadAgeEntries = ageResult.messages;
        renderMessages();
      }
      if (full !== (!messagesView.hidden && messageMode === 'history') ||
        unread !== (!messagesView.hidden && messageMode === 'unread')) messageDirty = true;
      messageRetryDelay = 0;
    } catch {
      showError('The message view could not be read.');
      // Keep the update pending: the socket may stay open with no further
      // event, so retry rather than leave the badge stale.
      messageDirty = true;
      messageRetryDelay = Math.min(messageRetryDelay * 2 || 1000, 30_000);
    }
    finally {
      messageFetching = false;
      if (messageDirty) scheduleMessageRefresh();
      else if (!messagesView.hidden && messageMode === 'unread') {
        ageRefreshTimer = setTimeout(() => {
          ageRefreshTimer = null;
          scheduleMessageRefresh();
        }, 60_000);
      }
    }
  }
  function scheduleMessageRefresh() {
    messageDirty = true;
    if (messageFetching || messageTimer !== null) return;
    messageTimer = setTimeout(() => { void loadMessages(); },
      Math.max(messageRetryDelay, 250 - (Date.now() - lastMessageFetch)));
  }
  function setMessageMode(mode) {
    if (messageMode === mode) return;
    messageMode = mode;
    messageEntries = [];
    unreadAgeEntries = [];
    messageSelection = null;
    messagesHistory.setAttribute('aria-pressed', String(mode === 'history'));
    messagesUnreadAge.setAttribute('aria-pressed', String(mode === 'unread'));
    clearTimeout(messageTimer);
    messageTimer = null;
    clearTimeout(ageRefreshTimer);
    ageRefreshTimer = null;
    renderMessages();
    scheduleMessageRefresh();
  }
  function openMessages(filter = '') {
    messageMode = 'history';
    messagesHistory.setAttribute('aria-pressed', 'true');
    messagesUnreadAge.setAttribute('aria-pressed', 'false');
    messageFilter = filter;
    messagesView.hidden = false;
    root.hidden = true;
    empty.hidden = true;
    messagesToggle.setAttribute('aria-expanded', 'true');
    messagesToggle.classList.add('active');
    renderMessages();
    messagesFilter.focus();
    scheduleMessageRefresh();
  }
  function closeMessages() {
    messagesView.hidden = true;
    root.hidden = false;
    empty.hidden = shown().length > 0;
    // Assignments received in Messages were laid out with a zero-sized root.
    arrange('close messages');
    messagesToggle.setAttribute('aria-expanded', 'false');
    messagesToggle.classList.remove('active');
    messagesToggle.focus();
    messageEntries = [];
    unreadAgeEntries = [];
    clearTimeout(ageRefreshTimer);
    ageRefreshTimer = null;
    scheduleMessageRefresh();
  }
  const PREF = 'shellpuppet.dashboard';
  const TRACK_PREF = 'shellpuppet.dashboard.tracks';
  const LAUNCH_PREF = 'shellpuppet.dashboard.launches';
  const RECENT_PREF = 'shellpuppet.dashboard.recentFolders';
  const NAME = /^[a-z][a-z0-9-]{0,31}$/;
  const SESSION_NAME = /^[A-Za-z0-9._-]{1,40}$/;
  let saved = {};
  try { saved = JSON.parse(window.localStorage.getItem(PREF) || '{}') || {}; } catch { /* Preferences are optional. */ }
  let order = [];
  let pins = Array.isArray(saved.pins) ? saved.pins.filter((id) => typeof id === 'string') : [];
  let mode = ['auto', 'grid', 'focus'].includes(saved.mode) ? saved.mode : 'auto';
  let autoFit = saved.autoFit !== false;
  const configuredFont = Number(document.querySelector('meta[name="sp-dashboard-font-size"]')?.content);
  let fontSize = Number.isInteger(saved.fontSize) && saved.fontSize >= 8 && saved.fontSize <= 32
    ? saved.fontSize : saved.fontSize === null ? null
      : Number.isInteger(configuredFont) && configuredFont >= 8 && configuredFont <= 32 ? configuredFont : null;
  let autoFitTimer = null;
  const pendingAutoFits = new Set();
  let fontFitFrame = null;
  let assignmentSettleUntil = 0;
  let assignmentSettleStartedAt = 0;
  if (!window.name) window.name = `shellpuppet-dashboard-${Date.now()}-${Math.random()}`;
  let tracks = { count: 0, focusStrip: null, columns: null, rows: null };
  try {
    const record = JSON.parse(window.sessionStorage.getItem(TRACK_PREF) || 'null');
    if (record?.owner === window.name && Number.isInteger(record.count)) tracks = record;
  } catch { /* Track sizes are optional. */ }
  let activeDivider = null;
  let endActiveDivider = null;
  const incomingFits = new Set();
  let prefix = typeof saved.prefix === 'string' && /^[a-z]$/.test(saved.prefix) ? saved.prefix : 'a';
  let choosingPrefix = false;
  let selected = null;
  let focusId = null;
  let enlarged = null;
  let navigation = false;
  let feed = null;
  let retry = null;
  let profiles = [];
  let renderedProfile = null;
  let missingProfile = '';
  let missingFolder = '';
  /** Sessions this page started: profile name and, where used, folder name. */
  const launches = loadLaunches();
  let recent = {};
  try { recent = JSON.parse(window.localStorage.getItem(RECENT_PREF) || '{}') || {}; } catch { recent = {}; }
  const dismissed = new Set();
  const pendingOpen = new Map();
  // The launch reply can follow both a move away and a move back on this feed.
  const movedSessions = new Set();
  const windowToken = `w-${[...window.crypto.getRandomValues(new Uint8Array(12))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  const newInstance = () => `i-${[...window.crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  let windowInstance = newInstance();
  let registered = false;
  let lastFocusedAt = document.hasFocus() ? window.performance.timeOrigin + window.performance.now() : 0;
  const screenParams = new URLSearchParams(location.hash.slice(1));
  const reservedWindowId = new URLSearchParams(location.search).get('window');
  let rememberedWindowId;
  try {
    const remembered = JSON.parse(window.sessionStorage.getItem('shellpuppet.dashboard.window') || 'null');
    if (remembered?.owner === window.name) rememberedWindowId = remembered.id;
  } catch { /* Window identity can also come from its URL. */ }
  const hashWindowId = reservedWindowId || screenParams.get('screen') || rememberedWindowId;
  const windowId = hashWindowId && /^[a-z0-9]+-[a-z0-9]+(?:-[1-9][0-9]*)?$/.test(hashWindowId) &&
    hashWindowId.length <= 100 ? hashWindowId : windowToken;
  const windowPair = (id, instance) => JSON.stringify([id, instance]);
  const ownPair = () => windowPair(windowId, windowInstance);
  if (proof) {
    try { window.sessionStorage.setItem('shellpuppet.dashboard.window', JSON.stringify({ owner: window.name, id: windowId })); } catch { /* The URL can still keep a reserved ID. */ }
    if (reservedWindowId) window.history.replaceState(null, '', `/dashboard#screen=${encodeURIComponent(windowId)}`);
  }
  let gestureSequence = 0;
  const pendingGestures = new Map();
  let recoveryKeys = [];
  let stopped = false;
  let lastPlacement = '';
  let screenDetails = null;
  let placementTimer = null;
  let placementResizeTimer;
  let placementAttempt = null;
  let foregroundProof = null;
  let pendingCloseCommand = null;
  let assigned = new Set();
  let receivedWindowState = false;
  let daemonWindows = [];
  const pendingWindowMoves = new Map();
  let nextFallback = 0;
  let arranging = false;
  let syncingVisibility = false;
  let pendingArrange = false;
  let pendingVisibility = false;
  let followUpFrame = false;
  const diagnostics = window.__dashboardDiagnostics;
  function traceArrange(trigger) {
    if (!diagnostics) return;
    diagnostics.arrangeTriggers.push({ at: Math.round(window.performance.now()), trigger });
    if (diagnostics.arrangeTriggers.length > 20) diagnostics.arrangeTriggers.shift();
  }
  let lastLayout = null;
  let lastArrangedWidth = null;
  let lastArrangedHeight = null;
  let lastStructure = null;
  let lastVisibilityGeometry = null;
  let channel = null;
  try { channel = new BroadcastChannel('shellpuppet.dashboard'); } catch { /* Preferences remain local to this window. */ }

  function storedLaunch(value) {
    if (typeof value !== 'object' || value === null || typeof value.profile !== 'string' || !NAME.test(value.profile)) return null;
    const entry = { profile: value.profile };
    if (typeof value.name === 'string' && SESSION_NAME.test(value.name)) entry.name = value.name;
    if (typeof value.folder === 'string' && value.folder.length > 0 && !/[\\/:]/.test(value.folder) && !Array.from(value.folder).some((char) => char.charCodeAt(0) < 32) && value.folder !== '..') entry.folder = value.folder;
    if (Number.isInteger(value.rootIndex) && value.rootIndex >= 0) entry.rootIndex = value.rootIndex;
    if (typeof value.folderPath === 'string' && value.folderPath !== '') entry.folderPath = value.folderPath;
    return entry;
  }

  function loadLaunches() {
    const out = {};
    // Existing profiles may still have the single catalogue written by older versions.
    try {
      const legacy = JSON.parse(window.localStorage.getItem(LAUNCH_PREF) || '{}');
      for (const [id, value] of Object.entries(legacy)) {
        const entry = storedLaunch(value);
        if (entry) out[id] = entry;
      }
    } catch { /* The legacy catalogue is optional. */ }
    try {
      for (const key of Object.keys(window.localStorage)) {
        if (!key.startsWith(LAUNCH_PREF + '.')) continue;
        const id = key.slice(LAUNCH_PREF.length + 1);
        const entry = readLaunch(key);
        if (entry) out[id] = entry;
        else delete out[id];
      }
    } catch { /* Storage is optional. */ }
    return out;
  }

  function readLaunch(key) {
    try { return storedLaunch(JSON.parse(window.localStorage.getItem(key))); }
    catch { return null; }
  }

  const persist = () => {
    try { window.localStorage.setItem(PREF, JSON.stringify({ mode, pins, prefix, autoFit, fontSize })); } catch { /* Layout still works. */ }
  };
  function saveTracks() {
    try { window.sessionStorage.setItem(TRACK_PREF, JSON.stringify({ ...tracks, owner: window.name })); }
    catch { /* The current document still keeps its sizes. */ }
  }
  function resetTracks() {
    endActiveDivider?.();
    tracks = { count: shown().length, focusStrip: null, columns: null, rows: null };
    try { window.sessionStorage.removeItem(TRACK_PREF); } catch { /* The current document still resets. */ }
    applyTracks();
  }
  function applyTracks() {
    root.style.removeProperty('--strip-width');
    root.style.removeProperty('--grid-columns');
    root.style.removeProperty('--grid-rows');
    if (Number.isFinite(tracks.focusStrip)) root.style.setProperty('--strip-width', `${tracks.focusStrip}px`);
    // Let Grid enforce the minimum on the actual fractional space. Scale the
    // weights so the remaining tracks still fill it when one hits its minimum.
    const template = (weights, minimum) => weights.map(weight =>
      `minmax(${minimum}px, ${weight * weights.length}fr)`).join(' ');
    const { MIN_PANE_WIDTH, MIN_PANE_HEIGHT } = ShellPuppetDashboardLayout;
    if (Array.isArray(tracks.columns)) root.style.setProperty('--grid-columns', template(tracks.columns, MIN_PANE_WIDTH));
    if (Array.isArray(tracks.rows)) root.style.setProperty('--grid-rows', template(tracks.rows, MIN_PANE_HEIGHT));
  }
  function clampTracks(width, height, columns, rows) {
    const { MIN_PANE_WIDTH: minWidth, MIN_PANE_HEIGHT: minHeight, MIN_STRIP_WIDTH: minStrip } = ShellPuppetDashboardLayout;
    const focusSpace = width - 6;
    if (typeof tracks.focusStrip === 'number' && Number.isFinite(tracks.focusStrip)) {
      tracks.focusStrip = focusSpace >= minWidth + minStrip
        ? Math.max(minStrip, Math.min(focusSpace - minWidth, tracks.focusStrip)) : null;
    }
    for (const [name, count, space, minimum] of [
      ['columns', columns, width - 6 * (columns - 1), minWidth],
      ['rows', rows, height - 6 * (rows - 1), minHeight],
    ]) {
      const values = tracks[name];
      if (!Array.isArray(values)) continue;
      if (values.length !== count || values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value <= 0) ||
          space < count * minimum) { tracks[name] = null; continue; }
      let remaining = space;
      let weight = values.reduce((sum, value) => sum + value, 0);
      const sizes = Array(count).fill(0);
      const free = new Set(values.map((_, index) => index));
      while (free.size > 0) {
        const small = [...free].filter((index) => remaining * values[index] / weight < minimum);
        if (small.length === 0) {
          for (const index of free) sizes[index] = remaining * values[index] / weight;
          break;
        }
        for (const index of small) {
          sizes[index] = minimum;
          remaining -= minimum;
          weight -= values[index];
          free.delete(index);
        }
      }
      tracks[name] = sizes.map((size) => size / space);
    }
  }
  window.addEventListener('storage', (event) => {
    if (!event.key?.startsWith(LAUNCH_PREF + '.')) return;
    const id = event.key.slice(LAUNCH_PREF.length + 1);
    const entry = readLaunch(event.key);
    if (entry) launches[id] = entry;
    else delete launches[id];
    const item = panes.get(id);
    if (item) updateCard(item);
  });
  const showPrefix = () => {
    document.getElementById('shortcut').textContent = `Shortcut: Ctrl+Shift+${prefix.toUpperCase()}`;
    document.getElementById('shortcut-help').textContent = `Ctrl+Shift+${prefix.toUpperCase()}`;
  };
  const sorted = () => order.map((id) => panes.get(id)).filter(Boolean);
  /** Panes this window holds after the roster's assignment. */
  const shown = () => [...assigned].map(id => panes.get(id)).filter(Boolean);
  function renderShareCount() {
    const total = sorted().length;
    const here = shown().length;
    const count = daemonWindows.length;
    shareCount.textContent = `${here} of ${total} here, ${count} ${count === 1 ? 'window' : 'windows'}`;
  }
  // A reconnect or a successful catalogue refresh resolves only its own message.
  const errors = new Map();
  function renderErrors() {
    const text = [...errors.values()].join(' ');
    const stripText = launcher.open ? '' : text;
    document.getElementById('error-message').textContent = stripText;
    error.hidden = !stripText;
    if (launcher.open) launcher.showMessage(text);
  }
  function showError(message, source = 'page') {
    if (message && errors.get(source) === message) return;
    if (message) errors.set(source, message);
    else if (!errors.delete(source)) return;
    renderErrors();
  }
  function closeError() {
    // Closing the strip must not hide a reason why Start is still disabled
    // when the person opens the dialog again.
    for (const key of errors.keys()) {
      if (key !== 'connection' && key !== 'choice') errors.delete(key);
    }
    error.hidden = true;
    document.getElementById('error-message').textContent = '';
  }
  const launcher = ShellPuppetDashboardLauncher.create({
    start: startSelected,
    onStartError: message => showError(message, 'start'),
    onClose() {
      root.style.marginTop = '';
      renderErrors();
    },
    onOpen() {
      // Keep the panes in place while the panel takes over the strip's message.
      if (!error.hidden) root.style.marginTop = error.getBoundingClientRect().height + 'px';
      renderErrors();
      navigation = false;
      if (choosingPrefix) { choosingPrefix = false; showPrefix(); }
    },
  });
  function closeVisibleError() {
    if (!error.hidden) { closeError(); return true; }
    const focusedCard = document.activeElement?.closest('.pane');
    const focused = focusedCard ? panes.get(focusedCard.dataset.session) : null;
    const item = [focused, panes.get(selected), ...shown()].find((pane) => pane && visible(pane) && !pane.banner.hidden);
    if (!item) return false;
    item.banner.hidden = true;
    return true;
  }
  function renderPreferences() {
    document.getElementById('auto-fit').setAttribute('aria-pressed', String(autoFit));
    document.getElementById('auto-fit').classList.toggle('active', autoFit);
    document.getElementById('text-auto').textContent = fontSize === null ? 'Auto text' : `${fontSize} px`;
    document.getElementById('text-auto').classList.toggle('active', fontSize === null);
  }
  function paneFitSignature(item) {
    if (!item.client || !visible(item)) return null;
    return JSON.stringify([item.id, item.term.clientWidth, item.term.clientHeight,
      fontSize, window.devicePixelRatio, item.metricsRevision || 0]);
  }
  function scheduleAutoFit(items = shown(), reason = 'layout') {
    scheduleFontFit();
    for (const item of items) {
      const signature = paneFitSignature(item);
      const changed = signature !== item.fitSignature;
      if (changed) {
        item.fitSignature = signature;
        item.client?.registerLayout(autoFit && signature !== null);
      } else if (reason === 'connect') item.client?.registerLayout(autoFit && signature !== null, false);
      if (signature !== null && (changed || reason !== 'layout')) pendingAutoFits.add(item);
      if (signature === null) pendingAutoFits.delete(item);
    }
    clearTimeout(autoFitTimer);
    if (activeDivider) return;
    if (!autoFit) { pendingAutoFits.clear(); return; }
    if (pendingAutoFits.size === 0) return;
    autoFitTimer = setTimeout(() => {
      autoFitTimer = null;
      if (window.performance.now() < assignmentSettleUntil) {
        autoFitTimer = setTimeout(() => flushAutoFits(), assignmentSettleUntil - window.performance.now());
        return;
      }
      flushAutoFits();
    }, assignmentSettleUntil ? Math.max(0, assignmentSettleUntil - window.performance.now()) : 250);
  }
  function flushAutoFits() {
    autoFitTimer = null;
    if (window.performance.now() < assignmentSettleUntil) {
      autoFitTimer = setTimeout(flushAutoFits, assignmentSettleUntil - window.performance.now());
      return;
    }
    assignmentSettleStartedAt = 0;
    assignmentSettleUntil = 0;
    for (const item of pendingAutoFits) {
      if (!visible(item) || item.client?.isTemporaryGeometry()) continue;
      item.client?.autoFitGrid(80, 24,
        incomingFits.has(item.id) && item.client?.hasTransferOffer());
    }
    pendingAutoFits.clear();
  }
  function fitFonts() {
    const visiblePanes = shown().filter((item) => item.client && visible(item));
    const below = new Set();
    let shared = Infinity;
    for (const item of visiblePanes) {
      // Update the notice after measuring the terminal area.
      item.card.classList.remove('below-floor');
      item.floor.hidden = true;
      const isBelow = item.client.belowDashboardFloor();
      item.card.classList.toggle('below-floor', isBelow);
      item.floor.hidden = !isBelow;
      updateMenuStatus(item);
      if (isBelow) {
        below.add(item);
        const font = item.client.floorFontSize();
        if (font !== null) shared = Math.min(shared, font);
      }
    }
    for (const item of visiblePanes) {
      item.client.setDashboardFontLimit(below.has(item) && Number.isFinite(shared) ? shared : null);
    }
  }
  function scheduleFontFit() {
    if (fontFitFrame !== null) return;
    fontFitFrame = window.requestAnimationFrame(() => {
      fontFitFrame = null;
      fitFonts();
    });
  }
  function settleAssignmentFits() {
    // A feed change and its window assignment can arrive in separate tasks.
    // Wait for the last change before taking a pane's grid.
    const now = window.performance.now();
    const settleMs = daemonWindows.length > 1 ? 900 : 250;
    if (assignmentSettleStartedAt === 0) assignmentSettleStartedAt = now;
    // Leave one layout settling interval for measuring and sending the take.
    assignmentSettleUntil = Math.min(now + settleMs, assignmentSettleStartedAt + 3000 - 250);
    scheduleAutoFit();
  }
  function broadcastPreferences() {
    channel?.postMessage({ type: 'preferences', autoFit, fontSize, token: windowToken });
  }
  function setFontSize(value, broadcast = true) {
    assignmentSettleUntil = 0;
    assignmentSettleStartedAt = 0;
    fontSize = value;
    for (const item of panes.values()) item.client?.setFontOverride(value);
    renderPreferences(); persist(); scheduleAutoFit();
    if (broadcast) broadcastPreferences();
  }
  const makeButton = (label, action) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', (event) => { event.stopPropagation(); action(); });
    return button;
  };

  function applyAssignment(ids, byWindow) {
    const next = new Set(ids);
    const previousOrder = [...assigned];
    if (next.size === assigned.size && [...next].every((id, index) => id === previousOrder[index])) return;
    settleAssignmentFits();
    const previous = assigned;
    assigned = next;
    for (const id of next) if (!previous.has(id)) incomingFits.add(id);
    for (const id of previous) if (!next.has(id)) {
      incomingFits.delete(id);
      const item = panes.get(id);
      const successor = Object.entries(byWindow).some(([window, sessions]) =>
        window !== ownPair() && Array.isArray(sessions) && sessions.includes(id));
      if (item) deactivate(item, successor);
    }
    updateAttention();
  }
  function openDashboard(hash, name, features) {
    const child = window.open(`${location.origin}/dashboard${hash}`, name, features);
    if (child === null) showError('The browser blocked the window. Press the button again.');
    return child;
  }
  function openScreen() {
    personGesture({ type: 'window-person' });
    const id = `${windowToken}-${++nextFallback}`;
    const hash = new URLSearchParams({ screen: id });
    const child = openDashboard(`#${hash}`, `shellpuppet-window-${id}`, 'popup');
    if (child === null) return null;
    return id;
  }

  function rememberLaunch(id, profile, name, folder, rootIndex, chosenPath, recentPath) {
    if (typeof id !== 'string' || !NAME.test(profile)) return;
    const entry = { profile };
    if (typeof name === 'string' && SESSION_NAME.test(name)) entry.name = name;
    if (typeof folder === 'string' && folder !== '') entry.folder = folder;
    if (Number.isInteger(rootIndex) && rootIndex >= 0) entry.rootIndex = rootIndex;
    if (typeof chosenPath === 'string' && chosenPath !== '') entry.folderPath = chosenPath;
    launches[id] = entry;
    try { window.localStorage.setItem(LAUNCH_PREF + '.' + id, JSON.stringify(entry)); } catch { /* Restart remains available here. */ }
    if (entry.folder || entry.folderPath) {
      const key = recentPath || entry.folderPath || (entry.rootIndex === undefined ? entry.folder : `root:${entry.rootIndex}:${entry.folder}`);
      recent = ShellPuppetDashboardFolders.remember(recent, profile, key);
      try { window.localStorage.setItem(RECENT_PREF, JSON.stringify(recent)); } catch { /* Recent folders remain available here. */ }
      renderFolders();
    }
  }

  function launchBody(entry) {
    if (!entry || typeof entry.profile !== 'string') return null;
    const body = { profile: entry.profile };
    if (typeof entry.name === 'string' && SESSION_NAME.test(entry.name)) body.name = entry.name;
    if (typeof entry.folder === 'string' && entry.folder !== '') body.folder = entry.folder;
    if (Number.isInteger(entry.rootIndex) && entry.rootIndex >= 0) body.rootIndex = entry.rootIndex;
    if (typeof entry.folderPath === 'string' && entry.folderPath !== '') body.folderPath = entry.folderPath;
    return body;
  }

  function createCard(summary) {
    const card = document.createElement('section');
    card.className = 'pane';
    card.dataset.session = summary.id;
    card.tabIndex = 0;
    const head = document.createElement('div');
    head.className = 'pane-head';
    head.title = 'Double-click the title bar to Enlarge or Restore; outside the terminal, Escape closes an error first, then restores';
    const label = document.createElement('span');
    label.className = 'pane-label';
    const purpose = document.createElement('span');
    purpose.className = 'pane-purpose hint';
    const role = document.createElement('span');
    role.className = 'pane-role hint';
    const badge = document.createElement('span');
    badge.className = 'badge';
    const messageCount = makeButton('', () => openMessages(`session:${item.id}`));
    messageCount.className = 'pane-message-count';
    messageCount.hidden = true;
    messageCount.addEventListener('click', (event) => event.stopPropagation());
    const state = document.createElement('span');
    state.className = 'pane-state hint';
    const space = document.createElement('span');
    space.className = 'spacer';
    const size = document.createElement('span');
    size.className = 'pane-size';
    const floor = document.createElement('span');
    floor.className = 'pane-floor';
    floor.textContent = 'Below 80×24 floor';
    floor.title = floor.textContent;
    floor.hidden = true;
    const overflowNote = document.createElement('div');
    overflowNote.className = 'pane-overflow-note';
    overflowNote.textContent = 'Shift+wheel or drag the scrollbars to see the rest. Enlarge or Fit to show it whole.';
    overflowNote.hidden = true;
    const item = { id: summary.id, summary, card, label, purpose, role, badge, messageCount, state, size, floor,
      overflowNote, client: null, previousGrid: null, fitRevision: 0 };
    const renameForm = document.createElement('form');
    renameForm.className = 'pane-rename';
    renameForm.hidden = true;
    const renameInput = document.createElement('input');
    renameInput.type = 'text';
    renameInput.maxLength = 40;
    renameInput.setAttribute('aria-label', 'New session name');
    const renameSave = document.createElement('button');
    renameSave.type = 'submit';
    renameSave.textContent = 'Save';
    const renameCancel = makeButton('Cancel rename', () => { renameForm.hidden = true; });
    renameForm.append(renameInput, renameSave, renameCancel);
    renameForm.addEventListener('click', (event) => event.stopPropagation());
    renameForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        const response = await fetch(`/dashboard/sessions/${encodeURIComponent(item.id)}/rename`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-shellpuppet-csrf': proof },
          body: JSON.stringify({ name: renameInput.value }),
        });
        const result = await response.json();
        if (!response.ok) { showError(result.error || 'The session could not be renamed.'); return; }
        renameForm.hidden = true;
      } catch { showError('The session could not be renamed.'); }
    });
    item.rename = makeButton('Rename', () => {
      renameInput.value = item.summary.name || item.summary.label || item.id;
      renameForm.hidden = false;
      renameInput.focus();
      renameInput.select();
    });
    item.fit = makeButton('Fit', () => { select(item.id); item.client?.fitGrid(); });
    item.enlarge = makeButton('Enlarge', () => {
      select(item.id);
      // A queued Enlarge fit must not run after a later Restore of this pane.
      const fitRevision = ++item.fitRevision;
      const fitAfterLayout = (fit) => window.requestAnimationFrame(() => {
        if (item.fitRevision === fitRevision) fit();
      });
      if (enlarged === item.id) {
        enlarged = null;
        arrange('restore');
        if (!autoFit && item.previousGrid) {
          if (item.client?.belowDashboardFloor()) item.client.fitGrid();
          else item.client?.takeGrid(item.previousGrid.cols, item.previousGrid.rows);
        }
        item.previousGrid = null;
        if (autoFit) fitAfterLayout(() => item.client?.autoFitGrid(80, 24, true));
      } else {
        item.previousGrid = item.client?.getGrid() || null;
        enlarged = item.id;
        arrange('enlarge');
        if (autoFit) fitAfterLayout(() => item.client?.autoFitGrid(80, 24, true));
        if (!autoFit) fitAfterLayout(() => item.client?.fitGrid());
      }
    });
    item.pin = makeButton('Pin', () => {
      pins = pins.includes(item.id) ? pins.filter((id) => id !== item.id) : [...pins, item.id];
      persist(); arrange('pin');
    });
    item.left = makeButton('Move left', () => move(item.id, -1));
    item.right = makeButton('Move right', () => move(item.id, 1));
    for (const control of [item.enlarge, item.pin, item.left, item.right]) {
      control.classList.add('pane-optional-control');
    }
    item.menuButton = makeButton('Menu', () => { item.menu.hidden = !item.menu.hidden; });
    item.menuButton.classList.add('pane-menu-button');
    const menu = document.createElement('div');
    menu.className = 'pane-menu';
    menu.hidden = true;
    item.menuStatus = document.createElement('div');
    item.menuStatus.className = 'pane-menu-status';
    item.menuStatus.hidden = true;
    item.menuMessageCount = makeButton('', () => openMessages(`session:${item.id}`));
    item.menuMessageCount.className = 'pane-collapsed-control pane-menu-message-count';
    item.menuMessageCount.hidden = true;
    item.menuEnlarge = makeButton('Enlarge', () => item.enlarge.click());
    item.menuPin = makeButton('Pin', () => item.pin.click());
    item.menuLeft = makeButton('Move left', () => item.left.click());
    item.menuRight = makeButton('Move right', () => item.right.click());
    for (const control of [item.menuEnlarge, item.menuPin, item.menuLeft, item.menuRight]) {
      control.classList.add('pane-collapsed-control');
    }
    item.kill = makeButton('Kill', () => { void killSession(item.id); });
    item.kill.dataset.action = 'kill';
    item.copy = makeButton('Copy session id', () => { void copySessionId(item.id); });
    item.copy.dataset.action = 'copy';
    item.pop = makeButton('Pop out', () => popOut(item.id));
    item.pop.dataset.action = 'pop';
    item.restart = makeButton('Restart', () => { void restartSession(item.id); });
    item.restart.dataset.action = 'restart';
    item.dismiss = makeButton('Dismiss', () => dismiss(item.id));
    item.dismiss.dataset.action = 'dismiss';
    menu.append(item.menuStatus, item.menuMessageCount, item.menuEnlarge, item.menuPin, item.menuLeft, item.menuRight,
      item.rename, renameForm, item.kill, item.copy, item.pop, item.restart, item.dismiss);
    item.menu = menu;
    head.append(label, purpose, role, badge, messageCount, state, space, size, floor, item.fit, item.enlarge,
      item.pin, item.left, item.right, item.menuButton);
    head.addEventListener('dblclick', (event) => {
      if (!event.target.closest('button')) item.enlarge.click();
    });
    head.draggable = true;
    head.addEventListener('dragstart', (event) => {
      if (event.target.closest('button')) { event.preventDefault(); return; }
      personGesture({ type: 'window-person' });
      event.dataTransfer.setData('application/x-shellpuppet-pane', JSON.stringify({ id: item.id, source: ownPair() }));
      event.dataTransfer.effectAllowed = 'move';
    });
    const viewport = document.createElement('div');
    viewport.className = 'pane-viewport';
    const wrap = document.createElement('div');
    wrap.className = 'pane-wrap';
    const term = document.createElement('div');
    term.className = 'pane-term';
    const notices = document.createElement('div');
    notices.className = 'pane-notices';
    const banner = document.createElement('div');
    banner.className = 'pane-banner';
    banner.hidden = true;
    const bannerMessage = document.createElement('span');
    bannerMessage.className = 'pane-banner-message';
    banner.append(bannerMessage, makeButton('Close pane error', () => {
      const hadFocus = banner.contains(document.activeElement);
      banner.hidden = true;
      // A hidden button cannot hold visible focus: give it to the pane.
      if (hadFocus) card.focus();
    }));
    const prompt = document.createElement('div');
    prompt.className = 'pane-prompt';
    prompt.id = `prompt-alert-${summary.id}`;
    const promptStatus = document.createElement('div');
    promptStatus.setAttribute('role', 'status');
    promptStatus.setAttribute('aria-atomic', 'true');
    promptStatus.append(prompt);
    const promptToggle = document.createElement('button');
    promptToggle.type = 'button';
    promptToggle.className = 'prompt-toggle';
    promptToggle.setAttribute('aria-expanded', 'true');
    promptToggle.setAttribute('aria-controls', prompt.id);
    promptToggle.hidden = true;
    prompt.hidden = true;
    const copyNotice = document.createElement('div');
    copyNotice.className = 'pane-copy-notice';
    copyNotice.setAttribute('role', 'status');
    copyNotice.hidden = true;
    copyNotice.textContent = 'Copied to clipboard.';
    notices.append(banner, copyNotice, promptStatus);
    wrap.append(term);
    viewport.append(wrap, notices);
    card.append(head, menu, overflowNote, promptToggle, viewport);
    Object.assign(item, { term, notices, banner, copyNotice, prompt, promptToggle, promptChoice: { since: null, collapsed: false } });
    card.addEventListener('click', () => select(item.id, true));
    card.addEventListener('focus', () => select(item.id));
    updateCard(item);
    return item;
  }

  function updateCard(item) {
    const summary = item.summary;
    item.label.textContent = summary.label || summary.id;
    item.label.title = item.label.textContent;
    item.purpose.textContent = [summary.purpose, summary.parent && `Parent ${summary.parent}`,
      summary.parent && summary.startedBy && `Started by ${summary.startedBy}`].filter(Boolean).join(' · ');
    item.purpose.title = item.purpose.textContent;
    // Mark chairs explicitly; the label and purpose identify other panes.
    item.role.textContent = summary.role === 'chair' ? 'Chair' : '';
    item.role.title = item.role.textContent;
    item.role.hidden = summary.role !== 'chair';
    item.card.dataset.role = summary.role === 'chair' ? 'chair' : 'delegate';
    item.badge.textContent = summary.deliveryAbort ? '● Delivery stopped' : summary.stalled ? '● Stalled' :
      summary.unsent ? '● Unsent text' : attention(item) ? '● Waiting' : '';
    item.badge.title = summary.deliveryAbort
      ? `${summary.deliveryAbort.source === 'schedule' ? `Scheduled prompt ${summary.deliveryAbort.name || ''}` : 'Notice'} was typed but not submitted: ${summary.deliveryAbort.reason}`
      : summary.stalled
      ? `${item.badge.textContent}: ${summary.stalled.reason} since ${summary.stalled.since}: ${summary.stalled.description}`
      : item.badge.textContent;
    item.card.classList.toggle('attention', attention(item));
    item.card.classList.toggle('selected', selected === item.id);
    item.card.classList.toggle('ended', summary.exited === true);
    item.state.textContent = summary.deliveryAbort
      ? `${summary.deliveryAbort.source === 'schedule' ? `Scheduled prompt ${summary.deliveryAbort.name || ''}` : 'Notice'} was typed but not submitted (${summary.deliveryAbort.reason}). Check the composer.`
      : summary.unsent ? 'Text typed by a client is still in the input box.'
      : summary.exited !== true ? ''
      : summary.fault ? `Ended (${summary.fault})`
      : summary.exitCodeUnknown ? 'Ended (exit code unknown)'
      : summary.exitCode === null || summary.exitCode === undefined
        ? 'Ended: its output failed'
        : `Ended (code ${String(summary.exitCode)})`;
    item.state.title = item.state.textContent;
    item.pin.textContent = pins.includes(item.id) ? 'Unpin' : 'Pin';
    item.enlarge.textContent = enlarged === item.id ? 'Restore' : 'Enlarge';
    item.menuPin.textContent = item.pin.textContent;
    item.menuEnlarge.textContent = item.enlarge.textContent;
    item.pin.setAttribute('aria-label', item.pin.textContent);
    item.enlarge.setAttribute('aria-label', item.enlarge.textContent);
    item.menuPin.setAttribute('aria-label', item.menuPin.textContent);
    item.menuEnlarge.setAttribute('aria-label', item.menuEnlarge.textContent);
    item.restart.hidden = launchBody(launches[item.id]) === null;
    item.dismiss.hidden = summary.exited !== true;
    item.card.setAttribute('aria-label', `${item.label.textContent} ${item.purpose.textContent}`);
    updateMessageBadge(item);
  }
  function attention(item) {
    const prompt = item.summary.waitingOnPrompt;
    return Boolean(item.summary.deliveryAbort || item.summary.stalled || item.summary.unsent ||
      (prompt && (prompt.detectorMs ?? prompt.waitingMs) >= 20_000));
  }
  function reconcileSelection() {
    if (!assigned.has(selected) || !panes.has(selected)) selected = shown()[0]?.id ?? null;
    if (!assigned.has(focusId) || !panes.has(focusId)) focusId = null;
    if (!assigned.has(enlarged) || !panes.has(enlarged)) enlarged = null;
  }
  function updateAttention() {
    reconcileSelection();
    for (const item of panes.values()) updateCard(item);
    const local = shown();
    const count = local.filter(attention).length;
    const state = local.some(item => item.summary.stalled || item.summary.deliveryAbort || item.summary.unsent) ? 'need attention' : 'waiting';
    attentionCount.textContent = count ? `${count} ${state}` : '';
    const focus = panes.get(selected);
    if (!placementAttempt?.title && !foregroundProof) document.title = `${count ? `${count} ${state} · ` : ''}${focus?.label.textContent || 'Dashboard'} · ShellPuppet`;
  }
  function select(id, focusTerminal = false) {
    if (!assigned.has(id) || !panes.has(id)) return;
    selected = id;
    updateAttention();
    if (focusTerminal) panes.get(id).client?.getTerminal().focus();
  }
  function move(id, delta) {
    const local = shown().map((item) => item.id);
    const index = local.indexOf(id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= local.length) return;
    local.splice(index, 1);
    local.splice(target, 0, id);
    personMove(id, ownPair(), ownPair(), local[target + 1]);
  }

  function projectMove(ids, intent) {
    if (intent.session === intent.before) return ids;
    const result = ids.filter(id => id !== intent.session);
    if (intent.target === ownPair()) {
      const anchor = result.indexOf(intent.before);
      result.splice(anchor < 0 ? result.length : anchor, 0, intent.session);
    }
    return result;
  }

  function personGesture(intent, optimistic = false) {
    if (feed?.readyState !== WebSocket.OPEN) return;
    const gesture = ++gestureSequence;
    if (optimistic) pendingGestures.set(gesture, intent);
    feed.send(JSON.stringify({ ...intent, gesture }));
  }

  function personMove(session, source, target, before) {
    const intent = { type: 'window-move', session, source, target, before };
    if (feed?.readyState !== WebSocket.OPEN || session === before) return;
    for (const [id, pending] of pendingWindowMoves) if (pending === session) pendingWindowMoves.delete(id);
    applyAssignment(projectMove([...assigned], intent), { [target]: [session] });
    arrange('person move');
    personGesture(intent, true);
  }

  function measurePlacement() {
    const current = screenDetails?.currentScreen;
    const screen = current || window.screen;
    const frame = ShellPuppetDashboardLayout.frameBounds(window, { screen });
    if (!frame) return null;
    const display = screen && [screen.width, screen.height, screen.availWidth, screen.availHeight].every(value => Number.isSafeInteger(value) && value > 0) ? {
      width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight,
      availLeft: Number.isSafeInteger(screen.availLeft) ? screen.availLeft : undefined,
      availTop: Number.isSafeInteger(screen.availTop) ? screen.availTop : undefined,
      devicePixelRatio: current?.devicePixelRatio || window.devicePixelRatio,
      ...(current ? { label: String(current.label || '').slice(0, 200), left: current.left, top: current.top,
        isPrimary: current.isPrimary, isInternal: current.isInternal } : {}),
    } : null;
    if (!display && !ShellPuppetDashboardLayout.isWindows(window)) return null;
    const position = { x: frame.x, y: frame.y };
    const size = { width: frame.width, height: frame.height };
    const state = ShellPuppetDashboardLayout.displayState(frame, display,
      value => window.matchMedia?.(`(display-state: ${value})`).matches);
    return { position, display, size, state };
  }

  function placementSignature() {
    const frame = ShellPuppetDashboardLayout.frameBounds(window, { screen: screenDetails?.currentScreen });
    return frame && JSON.stringify(frame);
  }

  function finishPlacement() {
    if (!placementAttempt) return;
    const attempt = placementAttempt;
    placementAttempt = null;
    clearInterval(attempt.watch);
    clearTimeout(attempt.timeout);
    if (attempt.title) updateAttention();
    lastPlacement = '';
    reportPlacement();
  }

  function watchPlacement() {
    const attempt = placementAttempt;
    if (!attempt || attempt.applying || attempt.changed) return;
    const current = placementSignature();
    if (!current) return;
    // A minimised window has no useful starting bounds. The first usable
    // frame becomes the baseline and any later change still cancels the move.
    if (!attempt.start) attempt.start = current;
    if (attempt.start !== current) {
      attempt.changed = true;
      if (attempt.title) {
        attempt.title = '';
        updateAttention();
      }
    }
    attempt.retryIdentify?.();
  }

  function beginPlacement() {
    const start = placementSignature();
    placementAttempt = { start, changed: false, watch: setInterval(watchPlacement, 50),
      // The first owner proof and a possible handoff each allow 30 s.
      // Keep watching for a person's move during both, independently of page replies.
      timeout: setTimeout(finishPlacement, 95_000) };
  }

  function clearForegroundProof() {
    if (!foregroundProof) return;
    clearTimeout(foregroundProof.timeout);
    foregroundProof = null;
    updateAttention();
  }

  function placementCommand(frame) {
    if (frame.op === 'release') { clearForegroundProof(); return; }
    if (frame.op === 'foreground' && !placementAttempt && reservedWindowId) {
      clearForegroundProof();
      foregroundProof = { timeout: setTimeout(clearForegroundProof, 15_000) };
      document.title = frame.title;
      feed.send(JSON.stringify({ type: 'window-place-result', operationId: frame.operationId,
        outcome: 'ready', placement: measurePlacement() }));
      return;
    }
    const attempt = placementAttempt;
    if (!attempt) return;
    if (frame.op === 'end') { finishPlacement(); return; }
    function reply() {
      if (placementAttempt !== attempt || feed?.readyState !== WebSocket.OPEN) return;
      const placement = measurePlacement();
      const outcome = attempt.changed ? 'changed' : placement ? 'ready' : 'unavailable';
      if (frame.op === 'identify' && outcome === 'unavailable') {
        // Acknowledge once now. The existing watcher can answer again until
        // the daemon ends this request or we have a measurement.
        if (attempt.retryIdentify) return;
        attempt.retryIdentify = reply;
      } else attempt.retryIdentify = null;
      feed.send(JSON.stringify({ type: 'window-place-result', operationId: frame.operationId, outcome, placement }));
      return outcome === 'ready';
    }
    // Hidden documents can miss interval ticks. Sample again synchronously
    // before every decision, including confirm and the browser fallback.
    watchPlacement();
    if (frame.op === 'identify' && !attempt.identified) {
      attempt.identified = true;
      if (!attempt.changed && frame.title) document.title = attempt.title = frame.title;
      // The daemon waits for the native title, independently of page timers.
      reply();
    } else if (frame.op === 'confirm') {
      attempt.applying = true;
      reply();
    } else if (frame.op === 'observe') {
      reply();
    } else if (frame.op === 'fit' && !attempt.tried) {
      attempt.tried = true;
      const { x, y, width, height } = frame.bounds;
      const { availLeft, availTop, availWidth, availHeight } = window.screen || {};
      const current = placementSignature();
      if (current && (attempt.start !== current || !(x >= availLeft && y >= availTop &&
          x + width <= availLeft + availWidth && y + height <= availTop + availHeight))) attempt.changed = true;
      // Acknowledge against the last pre-move frame. The daemon requests a
      // separate observation once both the resize and the move have settled.
      if (reply()) {
        attempt.applying = true;
        try {
          window.resizeTo(width, height);
          window.moveTo(x, y);
        } catch { /* The next measurement reports what the browser allowed. */ }
      }
    }
  }

  function reportPlacement() {
    if (placementAttempt || feed?.readyState !== WebSocket.OPEN || !receivedWindowState || document.hidden) return;
    const placement = measurePlacement();
    if (!placement) return;
    const serialised = JSON.stringify(placement);
    if (serialised === lastPlacement) return;
    lastPlacement = serialised;
    feed.send(JSON.stringify({ type: 'window-placement', placement }));
  }

  async function observeScreens() {
    try {
      if (typeof window.getScreenDetails !== 'function') return;
      const permission = await navigator.permissions.query({ name: 'window-management' });
      // Observation uses only an existing permission. This round never prompts.
      if (permission.state === 'granted') screenDetails = await window.getScreenDetails();
      else screenDetails = null;
      permission.onchange = () => { screenDetails = null; void observeScreens(); };
      reportPlacement();
    } catch { /* Coordinates alone are still useful. */ }
  }
  function activate(item) {
    const width = item.term.clientWidth;
    const height = item.term.clientHeight;
    if (item.client) {
      if (item.clientWidth !== width || item.clientHeight !== height) {
        item.clientWidth = width;
        item.clientHeight = height;
        item.client.relayout(false);
      }
      return;
    }
    item.clientWidth = width;
    item.clientHeight = height;
    item.client = ShellPuppetPane.create({
      container: item.term, sessionId: item.id, dashboardProof: proof,
      initialFontOverride: fontSize,
      promptChoice: item.promptChoice,
      elements: { notices: item.notices, promptToggle: item.promptToggle, banner: item.banner, copyNotice: item.copyNotice, promptAlert: item.prompt,
        size: item.size, overflowNote: item.overflowNote },
      onAttentionChange: () => updateAttention(),
      onGeometryReady: (reason) => scheduleAutoFit([item], reason === 'connect' ? 'connect' : 'ready'),
      onGeometryChange: () => { updateMenuStatus(item); scheduleFontFit(); },
      onMetricsChange: () => { item.metricsRevision = (item.metricsRevision || 0) + 1; scheduleAutoFit([item]); },
      onOutsideGeometry: () => {
        incomingFits.delete(item.id);
        scheduleFontFit();
      },
      onGridTaken: () => { incomingFits.delete(item.id); },
    });
  }
  function deactivate(item, reassigned = false) {
    pendingAutoFits.delete(item);
    item.fitSignature = null;
    if (!item.client) return;
    const client = item.client;
    item.client = null;
    client.destroy(reassigned);
    item.term.textContent = '';
  }
  function visible(item) {
    if (!assigned.has(item.id)) return false;
    if (enlarged && item.id !== enlarged) return false;
    const box = item.card.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return false;
    const container = item.card.parentElement === strip ? strip.getBoundingClientRect() : root.getBoundingClientRect();
    return box.bottom > container.top && box.top < container.bottom && box.right > container.left && box.left < container.right;
  }
  function queueFollowUp() {
    if (followUpFrame) return;
    followUpFrame = true;
    if (diagnostics) diagnostics.pendingFrames++;
    window.requestAnimationFrame(() => {
      followUpFrame = false;
      if (diagnostics) diagnostics.pendingFrames--;
      if (pendingArrange) {
        pendingArrange = false;
        arrange('follow-up');
      }
      if (pendingVisibility) {
        pendingVisibility = false;
        syncVisibility();
      }
    });
  }
  function syncVisibility() {
    if (syncingVisibility) {
      pendingVisibility = true;
      queueFollowUp();
      return;
    }
    const stripBox = strip.getBoundingClientRect();
    const geometry = JSON.stringify([lastLayout, strip.scrollTop, strip.clientWidth, strip.clientHeight,
      strip.scrollHeight, stripBox.top, stripBox.bottom]);
    if (geometry === lastVisibilityGeometry) return;
    syncingVisibility = true;
    if (diagnostics) diagnostics.visibilityPasses++;
    if (window.__dashboardTrace) {
      window.__dashboardTrace.visibility++;
      window.__dashboardTrace.visibilityDepth++;
      window.__dashboardTrace.maxVisibilityDepth = Math.max(window.__dashboardTrace.maxVisibilityDepth, window.__dashboardTrace.visibilityDepth);
    }
    try {
      for (const item of panes.values()) {
        if (visible(item)) activate(item);
        else deactivate(item);
      }
      lastVisibilityGeometry = geometry;
      scheduleFontFit();
    } finally {
      syncingVisibility = false;
      if (window.__dashboardTrace) window.__dashboardTrace.visibilityDepth--;
    }
  }
  function trackSizes(axis) {
    if (axis === 'focus') return [main.getBoundingClientRect().width, strip.getBoundingClientRect().width];
    const items = shown();
    const columns = Math.ceil(Math.sqrt(items.length));
    const count = axis === 'column' ? columns : Math.ceil(items.length / columns);
    return Array.from({ length: count }, (_, index) => {
      const card = items[axis === 'column' ? index : index * columns]?.card;
      return card?.getBoundingClientRect()[axis === 'column' ? 'width' : 'height'] || 0;
    });
  }
  function setTrackSizes(axis, sizes) {
    if (axis === 'focus') tracks.focusStrip = sizes[1];
    else {
      const total = sizes.reduce((sum, size) => sum + size, 0);
      tracks[axis === 'column' ? 'columns' : 'rows'] = sizes.map((size) => size / total);
    }
    applyTracks();
    positionDividers();
  }
  function positionDividers() {
    const frame = root.getBoundingClientRect();
    const items = shown();
    const columns = Math.ceil(Math.sqrt(items.length));
    for (const divider of root.querySelectorAll('.pane-divider')) {
      const axis = divider.dataset.axis;
      const index = Number(divider.dataset.index);
      const target = axis === 'focus' ? main : items[axis === 'column' ? index : (index + 1) * columns - 1]?.card;
      if (!target) continue;
      const boundary = target.getBoundingClientRect()[axis === 'row' ? 'bottom' : 'right'];
      const sizes = trackSizes(axis);
      const minimum = axis === 'row' ? ShellPuppetDashboardLayout.MIN_PANE_HEIGHT : ShellPuppetDashboardLayout.MIN_PANE_WIDTH;
      const secondMinimum = axis === 'focus' ? ShellPuppetDashboardLayout.MIN_STRIP_WIDTH : minimum;
      const total = sizes[index] + sizes[index + 1];
      const movable = total >= minimum + secondMinimum;
      const value = Math.round(sizes[index]);
      divider.setAttribute('aria-valuenow', String(value));
      divider.setAttribute('aria-valuemin', String(movable ? minimum : value));
      divider.setAttribute('aria-valuemax', String(movable ? Math.round(total - secondMinimum) : value));
      divider.setAttribute('aria-valuetext', axis === 'focus' ? `Focus pane ${value} pixels wide` :
        `${axis === 'column' ? 'Column' : 'Row'} ${index + 1} ${value} pixels ${axis === 'column' ? 'wide' : 'high'}`);
      if (axis === 'row') {
        divider.style.left = '6px'; divider.style.right = '6px';
        divider.style.top = `${boundary - frame.top - 3}px`;
      } else {
        divider.style.top = '6px'; divider.style.bottom = '6px';
        divider.style.left = `${boundary - frame.left - 3}px`;
      }
    }
  }
  function paneSizes() {
    return new Map(shown().map((item) => [item.id, item.card.getBoundingClientRect()]));
  }
  function finishDivider(divider, before, resetDirection = false) {
    activeDivider = null;
    endActiveDivider = null;
    divider.classList.remove('dragging');
    saveTracks();
    positionDividers();
    lastVisibilityGeometry = null;
    syncVisibility();
    const affected = new Set(JSON.parse(divider.dataset.panes).flat());
    for (const item of shown()) {
      if (!resetDirection && !affected.has(item.id)) continue;
      const old = before.get(item.id);
      if (!old || !item.client || !visible(item)) continue;
      const now = item.card.getBoundingClientRect();
      if (autoFit && (item.client.belowDashboardFloor() ||
          now.width > old.width + 1 || now.height > old.height + 1)) item.client.fitAfterDrag(true);
    }
  }
  function beginDivider(divider, pointerId, start) {
    endActiveDivider?.();
    const axis = divider.dataset.axis;
    const index = Number(divider.dataset.index);
    const sizes = trackSizes(axis);
    const before = paneSizes();
    const minimum = axis === 'row' ? ShellPuppetDashboardLayout.MIN_PANE_HEIGHT : ShellPuppetDashboardLayout.MIN_PANE_WIDTH;
    const secondMinimum = axis === 'focus' ? ShellPuppetDashboardLayout.MIN_STRIP_WIDTH : minimum;
    clearTimeout(autoFitTimer);
    activeDivider = divider;
    divider.classList.add('dragging');
    const move = (coordinate) => {
      const total = sizes[index] + sizes[index + 1];
      if (total < minimum + secondMinimum) return;
      const first = Math.max(minimum, Math.min(total - secondMinimum, sizes[index] + coordinate - start));
      if (Math.abs(first - sizes[index]) < 0.5) return;
      const next = sizes.slice();
      next[index] = first; next[index + 1] = total - first;
      setTrackSizes(axis, next);
    };
    let ended = false;
    const release = () => {
      if (ended) return;
      ended = true;
      divider.removeEventListener('pointermove', onMove);
      divider.removeEventListener('pointerup', onEnd);
      divider.removeEventListener('pointercancel', onCancel);
      divider.removeEventListener('lostpointercapture', onLost);
      document.removeEventListener('pointermove', onDocumentMove, true);
      document.removeEventListener('pointerup', onEnd);
      document.removeEventListener('pointercancel', onCancel);
      if (pointerId !== null && divider.hasPointerCapture(pointerId)) divider.releasePointerCapture(pointerId);
      finishDivider(divider, before);
    };
    const onDocumentMove = (event) => {
      if (event.pointerId === pointerId && !divider.hasPointerCapture(pointerId)) release();
    };
    const onMove = (event) => {
      if (event.pointerId !== pointerId) return;
      if (!divider.hasPointerCapture(pointerId)) { release(); return; }
      move(axis === 'row' ? event.clientY : event.clientX);
    };
    const onEnd = (event) => { if (event.pointerId === pointerId) { move(axis === 'row' ? event.clientY : event.clientX); release(); } };
    const onCancel = (event) => { if (event.pointerId === pointerId) release(); };
    const onLost = (event) => { if (event.pointerId === pointerId) release(); };
    endActiveDivider = release;
    if (pointerId !== null) {
      divider.setPointerCapture(pointerId);
      divider.addEventListener('pointermove', onMove);
      divider.addEventListener('pointerup', onEnd);
      divider.addEventListener('pointercancel', onCancel);
      divider.addEventListener('lostpointercapture', onLost);
      document.addEventListener('pointermove', onDocumentMove, true);
      document.addEventListener('pointerup', onEnd);
      document.addEventListener('pointercancel', onCancel);
    }
    return { move, release };
  }
  function addDivider(axis, index) {
    const divider = document.createElement('div');
    divider.className = 'pane-divider';
    divider.dataset.axis = axis;
    divider.dataset.index = String(index);
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-orientation', axis === 'row' ? 'horizontal' : 'vertical');
    divider.setAttribute('aria-label', axis === 'focus' ? 'Resize focused pane and strip' :
      `Resize ${axis === 'column' ? 'columns' : 'rows'} ${index + 1} and ${index + 2}`);
    divider.tabIndex = 0;
    divider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      divider.focus();
      beginDivider(divider, event.pointerId, axis === 'row' ? event.clientY : event.clientX);
    });
    divider.addEventListener('keydown', (event) => {
      const steps = axis === 'row' ? { ArrowUp: -24, ArrowDown: 24 } : { ArrowLeft: -24, ArrowRight: 24 };
      if (event.key !== 'Home' && !Object.hasOwn(steps, event.key)) return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Home') {
        endActiveDivider?.();
        const before = paneSizes();
        if (axis === 'focus') tracks.focusStrip = null;
        else tracks[axis === 'column' ? 'columns' : 'rows'] = null;
        applyTracks(); finishDivider(divider, before, true);
      } else {
        const coordinate = divider.getBoundingClientRect()[axis === 'row' ? 'y' : 'x'];
        const action = beginDivider(divider, null, coordinate);
        action.move(coordinate + steps[event.key] * (event.shiftKey ? 4 : 1));
        action.release();
      }
    });
    root.append(divider);
    return divider;
  }
  function renderDividers(layout, columns, rows, items, primary) {
    const wanted = new Map();
    const ids = items.map((item) => item.id);
    if (layout === 'focus' && ids.length > 1) {
      wanted.set('focus:0', JSON.stringify([[primary], ids.filter((id) => id !== primary)]));
    }
    if (layout === 'grid' && mode === 'grid' && ids.length > 1) {
      for (let index = 0; index < columns - 1; index++) {
        wanted.set(`column:${index}`, JSON.stringify([
          ids.filter((_, position) => position % columns === index),
          ids.filter((_, position) => position % columns === index + 1),
        ]));
      }
      for (let index = 0; index < rows - 1; index++) {
        wanted.set(`row:${index}`, JSON.stringify([
          ids.slice(index * columns, (index + 1) * columns),
          ids.slice((index + 1) * columns, (index + 2) * columns),
        ]));
      }
    }
    const existing = new Map([...root.querySelectorAll('.pane-divider')].map((divider) =>
      [`${divider.dataset.axis}:${divider.dataset.index}`, divider]));
    for (const [key, divider] of existing) {
      if (wanted.get(key) === divider.dataset.panes) continue;
      if (divider === activeDivider) endActiveDivider?.();
      divider.remove();
    }
    for (const [key, sides] of wanted) {
      if (existing.get(key)?.dataset.panes === sides) continue;
      const [axis, index] = key.split(':');
      addDivider(axis, Number(index)).dataset.panes = sides;
    }
    positionDividers();
  }
  function arrange(trigger = 'unspecified') {
    if (!receivedWindowState) return;
    reconcileSelection();
    if (trigger === 'enlarge' || trigger === 'restore' || trigger === 'window resize') {
      assignmentSettleUntil = 0;
      assignmentSettleStartedAt = 0;
    }
    traceArrange(trigger);
    if (arranging || syncingVisibility) {
      pendingArrange = true;
      queueFollowUp();
      return;
    }
    arranging = true;
    if (diagnostics) diagnostics.arrangements++;
    if (window.__dashboardTrace) {
      window.__dashboardTrace.arrangements++;
      window.__dashboardTrace.arrangeDepth++;
      window.__dashboardTrace.maxArrangeDepth = Math.max(window.__dashboardTrace.maxArrangeDepth, window.__dashboardTrace.arrangeDepth);
    }
    try {
      const items = shown();
      if (tracks.count !== items.length) resetTracks();
      renderShareCount();
      const width = root.clientWidth - 12;
      const height = root.clientHeight - 12;
      lastArrangedWidth = width;
      lastArrangedHeight = height;
      const columns = Math.ceil(Math.sqrt(items.length));
      const rows = Math.ceil(items.length / Math.max(1, columns));
      if (items.length > 0) clampTracks(width, height, columns, rows);
      applyTracks();
      const autoGrid = items.length <= 1 || (width / columns >= 652 && height / rows >= 446);
      const layout = enlarged ? 'enlarged' : mode === 'auto' ? (autoGrid ? 'grid' : 'focus') : mode;
      const primary = layout === 'focus' ? pins.find((id) => items.some((item) => item.id === id)) ||
        (mode === 'focus' && items.some((item) => item.id === focusId) ? focusId : items[0]?.id) : null;
      const layoutKey = JSON.stringify([items.map((item) => item.id), width, height, layout, mode,
        columns, rows, primary, enlarged, pins]);
      if (layoutKey !== lastLayout) {
        const structureKey = JSON.stringify([items.map((item) => item.id), layout, primary, enlarged]);
        empty.hidden = !messagesView.hidden || items.length > 0;
        root.className = layout === 'focus' && items.length === 1 ? 'focus focus-only' : layout;
        root.dataset.layout = layout;
        root.style.setProperty('--columns', String(Math.max(1, columns)));
        root.style.setProperty('--rows', String(Math.max(1, rows)));
        for (const name of ['auto', 'grid', 'focus']) document.getElementById(name).classList.toggle('active', mode === name);
        if (structureKey !== lastStructure) {
          for (const child of [...root.children]) if (!child.classList.contains('pane-divider')) child.remove();
          if (layout === 'grid') {
            for (const item of items) root.append(item.card);
          } else if (layout === 'focus') {
            main.textContent = '';
            strip.textContent = '';
            for (const item of items) (item.id === primary ? main : strip).append(item.card);
            root.append(main, strip);
          } else {
            const item = items.find((pane) => pane.id === enlarged);
            if (item) root.append(item.card);
          }
          lastStructure = structureKey;
        }
        renderDividers(layout, columns, rows, items, primary);
        for (const item of items) {
          updateCard(item);
        }
        lastLayout = layoutKey;
        syncVisibility();
        scheduleAutoFit();
      }
    } finally {
      arranging = false;
      if (window.__dashboardTrace) window.__dashboardTrace.arrangeDepth--;
    }
  }

  function dropLaunch(id) {
    if (launches[id] === undefined) return;
    delete launches[id];
    try {
      const legacy = JSON.parse(window.localStorage.getItem(LAUNCH_PREF) || '{}');
      if (legacy?.[id]) window.localStorage.setItem(LAUNCH_PREF + '.' + id, 'null');
      else window.localStorage.removeItem(LAUNCH_PREF + '.' + id);
    } catch { /* Storage is optional. */ }
  }

  function updateParentOption(session) {
    if (typeof session?.id !== 'string') return;
    const option = [...parentSelect.options].find(item => item.value === session.id);
    if (session.exited) {
      if (option?.selected) option.text = session.id + ' (ended)';
      else option?.remove();
      return;
    }
    const label = (session.name || session.label || session.id) + ' (' + session.id + ')';
    if (!option) parentSelect.add(new window.Option(label, session.id));
    else if (option.text !== label) option.text = label;
  }

  function reconcile(sessions, full = false) {
    const incoming = new Map(sessions.filter((s) => s && typeof s.id === 'string').map((s) => [s.id, s]));
    if (full) {
      for (const option of [...parentSelect.options]) {
        if (option.value && !incoming.has(option.value)) updateParentOption({ id: option.value, exited: true });
      }
      for (const session of incoming.values()) updateParentOption(session);
    }
    if ([...panes.keys()].some((id) => !incoming.has(id) || dismissed.has(id)) ||
        [...incoming.keys()].some((id) => !panes.has(id) && !dismissed.has(id))) {
      settleAssignmentFits();
    }
    // A snapshot is the whole list. An added or removed frame is not, so it
    // must not forget a dismissal or a launch for a session it did not mention.
    if (full) {
      for (const id of [...dismissed]) { if (!incoming.has(id)) dismissed.delete(id); }
      for (const id of Object.keys(launches)) { if (!incoming.has(id)) dropLaunch(id); }
    }
    for (const [id, item] of panes) {
      if (incoming.has(id) && !dismissed.has(id)) continue;
      deactivate(item); item.card.remove(); panes.delete(id);
    }
    order = order.filter((id) => incoming.has(id) && !dismissed.has(id));
    pins = pins.filter((id) => incoming.has(id) && !dismissed.has(id));
    for (const [id, summary] of incoming) {
      if (dismissed.has(id)) continue;
      if (!panes.has(id)) {
        panes.set(id, createCard(summary));
        // A session the saved order already names keeps that place.
        if (!order.includes(id)) order.push(id);
      } else panes.get(id).summary = summary;
    }
    persist(); arrange('feed reconcile'); updateAttention();
    for (const id of [...pendingOpen.keys()]) enactOpen(id);
  }
  function receive(frame) {
    if (frame?.type === 'profiles-changed') { void loadProfiles(); return; }
    if (!frame || typeof frame.type !== 'string') return;
    if (frame.type === 'window-place') { placementCommand(frame); return; }
    if (frame.type === 'dashboard-stopped') {
      stopped = true;
      clearTimeout(retry);
      connection.textContent = 'Daemon stopped';
      launcher.setConnected(false);
      showError('The daemon stopped. Close this dashboard window.', 'connection');
      window.close();
      return;
    }
    if (frame.type === 'window-registration-refused') {
      stopped = true;
      launcher.setConnected(false);
      showError('This dashboard window could not register. Open a new dashboard.', 'connection');
      if (reservedWindowId) window.close();
      return;
    }
    if (frame.type === 'window-person-refused') { showError('The session or window changed before the move could be applied.'); return; }
    if (frame.type === 'window-command' && frame.op === 'cancel-close' && frame.operationId === pendingCloseCommand) {
      pendingCloseCommand = null;
      return;
    }
    if (frame.type === 'window-command' && ['prepare-close', 'close'].includes(frame.op) && frame.windowId === windowId && frame.registration === windowInstance) {
      const reply = outcome => feed?.send(JSON.stringify({ type: 'window-command-result', operationId: frame.operationId, outcome }));
      if (frame.gestureSequence !== gestureSequence) { reply('cancelled'); return; }
      if (frame.op === 'prepare-close') { pendingCloseCommand = frame.operationId; reply('ready'); return; }
      if (pendingCloseCommand !== frame.operationId) { reply('cancelled'); return; }
      pendingCloseCommand = null;
      reply('closing');
      window.close();
      // Chromium can close a script-opened window after this task finishes.
      // Only report a refusal if the document is still here with its feed open.
      setTimeout(() => {
        if (!window.closed && feed?.readyState === WebSocket.OPEN) {
          reply('blocked'); showError('The browser did not close this window. Use its close button.');
        }
      }, 250);
      return;
    }
    if (frame.type === 'window-state' && Array.isArray(frame.windows) && frame.windows.includes(ownPair()) &&
        (typeof frame.designated === 'string' || frame.designated === null) && frame.assignments && typeof frame.assignments === 'object') {
      daemonWindows = frame.windows;
      const acknowledged = frame.gestures?.[ownPair()] ?? 0;
      for (const gesture of pendingGestures.keys()) if (gesture <= acknowledged) pendingGestures.delete(gesture);
      const designated = frame.designated === ownPair() || [...pendingGestures.values()].some(intent => intent.type === 'window-designate');
      const toggle = document.getElementById('designated-window');
      toggle.setAttribute('aria-pressed', String(designated));
      toggle.classList.toggle('active', designated);
      toggle.disabled = false;
      launcher.setConnected(true);
      showError('', 'connection');
      let ids = Array.isArray(frame.assignments[ownPair()]) ? frame.assignments[ownPair()] : [];
      receivedWindowState = true;
      if (placementAttempt && !placementAttempt.identified) finishPlacement();
      if (typeof frame.move?.session === 'string') {
        const id = frame.move.session;
        movedSessions.add(id);
        pendingOpen.delete(id);
      }
      for (const id of assigned) if (!ids.includes(id)) { movedSessions.add(id); pendingOpen.delete(id); }
      for (const intent of pendingGestures.values()) if (intent.type === 'window-move') ids = projectMove(ids, intent);
      applyAssignment(ids, frame.assignments);
      arrange('window state');
      const recoveryRow = document.getElementById('layout-recovery-row');
      const recovery = document.getElementById('layout-recovery');
      const recoveryDismiss = document.getElementById('dismiss-recovery');
      const ownWindow = frame.layout?.windows?.find(window => window.id === windowId);
      const awaiting = ownWindow?.awaitingRelaunch ?? [];
      recoveryKeys = ownWindow?.awaitingRelaunchKeys ?? [];
      const warnings = frame.layout?.restoreWarnings ?? [];
      const prep = frame.preparation;
      const message = prep ? `Keeping ${prep.count} exited places until ${new Date(prep.until).toLocaleString()}. Keep dashboards open. Dismissing an exited pane releases its place. Cancel with shellpuppet daemon prepare-restart --cancel.` : '';
      const result = ownWindow?.placementResult;
      const placementWarning = result && result !== 'Restored' ? result : '';
      recovery.textContent = [message, placementWarning, awaiting.length ? `Previous sessions awaiting relaunch (${awaiting.join(', ')}).` : '', ...warnings].filter(Boolean).join(' ');
      recoveryDismiss.hidden = awaiting.length === 0;
      recoveryRow.hidden = recovery.textContent === '';
      reportPlacement();
      for (const id of [...pendingOpen.keys()]) enactOpen(id);
      for (const [id, session] of pendingWindowMoves) {
        const target = frame.windows.find((pair) => {
          try { return JSON.parse(pair)[0] === id; } catch { return false; }
        });
        if (!target) continue;
        personMove(session, ownPair(), target);
        pendingWindowMoves.delete(id);
      }
      renderShareCount();
      return;
    }
    if (frame.type === 'message' || frame.type === 'message-state') {
      scheduleMessageRefresh();
      return;
    }
    if (frame.type === 'window-gone') return;
    if (frame.type === 'snapshot' && Array.isArray(frame.sessions)) reconcile(frame.sessions, true);
    else if (frame.type === 'session-added' && frame.session?.id) {
      updateParentOption(frame.session);
      if (!panes.has(frame.session.id) && !dismissed.has(frame.session.id)) {
        reconcile([...sorted().map((p) => p.summary), frame.session]);
      }
    } else if (frame.type === 'session-parent' && frame.session?.id) {
      const item = panes.get(frame.session.id);
      if (item) {
        Object.assign(item.summary, frame.session);
        updateCard(item);
      }
    } else if (frame.type === 'session-updated' && frame.session?.id) {
      updateParentOption(frame.session);
      const item = panes.get(frame.session.id);
      if (item) {
        item.summary = frame.session;
        updateAttention();
        if (!messagesView.hidden && (frame.changed?.includes('label') || frame.changed?.includes('name'))) renderMessages();
      }
    } else if (frame.type === 'session-removed' && typeof frame.session === 'string') {
      updateParentOption({ id: frame.session, exited: true });
      movedSessions.delete(frame.session);
      pendingOpen.delete(frame.session);
      dismissed.delete(frame.session);
      dropLaunch(frame.session);
      reconcile(sorted().filter((p) => p.id !== frame.session).map((p) => p.summary));
    }
  }
  function connect() {
    feed = new WebSocket(`ws://${location.host}/dashboard/events`, [`sp-csrf.${proof}`]);
    feed.onopen = () => {
      connection.textContent = 'Connected';
      scheduleMessageRefresh();
      void loadProfiles();
      if (registered) {
        windowInstance = newInstance();
      }
      gestureSequence = 0;
      lastPlacement = '';
      const canPlace = Boolean(reservedWindowId && !registered);
      if (canPlace) beginPlacement();
      registered = true;
      feed.send(JSON.stringify({ type: 'window-register', canPlace, id: windowId, instance: windowInstance,
        focusedAt: lastFocusedAt, continuity: true }));
      void observeScreens();
      clearInterval(placementTimer);
      placementTimer = setInterval(reportPlacement, 2000);
    };
    feed.onmessage = (event) => {
      try { receive(JSON.parse(event.data)); } catch { showError('The session feed sent an unreadable update.'); }
    };
    feed.onclose = () => {
      connection.textContent = stopped ? 'Disconnected' : 'Reconnecting';
      receivedWindowState = false;
      clearForegroundProof();
      finishPlacement();
      daemonWindows = [];
      pendingWindowMoves.clear();
      pendingGestures.clear();
      pendingCloseCommand = null;
      clearInterval(placementTimer);
      pendingOpen.clear();
      movedSessions.clear();
      endActiveDivider?.();
      applyAssignment([], {});
      root.replaceChildren();
      lastLayout = lastStructure = lastVisibilityGeometry = null;
      empty.hidden = !messagesView.hidden;
      shareCount.textContent = '';
      const toggle = document.getElementById('designated-window');
      toggle.classList.remove('active');
      toggle.setAttribute('aria-pressed', 'false');
      toggle.disabled = true;
      launcher.setConnected(false);
      if (!stopped) {
        showError('Not connected. Reconnecting...', 'connection');
        retry = setTimeout(connect, 2000);
      }
    };
    feed.onerror = () => {
      launcher.setConnected(false);
      if (!stopped) showError('Not connected. Reconnecting...', 'connection');
    };
  }

  async function killSession(id) {
    let response;
    try {
      response = await fetch(`/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'x-shellpuppet-csrf': proof },
      });
    } catch {
      showError('The session could not be ended.');
      return;
    }
    if (response.ok) return;
    let message = 'The session could not be ended.';
    try {
      const payload = await response.json();
      if (typeof payload.error === 'string') message = payload.error;
    } catch { /* The status line is enough. */ }
    showError(message);
  }

  async function copySessionId(id) {
    // The id alone. No viewer grant, no request and no event.
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(id);
        return;
      }
    } catch { /* The selection copy below is the fallback. */ }
    const area = document.createElement('textarea');
    area.value = id;
    area.setAttribute('readonly', '');
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }

  function popOut(id) {
    if (!assigned.has(id)) return;
    const newId = openScreen();
    if (newId !== null) pendingWindowMoves.set(newId, id);
  }

  function fitWhenReady(id, registration, left = 30) {
    if (registration !== ownPair() || !assigned.has(id) || movedSessions.has(id)) return;
    const client = panes.get(id)?.client;
    if (client?.fitGrid(80, 24)) return;
    if (left <= 0) return;
    window.requestAnimationFrame(() => fitWhenReady(id, registration, left - 1));
  }

  function enactOpen(id) {
    const request = pendingOpen.get(id);
    if (!request || !assigned.has(id)) return;
    const { open, focus } = request;
    if (open === 'window') {
      pendingOpen.delete(id);
      popOut(id);
      return;
    }
    if (!panes.has(id)) return;
    pendingOpen.delete(id);
    if (open === 'focus') {
      mode = 'focus';
      focusId = id;
      selected = id;
      enlarged = null;
      persist();
      arrange('focus open');
      if (autoFit) scheduleAutoFit([panes.get(id)], 'focus-open');
      else fitWhenReady(id, ownPair());
    }
    // The reply, the catalogue and the window assignment can arrive in any order.
    if (!focus || launcher.open) return;
    if (!messagesView.hidden) closeMessages();
    if (enlarged && enlarged !== id) { enlarged = null; arrange('restore'); }
    const item = panes.get(id);
    if (item.card.parentElement === strip) {
      item.card.scrollIntoView({ block: 'nearest' });
      syncVisibility();
    }
    if (selected !== id) select(id);
    item.client?.getTerminal().focus();
  }

  function applyOpen(id, open, focus) {
    if (open !== 'focus' && open !== 'window' && !focus) return;
    pendingOpen.set(id, { open, focus });
    enactOpen(id);
  }

  async function postLaunch(body, panel) {
    const refuse = panel?.refuse ?? showError;
    const launchingWindow = ownPair();
    if (feed?.readyState !== WebSocket.OPEN || !daemonWindows.includes(launchingWindow)) {
      refuse('The dashboard window is reconnecting. Try again when it is connected.');
      return;
    }
    let response;
    try {
      response = await fetch('/v1/supervised/dashboard/launch', {
        method: 'POST',
        headers: { ...(body.parent ? { 'x-shellpuppet-expected-instance': document.querySelector('meta[name=sp-instance]').content } : {}), 'content-type': 'application/json', 'x-shellpuppet-csrf': proof },
        body: JSON.stringify({ ...body, window: launchingWindow }),
      });
    } catch {
      refuse('The profile did not start.');
      return;
    }
    let payload;
    try { payload = await response.json(); } catch { payload = {}; }
    if (!response.ok || typeof payload?.id !== 'string') {
      refuse(typeof payload?.error === 'string' ? payload.error : 'The profile did not start.');
      return;
    }
    showError('', 'picker');
    const focus = panel?.started();
    const profile = profiles.find((item) => item?.name === body.profile);
    const root = profile?.anyFolder && body.rootIndex !== undefined
      ? profile.rootFolders?.find((item) => item.rootIndex === body.rootIndex && item.name === body.folder) : null;
    rememberLaunch(payload.id, body.profile, body.name, body.folder, body.rootIndex, body.folderPath, root?.path);
    const item = panes.get(payload.id);
    if (item) updateCard(item);
    if (feed?.readyState === WebSocket.OPEN && ownPair() === launchingWindow && !movedSessions.has(payload.id)) {
      applyOpen(payload.id, payload.open, focus);
    }
  }

  function selectedProfile() {
    return profiles.find((profile) => profile && profile.name === profileSelect.value) || null;
  }

  // Rebuilding a select normally chooses its first item. After a removal,
  // leave the choice to the person, even across further catalogue updates.
  function requireChoice(select, label) {
    const placeholder = new window.Option(label, '');
    placeholder.disabled = true;
    select.prepend(placeholder);
    select.value = '';
  }

  function updateChoice() {
    launcher.setAvailable(watchOnly.hidden, !!profileSelect.value && !missingFolder);
    const message = missingProfile ? `The profile ${missingProfile} is no longer available. Choose another profile.`
      : missingFolder ? `The folder ${missingFolder} is no longer available, so choose another folder.` : '';
    showError(message, 'choice');
  }

  function folderChosen() {
    if (!(selectedProfile()?.anyFolder ? folderPath.value : folderSelect.value)) return;
    showError('', 'picker');
    if (!missingFolder) return;
    missingFolder = '';
    updateChoice();
  }

  function renderProfileFields() {
    const previous = renderedProfile;
    const profile = selectedProfile();
    renderedProfile = profile;
    const changed = previous?.name !== profile?.name;
    if (changed && sessionName.value === (previous?.name || '')) sessionName.value = profile?.name || '';
    if (changed || previous?.command !== profile?.command || previous?.canResume !== profile?.canResume ||
      previous?.resumeCwd !== profile?.resumeCwd ||
      JSON.stringify(previous?.args) !== JSON.stringify(profile?.args) ||
      JSON.stringify(previous?.resumeArgs) !== JSON.stringify(profile?.resumeArgs)) resumeId.value = '';

    // Folder names and paths belong to a profile. Even the same text can
    // refer to a different location in another profile.
    if (changed || !profile?.folderRequired || !!previous?.anyFolder !== !!profile.anyFolder) {
      if (changed || !profile?.folderRequired) missingFolder = '';
      else if (launcher.open) missingFolder = folderPath.value || folderSelect.selectedOptions[0]?.dataset.name || missingFolder;
      folderSelect.replaceChildren();
      folderPath.value = '';
      folderFilter.value = '';
    }
    profilePurpose.textContent = profileSelect.selectedOptions[0]?.title || '';
    profilePurpose.title = profilePurpose.textContent;
    resumeField.hidden = !profile?.canResume;
    renderFolders();
    updateChoice();
  }

  function renderFolders() {
    const profile = selectedProfile();
    const free = !!profile?.anyFolder;
    boundedFolder.hidden = free;
    anyFolder.hidden = !free;
    folderField.hidden = !(profile && profile.folderRequired);
    if (free) {
      const options = ShellPuppetDashboardFolders.anyOptions(recent, profile.name, profile.rootFolders);
      folderPathOptions.textContent = '';
      for (const value of options) {
        const option = document.createElement('option');
        option.value = value;
        folderPathOptions.append(option);
      }
      return;
    }
    const named = Array.isArray(profile?.folders) ? profile.folders : [];
    const rooted = Array.isArray(profile?.rootFolders) ? profile.rootFolders : [];
    const folders = [
      ...named.filter((folder) => folder && typeof folder.name === 'string').map((folder) => ({ name: folder.name, value: folder.name, path: folder.path })),
      ...rooted.filter((folder) => folder && typeof folder.name === 'string' && Number.isInteger(folder.rootIndex)).map((folder) => ({ name: folder.name, value: `root:${folder.rootIndex}:${folder.name}`, rootIndex: folder.rootIndex })),
    ];
    const remembered = Array.isArray(recent[profile?.name]) ? recent[profile.name] : [];
    const ordered = ShellPuppetDashboardFolders.order(folders, recent, profile?.name);
    const query = folderFilter.value.trim().toLocaleLowerCase();
    const previous = folderSelect.selectedOptions[0];
    // A filter can hide an option without removing it from the catalogue.
    if (launcher.open && previous?.value && !folders.some(folder =>
      folder.value === previous.value && folder.path === previous.dataset.path)) {
      missingFolder = previous.dataset.name;
    }
    folderSelect.textContent = '';
    recentFolders.textContent = '';
    folderField.hidden = !(profile?.folderRequired && (folders.length || missingFolder));
    for (const folder of ordered) {
      if (query && !folder.name.toLocaleLowerCase().includes(query)) continue;
      const option = document.createElement('option');
      option.value = folder.value;
      option.textContent = folder.rootIndex === undefined ? folder.name : `${folder.name} (root ${folder.rootIndex + 1})`;
      option.dataset.name = folder.name;
      if (folder.path !== undefined) option.dataset.path = folder.path;
      if (folder.rootIndex !== undefined) option.dataset.rootIndex = String(folder.rootIndex);
      folderSelect.append(option);
    }
    if (missingFolder) requireChoice(folderSelect, 'Choose a folder');
    else if (Array.from(folderSelect.options).some(option => option.value === previous?.value)) folderSelect.value = previous.value;
    for (const folder of ordered.filter((choice) => remembered.includes(choice.value))) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = folder.rootIndex === undefined ? folder.name : `${folder.name} (root ${folder.rootIndex + 1})`;
      button.title = `Start now in ${button.textContent}`;
      button.setAttribute('aria-label', button.title);
      button.addEventListener('click', () => { void launcher.launch(folder.value); });
      recentFolders.append(button);
    }
  }

  function renderProfiles() {
    const focused = document.activeElement;
    const previous = profileSelect.value;
    profileSelect.textContent = '';
    for (const profile of profiles) {
      if (!profile || typeof profile.name !== 'string') continue;
      const option = document.createElement('option');
      option.value = profile.name;
      option.textContent = ShellPuppetDashboardFolders.optionText(profile);
      option.title = typeof profile.purpose === 'string' ? profile.purpose.trim() : '';
      profileSelect.append(option);
    }
    watchOnly.hidden = profileSelect.options.length > 0;
    if (profiles.some(profile => profile?.name === previous)) profileSelect.value = previous;
    else if (previous && launcher.open) missingProfile = previous;
    if (missingProfile) requireChoice(profileSelect, 'Choose a profile');
    renderProfileFields();
    if (launcher.open && !focused.getClientRects().length) {
      const folder = selectedProfile()?.anyFolder ? folderPath : folderSelect;
      (missingFolder ? folder : profileSelect).focus();
    }
  }

  let profileRequest = 0;
  async function loadProfiles() {
    const request = ++profileRequest;
    let body;
    try {
      const response = await fetch('/dashboard/profiles', { headers: { 'x-shellpuppet-csrf': proof } });
      if (response.ok) body = await response.json();
    } catch { /* Keep the last good catalogue and report the failure below. */ }
    if (request !== profileRequest) return;
    if (!Array.isArray(body?.profiles)) {
      showError('The profile list could not be loaded.', 'catalogue');
      return;
    }
    showError('', 'catalogue');
    profiles = body.profiles;
    const problems = Array.isArray(body.problems) ? body.problems.filter((line) => typeof line === 'string') : [];
    profileProblems.textContent = problems.join(' ');
    profileProblems.hidden = problems.length === 0;
    document.getElementById('launcher-problems').hidden = profileProblems.hidden;
    renderProfiles();
  }

  function startSelected(recentFolder, panel) {
    const profile = selectedProfile();
    if (profile === null) return;
    if (recentFolder !== undefined) {
      folderFilter.value = '';
      renderFolders();
      folderSelect.value = recentFolder;
      folderChosen();
      folderSelect.focus();
    }
    const body = { profile: profile.name };
    if (parentSelect.value) body.parent = parentSelect.value;
    if (sessionName.value !== profile.name) body.name = sessionName.value;
    if (profile.canResume && resumeId.value) body.resumeId = resumeId.value;
    if (profile.folderRequired) {
      if (profile.anyFolder) {
        if (folderPath.value === '') { panel.refuse('Choose a folder.'); return; }
        const rootChoice = profile.rootFolders?.find((item) => item.path === folderPath.value);
        if (rootChoice) { body.folder = rootChoice.name; body.rootIndex = rootChoice.rootIndex; }
        else body.folderPath = folderPath.value;
      } else {
        const option = folderSelect.selectedOptions[0];
        if (!option || !option.value) { panel.refuse('Choose a folder.'); return; }
        body.folder = option.dataset.name;
        if (option.dataset.rootIndex !== undefined) body.rootIndex = Number(option.dataset.rootIndex);
      }
    }
    return postLaunch(body, panel);
  }

  async function browseForFolder() {
    const profile = selectedProfile();
    if (!profile?.anyFolder) return;
    browseFolder.disabled = true;
    showError('', 'picker');
    try {
      const response = await fetch('/dashboard/folder-picker', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shellpuppet-csrf': proof },
        body: JSON.stringify({ profile: profile.name }),
      });
      if (response.status === 204) return;
      const payload = await response.json();
      if (!response.ok) { showError(payload.error || 'The folder picker failed.', 'picker'); return; }
      if (typeof payload.path === 'string' && selectedProfile()?.name === profile.name && selectedProfile().anyFolder) {
        folderPath.value = payload.path;
        folderChosen();
      }
    } catch { showError('The folder picker failed.', 'picker'); }
    finally {
      browseFolder.disabled = false;
      if (launcher.open && document.activeElement === document.body) folderPath.focus();
    }
  }

  function restartSession(id) {
    const body = launchBody(launches[id]);
    if (body === null) return;
    void postLaunch(body);
  }

  function dismiss(id) {
    personGesture({ type: 'window-dismiss', session: id });
    dismissed.add(id);
    dropLaunch(id);
    const item = panes.get(id);
    if (item) { deactivate(item); item.card.remove(); panes.delete(id); }
    order = order.filter((entry) => entry !== id);
    pins = pins.filter((entry) => entry !== id);
    if (focusId === id) focusId = null;
    if (enlarged === id) enlarged = null;
    persist();
    arrange('dismiss');
    updateAttention();
  }

  function onWindowMessage(event) {
    const data = event.data;
    if (typeof data !== 'object' || data === null || data.token === windowToken) return;
    if (data.type === 'preferences' && typeof data.autoFit === 'boolean' &&
        (data.fontSize === null || (Number.isInteger(data.fontSize) && data.fontSize >= 8 && data.fontSize <= 32))) {
      autoFit = data.autoFit;
      if (!autoFit) for (const item of panes.values()) item.client?.withdrawAutoFit();
      else for (const item of panes.values()) item.client?.resumeAutoFit();
      setFontSize(data.fontSize, false);
    }
  }

  for (const name of ['auto', 'grid', 'focus']) {
    document.getElementById(name).addEventListener('click', () => {
      assignmentSettleUntil = 0;
      assignmentSettleStartedAt = 0;
      if (name === 'focus') focusId = selected;
      if (name === 'auto' || name === 'grid') resetTracks();
      mode = name; enlarged = null; persist(); arrange('mode');
      if (name === 'focus' && autoFit) {
        const primary = pins.find((id) => shown().some((item) => item.id === id)) || focusId;
        if (panes.get(primary)?.client?.isTemporaryGeometry()) {
          window.requestAnimationFrame(() => panes.get(primary)?.client?.autoFitGrid(80, 24, true));
        }
      }
      if (name === 'focus' && !autoFit) {
        const items = shown();
        const primary = pins.find((id) => items.some((item) => item.id === id)) || focusId;
        window.requestAnimationFrame(() => panes.get(primary)?.client?.fitGrid());
      }
    });
  }
  strip.addEventListener('scroll', syncVisibility);
  function acceptsPaneMove(transfer) {
    return transfer?.types.includes('application/x-shellpuppet-pane') &&
      ['move', 'copyMove', 'linkMove', 'all', 'uninitialized'].includes(transfer.effectAllowed);
  }
  document.addEventListener('dragover', (event) => {
    if (!acceptsPaneMove(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  document.addEventListener('drop', (event) => {
    if (!acceptsPaneMove(event.dataTransfer)) return;
    event.preventDefault();
    let drag;
    try { drag = JSON.parse(event.dataTransfer.getData('application/x-shellpuppet-pane')); }
    catch { return; }
    if (typeof drag?.id !== 'string' || typeof drag?.source !== 'string') return;
    const pane = event.target.closest?.('.pane');
    let before = pane?.dataset.session;
    if (pane && before) {
      const box = pane.getBoundingClientRect();
      const after = root.dataset.layout === 'focus'
        ? event.clientY > box.top + box.height / 2
        : event.clientX > box.left + box.width / 2;
      if (after) before = shown()[shown().findIndex((item) => item.id === before) + 1]?.id;
    }
    personMove(drag.id, drag.source, ownPair(), before);
  });
  document.getElementById('auto-fit').addEventListener('click', () => {
    assignmentSettleUntil = 0;
    assignmentSettleStartedAt = 0;
    autoFit = !autoFit;
    if (!autoFit) for (const item of panes.values()) item.client?.withdrawAutoFit();
    else for (const item of panes.values()) item.client?.resumeAutoFit();
    renderPreferences(); persist(); scheduleAutoFit(shown(), 'toggle'); broadcastPreferences();
  });
  document.getElementById('designated-window').addEventListener('click', () => {
    if (feed?.readyState === WebSocket.OPEN) {
      const toggle = document.getElementById('designated-window');
      toggle.setAttribute('aria-pressed', 'true');
      toggle.classList.add('active');
      personGesture({ type: 'window-designate' }, true);
    }
  });
  document.getElementById('new-window').addEventListener('click', () => { openScreen(); });
  document.getElementById('dismiss-recovery').addEventListener('click', () => {
    if (feed?.readyState !== WebSocket.OPEN) return;
    // Six UUID/session pairs fit the 1024-byte control frame even at maximum length.
    for (let i = 0; i < recoveryKeys.length; i += 6) {
      feed.send(JSON.stringify({ type: 'window-dismiss-recovery', slots: recoveryKeys.slice(i, i + 6) }));
    }
  });
  window.addEventListener('focus', (event) => {
    if (!event.isTrusted) return;
    lastFocusedAt = window.performance.timeOrigin + event.timeStamp;
    if (feed?.readyState === WebSocket.OPEN) feed.send(JSON.stringify({ type: 'window-focus', focusedAt: lastFocusedAt }));
    reportPlacement();
  });
  document.getElementById('text-smaller').addEventListener('click', () => setFontSize(Math.max(8, (fontSize ?? 13) - 1)));
  document.getElementById('text-auto').addEventListener('click', () => setFontSize(null));
  document.getElementById('text-larger').addEventListener('click', () => setFontSize(Math.min(32, (fontSize ?? 13) + 1)));
  document.getElementById('error-close').addEventListener('click', closeError);
  messagesToggle.addEventListener('click', () => {
    if (messagesView.hidden) openMessages(); else closeMessages();
  });
  messagesHistory.addEventListener('click', () => { setMessageMode('history'); });
  messagesUnreadAge.addEventListener('click', () => { setMessageMode('unread'); });
  messagesFilter.addEventListener('change', () => {
    messageFilter = messagesFilter.value;
    messageSelection = null;
    renderMessages();
  });
  document.getElementById('shortcut').addEventListener('click', () => {
    choosingPrefix = true;
    document.getElementById('shortcut').textContent = 'Press Ctrl+Shift and a letter';
  });
  attentionCount.addEventListener('click', () => {
    const waiting = shown().find((item) => attention(item) && item.id !== selected) || shown().find(attention);
    if (waiting) select(waiting.id);
  });
  profileSelect.addEventListener('change', () => { missingProfile = ''; renderProfileFields(); });
  folderSelect.addEventListener('change', folderChosen);
  folderPath.addEventListener('input', folderChosen);
  folderFilter.addEventListener('input', renderFolders);
  browseFolder.addEventListener('click', () => { void browseForFolder(); });
  if (channel !== null) channel.onmessage = onWindowMessage;
  document.addEventListener('visibilitychange', () => {
    watchPlacement();
    reportPlacement();
  });
  window.addEventListener('resize', () => {
    watchPlacement();
    clearTimeout(placementResizeTimer);
    placementResizeTimer = setTimeout(reportPlacement, 120);
    if (root.clientWidth - 12 !== lastArrangedWidth || root.clientHeight - 12 !== lastArrangedHeight)
      arrange('window resize');
  });
  window.addEventListener('beforeunload', () => {
    endActiveDivider?.();
    clearTimeout(retry);
    clearTimeout(messageTimer);
    clearTimeout(ageRefreshTimer);
    clearTimeout(autoFitTimer);
    clearInterval(placementTimer);
    clearTimeout(placementResizeTimer);
    window.cancelAnimationFrame(fontFitFrame);
    feed?.close();
    for (const item of panes.values()) deactivate(item);
  });
  window.addEventListener('pagehide', () => { endActiveDivider?.(); });
  function cancelCloseForPerson(event) {
    if (pendingCloseCommand === null || !event.isTrusted) return;
    pendingCloseCommand = null;
    if (event.target.closest?.('#layout-recovery-row')) return;
    personGesture({ type: 'window-person' });
  }
  document.addEventListener('pointerdown', cancelCloseForPerson, true);
  document.addEventListener('keydown', cancelCloseForPerson, true);
  document.addEventListener('keydown', (event) => {
    if (launcher.open) return;
    if (event.target.closest?.('.prompt-toggle') && ['Enter', ' ', 'Tab'].includes(event.key)) return;
    if (choosingPrefix) {
      event.preventDefault(); event.stopPropagation();
      choosingPrefix = false;
      if (event.ctrlKey && event.shiftKey && /^[a-z]$/i.test(event.key)) {
        prefix = event.key.toLowerCase();
        persist();
        closeError();
      } else if (event.key === 'Escape') {
        closeVisibleError();
      } else {
        showError('Choose Ctrl+Shift and a letter.');
      }
      showPrefix();
      return;
    }
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === prefix) {
      event.preventDefault(); event.stopPropagation(); navigation = true; return;
    }
    const terminalFocused = document.activeElement?.closest('.pane-term') !== null;
    if (event.key === 'Escape' && !terminalFocused && closeVisibleError()) {
      event.preventDefault(); event.stopPropagation(); return;
    }
    if (event.key === 'Escape' && enlarged && (navigation || !terminalFocused)) {
      event.preventDefault(); event.stopPropagation(); navigation = false;
      panes.get(enlarged)?.enlarge.click();
      return;
    }
    // Terminal mode: the focused pane's terminal receives the key, including Ctrl+\.
    if (!navigation) return;
    // A Ctrl+Shift chord for another letter is not this prefix, so the page
    // leaves it. Every other key while navigation is active is consumed.
    if (event.ctrlKey && event.shiftKey && /^[a-z]$/i.test(event.key) && event.key.toLowerCase() !== prefix) return;
    event.preventDefault(); event.stopPropagation();
    const key = event.key.toLowerCase();
    const list = shown();
    const index = list.findIndex((p) => p.id === selected);
    if (key === 'enter' || key === 'escape') { navigation = false; if (key === 'enter') select(selected, true); }
    else if (list.length === 0) return;
    else if (key === 'arrowright' || key === 'arrowdown') select(list[(index + 1) % list.length]?.id);
    else if (key === 'arrowleft' || key === 'arrowup') select(list[(index - 1 + list.length) % list.length]?.id);
    else if (/^[1-9]$/.test(key)) select(list[Number(key) - 1]?.id);
    else if (key === 'j') select(list.find((p) => attention(p) && p.id !== selected)?.id || list.find(attention)?.id);
    else if (key === 'p') panes.get(selected)?.pin.click();
    else if (key === 'f') panes.get(selected)?.fit.click();
    else if (key === 'm') panes.get(selected)?.enlarge.click();
    else if (key === '?') document.getElementById('help').hidden = !document.getElementById('help').hidden;
  }, true);
  showPrefix();
  renderPreferences();
  renderShareCount();
  if (proof) connect();
  else showError('Start ShellPuppet from its shortcut or with shellpuppet desktop');
  window.__shellpuppetDashboardStarted = true;
})();
