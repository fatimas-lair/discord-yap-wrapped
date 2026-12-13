/* =============================================================
   discord wrapped: page logic
   Sections:
     1. Settings          6. Loading messages
     2. Helpers           7. Filters
     3. App state         8. Drawing the page
     4. Reading files     9. Voice and calls
     5. Parsing          10. Button and click handlers
   ============================================================= */


// =============================================================
// 1. SETTINGS (EDIT ME: try changing these numbers)
// =============================================================

const TOP_COUNT = 5;         // how many servers / people each list shows
const EMOJI_COUNT = 6;       // how many emoji to show
const MESSAGE_ROWS = 50;    // rows in the "Browse messages" table
const CALL_ROWS = 50;       // rows in the call log
const MAX_CALL_HOURS = 24;   // skip "calls" longer than this (usually broken data)


// =============================================================
// 2. HELPERS: small functions used all over the file
// =============================================================

// Shortcut for finding one element on the page, like $('#status')
function $(selector) {
  return document.querySelector(selector);
}

// Makes text safe to put inside HTML (so a name like "<b>" can't break the page)
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

// 12345 -> "12,345"
function formatNumber(n) {
  return Number(n).toLocaleString();
}

// Adds to a running count stored in a Map (like a tally sheet)
function addCount(map, key, amount = 1) {
  map.set(key, (map.get(key) || 0) + amount);
}

// The biggest entries of a Map, sorted high to low
function topEntries(map, count) {
  return [...map].sort((a, b) => b[1] - a[1]).slice(0, count);
}

// Turns a date into a whole number (one per calendar day), for counting days
function dayNumber(date) {
  const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round(midnight / 86400000);
}

// 0 -> "12 AM", 13 -> "1 PM"
function hourLabel(hour) {
  return `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;
}

// Keys look like "server|My Server" or "dm|alex". This returns the part after "|".
function nameFromKey(key) {
  return key.slice(key.indexOf('|') + 1);
}

function wait() {
  return new Promise(resolve => setTimeout(resolve));
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_LETTERS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
const TYPE_LABELS = { server: 'Servers only', dm: 'DMs only', group: 'Group chats only' };
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// Matches Discord custom emoji like <:name:123> and regular emoji like 😂
const EMOJI_PATTERN = /<a?:(\w+):\d+>|\p{Extended_Pictographic}/gu;


// =============================================================
// 3. APP STATE: everything the page remembers after loading
// =============================================================

let packageFiles = null;   // Map of "path/in/package" -> file reader
let channels = new Map();  // channel id -> { kind, name, server, key }
let serverNames = {};      // server id -> server name
let messages = [];         // every message: { date, channel, text }
let years = [];            // years that have messages
let selectedYear = null;
let calls = null;          // voice sessions, after a scan

const filters = {
  type: 'all',   // 'all', 'server', 'dm' or 'group'
  who: '',       // a key like "server|My Server", or '' for everyone
  month: -1,     // 0-11, or -1 for all months
  hour: -1,      // 0-23, or -1 for all hours
  search: ''
};


// =============================================================
// 4. READING FILES: zip, chosen folder, or dropped folder
// =============================================================

// Every source gets turned into the same shape: [path, { size, text(), stream() }]
function wrapFile(file) {
  return {
    size: file.size,
    text: () => file.text(),
    stream: () => file.stream()
  };
}

async function readZip(file) {
  if (!window.zip) {
    throw new Error('The zip reader could not load. Unzip the file and use "Choose unzipped folder" instead.');
  }
  zip.configure({ useWebWorkers: false });
  const reader = new zip.ZipReader(new zip.BlobReader(file));
  const entries = await reader.getEntries();

  return entries
    .filter(entry => !entry.directory)
    .map(entry => [entry.filename, {
      size: entry.uncompressedSize,
      text: () => entry.getData(new zip.TextWriter()),
      stream: () => {
        const pipe = new TransformStream();
        entry.getData(pipe.writable).catch(() => {});
        return pipe.readable;
      }
    }]);
}

// Goes through a dragged-in folder and collects every file inside it
async function readDroppedFolder(entry, path, results) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    results.push([path + file.name, wrapFile(file)]);
    return;
  }
  const folderReader = entry.createReader();
  let batch;
  do {
    batch = await new Promise((resolve, reject) => folderReader.readEntries(resolve, reject));
    for (const child of batch) {
      await readDroppedFolder(child, path + entry.name + '/', results);
    }
  } while (batch.length);
}

// Lowercases every path and strips any outer folder, so "package/Messages/index.json"
// and "Messages/index.json" both become "messages/index.json"
function normalizePaths(fileList) {
  const all = new Map();
  for (const [path, file] of fileList) {
    all.set(path.replace(/\\/g, '/').toLowerCase(), file);
  }
  const indexPath = [...all.keys()].find(path => path.endsWith('messages/index.json'));
  if (!indexPath) return null;

  const prefix = indexPath.slice(0, indexPath.length - 'messages/index.json'.length);
  const cleaned = new Map();
  for (const [path, file] of all) {
    if (path.startsWith(prefix)) cleaned.set(path.slice(prefix.length), file);
  }
  return cleaned;
}


// =============================================================
// 5. PARSING: timestamps, CSV files, channel names
// =============================================================

// Discord times have no time zone, but they're in UTC. This makes the browser read them that way.
function parseTimestamp(value) {
  if (value == null) return NaN;
  let text = String(value).trim()
    .replace(/^"+|"+$/g, '')          // remove stray quote marks
    .replace(' ', 'T')                // "2023-05-15 03:48" -> "2023-05-15T03:48"
    .replace(/(\.\d{3})\d+/, '$1');   // trim extra decimal places
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?(\.\d+)?$/.test(text)) text += 'Z';
  return Date.parse(text);
}

// Older exports store messages as CSV. This reads CSV text into objects.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') inQuotes = false;
      else field += char;
    } else if (char === '"') inQuotes = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (char !== '\r') field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }

  const headers = (rows.shift() || []).map(h => h.trim());
  return rows.map(r => Object.fromEntries(headers.map((h, i) => [h, r[i]])));
}

// Works out whether a channel is a DM, a group chat, or a server channel
function describeChannel(id, indexName, info) {
  const name = indexName || info.name || '';
  const type = info.type;

  if (type === 1 || type === 'DM' || name.startsWith('Direct Message with ')) {
    const person = name.replace(/^Direct Message with /, '').replace(/#0$/, '');
    return { id, kind: 'dm', name: person || 'Unknown user' };
  }
  if (type === 3 || type === 'GROUP_DM') {
    return { id, kind: 'group', name: name || 'Group chat' };
  }

  // Server channels look like "general, My Server" (or "general in My Server")
  let server = info.guild?.name;
  let channelName = info.name;
  if (!server && name) {
    const match = name.match(/^(.*?)(?:, | in )(.+)$/);
    if (match) { channelName = channelName || match[1]; server = match[2]; }
  }
  if (!server) return { id, kind: 'group', name: name || 'Unnamed chat' };
  return { id, kind: 'server', name: channelName || name, server };
}

function channelKey(channel) {
  return channel.kind === 'server' ? `server|${channel.server}` : `${channel.kind}|${channel.name}`;
}

function channelLabel(channel) {
  if (channel.kind === 'server') return `${channel.name} · ${channel.server}`;
  if (channel.kind === 'dm') return `DM with ${channel.name}`;
  return channel.name;
}


// =============================================================
// 6. LOADING MESSAGES
// =============================================================

function setStatus(text, isError = false) {
  const status = $('#status');
  status.textContent = text;
  status.classList.toggle('error', isError);
}

async function loadPackage(fileList) {
  setStatus('Reading your package…');
  packageFiles = normalizePaths(fileList);
  if (!packageFiles) {
    setStatus("Couldn't find Messages/index.json. Make sure this is your Discord data package and Messages was included.", true);
    return;
  }

  try {
    const index = JSON.parse(await packageFiles.get('messages/index.json').text());
    serverNames = packageFiles.has('servers/index.json')
      ? JSON.parse(await packageFiles.get('servers/index.json').text())
      : {};

    // One messages file per channel folder, e.g. messages/c123456/messages.json
    const messageFiles = [...packageFiles.keys()]
      .filter(path => /^messages\/c?\d+\/messages\.(json|csv)$/.test(path));

    messages = [];
    channels = new Map();

    for (let i = 0; i < messageFiles.length; i++) {
      const path = messageFiles[i];
      const folder = path.split('/')[1];
      const id = folder.replace(/^c/, '');

      let info = {};
      const infoPath = `messages/${folder}/channel.json`;
      if (packageFiles.has(infoPath)) {
        try { info = JSON.parse(await packageFiles.get(infoPath).text()); } catch (e) {}
      }

      const channel = describeChannel(id, index[id], info);
      channel.key = channelKey(channel);
      channels.set(id, channel);

      const raw = await packageFiles.get(path).text();
      const rows = path.endsWith('.json') ? JSON.parse(raw) : parseCsv(raw);
      for (const row of rows) {
        const time = parseTimestamp(row.Timestamp ?? row.timestamp);
        if (!isNaN(time)) {
          messages.push({ date: new Date(time), channel, text: String(row.Contents ?? row.contents ?? '') });
        }
      }

      if (i % 20 === 19) {
        setStatus(`Reading channels… ${i + 1} of ${messageFiles.length}`);
        await wait();   // lets the page update while it works
      }
    }
  } catch (error) {
    setStatus('Something went wrong reading the package: ' + error.message, true);
    return;
  }

  if (!messages.length) {
    setStatus('No messages were found in this package.', true);
    return;
  }

  years = [...new Set(messages.map(m => m.date.getFullYear()))].sort((a, b) => a - b);
  selectedYear = years[years.length - 1];
  calls = null;
  resetFilters();
  resetVoiceSection();

  setStatus(`Loaded ${formatNumber(messages.length)} messages from ${formatNumber(channels.size)} channels.`);
  $('#timezone').textContent = TIME_ZONE;
  $('#results').classList.remove('hidden');
  drawYearButtons();
  updateEverything();
  $('#results').scrollIntoView({ behavior: 'smooth' });
}


// =============================================================
// 7. FILTERS
// =============================================================

function resetFilters() {
  Object.assign(filters, { type: 'all', who: '', month: -1, hour: -1, search: '' });
}

// Runs after any filter changes: refresh the dropdown, the chips, then redraw
function updateEverything() {
  fillPersonSelect();
  syncFilterControls();
  drawPage();
}

function drawYearButtons() {
  const counts = new Map();
  for (const m of messages) addCount(counts, m.date.getFullYear());

  $('#year-buttons').innerHTML = years.map(year => `
    <button class="pill" data-year="${year}" aria-pressed="${year === selectedYear}">
      ${year}<small>${formatNumber(counts.get(year))} msgs</small>
    </button>`).join('');
}

// Fills the "Server or person" dropdown with what's in the selected year
function fillPersonSelect() {
  const counts = new Map();
  for (const m of messages) {
    if (m.date.getFullYear() !== selectedYear) continue;
    if (filters.type !== 'all' && m.channel.kind !== filters.type) continue;
    addCount(counts, m.channel.key);
  }
  if (filters.who && !counts.has(filters.who)) filters.who = '';

  const prefix = { server: 'Server: ', dm: 'DM: ', group: 'Group: ' };
  const options = topEntries(counts, 1000).map(([key, count]) => {
    const kind = key.slice(0, key.indexOf('|'));
    const label = (filters.type === 'all' ? prefix[kind] : '') + nameFromKey(key);
    return `<option value="${escapeHtml(key)}">${escapeHtml(label)} (${formatNumber(count)})</option>`;
  });

  $('#person-select').innerHTML = '<option value="">All</option>' + options.join('');
  $('#person-select').value = filters.who;
}

// Makes the buttons, dropdowns and chips match the current filters
function syncFilterControls() {
  document.querySelectorAll('#type-buttons button').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.type === filters.type));
  });
  $('#month-select').value = String(filters.month);
  if ($('#search-input').value !== filters.search) $('#search-input').value = filters.search;

  const chips = [];
  if (filters.type !== 'all') chips.push(['type', TYPE_LABELS[filters.type]]);
  if (filters.who) chips.push(['who', nameFromKey(filters.who)]);
  if (filters.month >= 0) chips.push(['month', MONTH_NAMES[filters.month]]);
  if (filters.hour >= 0) chips.push(['hour', `${hourLabel(filters.hour)} hour`]);
  if (filters.search.trim()) chips.push(['search', `“${filters.search.trim()}”`]);

  let html = chips.map(([name, label]) => `
    <button class="filter-chip" data-clear="${name}" aria-label="Remove filter: ${escapeHtml(label)}">
      ${escapeHtml(label)}<span class="x" aria-hidden="true">×</span>
    </button>`).join('');
  if (chips.length > 1) html += '<button class="filter-chip clear-all" data-clear="all">Clear all</button>';
  $('#active-filters').innerHTML = html;
}

// Picks a server or person (used when you click a name in a list)
function pickWho(key) {
  filters.who = key;
  if (filters.type !== 'all' && !key.startsWith(filters.type + '|')) filters.type = 'all';
  updateEverything();
  $('.filters').scrollIntoView({ behavior: 'smooth', block: 'start' });
}


// =============================================================
// 8. DRAWING THE PAGE
// =============================================================

// A card with one big number
function statCard(label, value, note = '') {
  return `
    <div class="card">
      <div class="card-label">${escapeHtml(label)}</div>
      <div class="big-number">${escapeHtml(value)}</div>
      ${note ? `<div class="card-note">${escapeHtml(note)}</div>` : ''}
    </div>`;
}

// A wide card with a ranked list. clickable = true makes each row a filter button.
function listCard(label, entries, unit, clickable = true) {
  if (!entries.length) {
    return `<div class="card card-wide"><div class="card-label">${escapeHtml(label)}</div>
            <p class="muted">Nothing here for these filters.</p></div>`;
  }
  const biggest = entries[0][1] || 1;

  const rows = entries.map(([key, value]) => {
    const name = clickable ? nameFromKey(key) : key;
    const inside = `
      <span class="ranked-name">${escapeHtml(name)}</span>
      <span class="ranked-count">${formatNumber(value)}${escapeHtml(unit)}</span>
      <span class="ranked-bar"><span style="width:${(value / biggest * 100).toFixed(1)}%"></span></span>`;
    return clickable
      ? `<li><button class="ranked-item" data-who="${escapeHtml(key)}" title="Filter to ${escapeHtml(name)}">${inside}</button></li>`
      : `<li><div class="ranked-item">${inside}</div></li>`;
  });

  return `<div class="card card-wide"><div class="card-label">${escapeHtml(label)}</div>
          <ol class="ranked-list">${rows.join('')}</ol></div>`;
}

// Draws a bar chart made of buttons. selected = index of the chosen bar, or -1.
function drawBarChart(element, values, shortLabels, longLabels, selected) {
  const biggest = Math.max(1, ...values);
  element.classList.toggle('has-selection', selected >= 0);

  element.innerHTML = values.map((value, i) => `
    <button class="bar${i === selected ? ' selected' : ''}" data-index="${i}"
            aria-pressed="${i === selected}" aria-label="${escapeHtml(longLabels[i])}: ${formatNumber(value)} messages"
            title="${escapeHtml(longLabels[i])}: ${formatNumber(value)}">
      <span class="bar-fill" style="height:${(value / biggest * 100).toFixed(1)}%"></span>
      ${shortLabels[i] ? `<span class="bar-label">${escapeHtml(shortLabels[i])}</span>` : ''}
    </button>`).join('');
}

// Wraps search matches in <mark> so they show highlighted
function highlight(text, search) {
  const short = text.length > 320 ? text.slice(0, 320) + '…' : text;
  const safe = escapeHtml(short);
  if (!search) return safe;
  const pattern = escapeHtml(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return safe.replace(new RegExp(pattern, 'gi'), match => `<mark>${match}</mark>`);
}

function drawPage() {
  const search = filters.search.trim().toLowerCase();

  // Step 1: messages matching year, type, person and search
  const base = messages.filter(m =>
    m.date.getFullYear() === selectedYear &&
    (filters.type === 'all' || m.channel.kind === filters.type) &&
    (!filters.who || m.channel.key === filters.who) &&
    (!search || m.text.toLowerCase().includes(search)));

  // Step 2: the charts and the final list. The month chart ignores the month filter
  // (so you can still see every month), and the hour chart ignores the hour filter.
  const inMonth = m => filters.month < 0 || m.date.getMonth() === filters.month;
  const inHour = m => filters.hour < 0 || m.date.getHours() === filters.hour;
  const byMonth = Array(12).fill(0);
  const byHourChart = Array(24).fill(0);
  const shown = [];

  for (const m of base) {
    if (inHour(m)) byMonth[m.date.getMonth()]++;
    if (inMonth(m)) byHourChart[m.date.getHours()]++;
    if (inMonth(m) && inHour(m)) shown.push(m);
  }

  $('#results-title').textContent = `Your ${filters.month >= 0 ? MONTH_NAMES[filters.month] + ' ' : ''}${selectedYear}`;
  drawBarChart($('#month-chart'), byMonth, MONTH_LETTERS, MONTH_NAMES, filters.month);
  drawBarChart($('#hour-chart'), byHourChart,
    byHourChart.map((_, h) => h % 6 === 0 ? hourLabel(h).replace(' ', '') : ''),
    byHourChart.map((_, h) => hourLabel(h)),
    filters.hour);

  drawMessagesTable(shown, search);
  drawVoice();
  drawStatCards(shown);
}

function drawStatCards(shown) {
  if (!shown.length) {
    $('#stat-cards').innerHTML = `<div class="card empty-card">
      <div class="card-label">No messages match these filters.</div>
      <p class="muted">Try removing a filter above.</p></div>`;
    return;
  }

  // Tally everything in one pass
  const days = new Map(), hours = Array(24).fill(0);
  const servers = new Map(), people = new Map(), groups = new Map(), channelCounts = new Map(), emoji = new Map();

  for (const m of shown) {
    addCount(days, dayNumber(m.date));
    hours[m.date.getHours()]++;
    if (m.channel.kind === 'server') { addCount(servers, m.channel.key); addCount(channelCounts, m.channel.name); }
    else if (m.channel.kind === 'dm') addCount(people, m.channel.key);
    else addCount(groups, m.channel.key);
    for (const match of m.text.matchAll(EMOJI_PATTERN)) {
      addCount(emoji, match[1] ? `:${match[1]}:` : match[0]);
    }
  }

  // Longest run of days in a row
  const dayList = [...days.keys()].sort((a, b) => a - b);
  let longestStreak = 0, streak = 0;
  dayList.forEach((day, i) => {
    streak = (i > 0 && day === dayList[i - 1] + 1) ? streak + 1 : 1;
    longestStreak = Math.max(longestStreak, streak);
  });

  const [busiestDay, busiestCount] = topEntries(days, 1)[0];
  const busiestLabel = new Date(busiestDay * 86400000)
    .toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const peakHour = hours.indexOf(Math.max(...hours));

  // How many days the selected period covers (stops at today)
  const today = new Date();
  const start = filters.month >= 0 ? new Date(selectedYear, filters.month, 1) : new Date(selectedYear, 0, 1);
  let end = filters.month >= 0 ? new Date(selectedYear, filters.month + 1, 0) : new Date(selectedYear, 11, 31);
  if (end > today) end = today;
  const totalDays = Math.max(1, Math.round((end - start) / 86400000) + 1);

  // EDIT ME: add, remove or reorder cards here
  let html =
    statCard('Messages sent', formatNumber(shown.length), `About ${formatNumber(Math.round(shown.length / totalDays * 10) / 10)} a day`) +
    statCard('Days active', formatNumber(days.size), `out of ${formatNumber(totalDays)}`) +
    statCard('Longest streak', `${formatNumber(longestStreak)} day${longestStreak === 1 ? '' : 's'}`, 'in a row with at least one message') +
    statCard('Peak hour', hourLabel(peakHour), `${formatNumber(hours[peakHour])} messages in that hour`) +
    statCard('Busiest day', busiestLabel, `${formatNumber(busiestCount)} messages`);

  if (filters.who) {
    const yearTotal = messages.filter(m => m.date.getFullYear() === selectedYear).length;
    html += statCard('Share of your year', `${Math.round(shown.length / Math.max(1, yearTotal) * 100)}%`, 'of all messages you sent this year');
  } else {
    html += statCard('Servers', formatNumber(servers.size), 'you posted in');
  }

  if (filters.who.startsWith('server|')) {
    html += listCard(`Top channels in ${nameFromKey(filters.who)}`, topEntries(channelCounts, TOP_COUNT + 1), ' msgs', false);
  } else if (!filters.who) {
    if (filters.type === 'all' || filters.type === 'server') html += listCard('Top servers', topEntries(servers, TOP_COUNT), ' msgs');
    if (filters.type === 'all' || filters.type === 'dm') html += listCard('Most messaged (one-on-one DMs)', topEntries(people, TOP_COUNT), ' msgs');
    if (filters.type === 'all' || filters.type === 'group') html += listCard('Top group chats', topEntries(groups, TOP_COUNT), ' msgs');
  }

  const topEmoji = topEntries(emoji, EMOJI_COUNT);
  html += `<div class="card card-wide"><div class="card-label">Top emoji</div>` +
    (topEmoji.length
      ? `<div class="emoji-row">${topEmoji.map(([e, count]) =>
          `<span><span class="${e.startsWith(':') ? 'custom-emoji' : ''}">${escapeHtml(e)}</span><small>${formatNumber(count)}</small></span>`).join('')}</div>`
      : '<p class="muted">No emoji for these filters.</p>') +
    `</div>`;

  $('#stat-cards').innerHTML = html;
}

function drawMessagesTable(shown, search) {
  const newest = [...shown].sort((a, b) => b.date - a.date).slice(0, MESSAGE_ROWS);
  $('#messages-note').textContent = shown.length
    ? `Showing the ${formatNumber(newest.length)} most recent of ${formatNumber(shown.length)} messages that match your filters.`
    : 'No messages match your filters.';

  const timeFormat = { hour: 'numeric', minute: '2-digit' };
  $('#messages-rows').innerHTML = newest.map(m => `
    <tr>
      <td data-label="Date" class="no-wrap">${escapeHtml(m.date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))}</td>
      <td data-label="Time" class="no-wrap">${escapeHtml(m.date.toLocaleTimeString([], timeFormat))}</td>
      <td data-label="Where">${escapeHtml(channelLabel(m.channel))}</td>
      <td data-label="Message" class="message-text">${m.text ? highlight(m.text, search) : '<span class="muted">(attachment or empty)</span>'}</td>
    </tr>`).join('');
}


// =============================================================
// 9. VOICE AND CALLS
// =============================================================

function resetVoiceSection() {
  $('#voice-results').classList.add('hidden');
  $('#scan-progress').classList.add('hidden');
  $('#scan-message').textContent = '';
  $('#scan-button').disabled = false;
}

// Reads the Activity logs line by line, keeping only voice join/leave events
async function scanVoice() {
  const logFiles = [...packageFiles].filter(([path]) => path.startsWith('activity/') && path.endsWith('.json'));
  const message = $('#scan-message');

  if (!logFiles.length) {
    message.textContent = "This package has no Activity logs, so there's no voice data. Request your data again with Activity included.";
    return;
  }

  $('#scan-button').disabled = true;
  $('#scan-progress').classList.remove('hidden');
  const fill = $('#scan-progress .progress-fill');

  const totalBytes = logFiles.reduce((sum, [, file]) => sum + (file.size || 0), 0) || 1;
  let bytesRead = 0, lastUpdate = 0;
  const events = [], seen = new Set();

  function checkLine(line) {
    if (!line.includes('voice_channel')) return;   // quick check skips most lines
    let event;
    try { event = JSON.parse(line); } catch (e) { return; }

    const type = event.event_type;
    if (type !== 'join_voice_channel' && type !== 'leave_voice_channel') return;

    const time = parseTimestamp(event.timestamp ?? event.client_send_timestamp);
    if (isNaN(time)) return;

    const channelId = String(event.channel_id ?? '');
    const id = type + time + channelId;   // the same event can appear in two files
    if (seen.has(id)) return;
    seen.add(id);

    events.push({ joined: type === 'join_voice_channel', time, channelId, serverId: event.guild_id ? String(event.guild_id) : '' });
  }

  try {
    for (const [, file] of logFiles) {
      const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
      let leftover = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytesRead += value.length;
        const lines = (leftover + value).split('\n');
        leftover = lines.pop();
        lines.forEach(checkLine);

        const now = performance.now();
        if (now - lastUpdate > 200) {
          lastUpdate = now;
          const percent = Math.min(99, bytesRead / totalBytes * 100);
          fill.style.width = percent + '%';
          message.textContent = `Scanning activity logs… ${percent.toFixed(0)}% (${(bytesRead / 1e9).toFixed(2)} of ${(totalBytes / 1e9).toFixed(2)} GB)`;
        }
      }
      if (leftover) checkLine(leftover);
    }
  } catch (error) {
    message.textContent = 'The scan stopped: ' + error.message;
    $('#scan-button').disabled = false;
    return;
  }

  fill.style.width = '100%';
  calls = pairIntoCalls(events);

  if (!calls.length) {
    message.textContent = 'No voice join and leave events were found. Your export may not include them.';
    return;
  }
  message.textContent = `Found ${formatNumber(calls.length)} voice sessions across all years.`;
  $('#voice-results').classList.remove('hidden');
  drawVoice();
}

// Pairs each "joined" with the next "left" to make one session
function pairIntoCalls(events) {
  events.sort((a, b) => a.time - b.time);
  const sessions = [];
  let joinEvent = null;

  for (const event of events) {
    if (event.joined) { joinEvent = event; continue; }
    if (!joinEvent) continue;

    const minutes = (event.time - joinEvent.time) / 60000;
    if (minutes > 0 && minutes < MAX_CALL_HOURS * 60) {
      const channel = channels.get(joinEvent.channelId);
      const base = { start: new Date(joinEvent.time), end: new Date(event.time), minutes };

      if (joinEvent.serverId) {
        const where = serverNames[joinEvent.serverId] || channel?.server || 'Unknown server';
        sessions.push({ ...base, type: 'Server VC', where, detail: channel?.name || '', key: `server|${where}` });
      } else {
        const where = channel?.name || 'Unknown chat';
        sessions.push({ ...base, type: 'Call', where, detail: '', key: channel ? channel.key : `dm|${where}` });
      }
    }
    joinEvent = null;
  }
  return sessions;
}

function formatLength(minutes) {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  return `${Math.floor(minutes / 60)} h ${Math.round(minutes % 60)} min`;
}

function drawVoice() {
  if (!calls || !calls.length) return;

  const shown = calls.filter(c =>
    c.start.getFullYear() === selectedYear &&
    (filters.month < 0 || c.start.getMonth() === filters.month) &&
    (filters.hour < 0 || c.start.getHours() === filters.hour) &&
    (filters.type === 'all' || c.key.startsWith(filters.type + '|')) &&
    (!filters.who || c.key === filters.who)
  ).sort((a, b) => b.start - a.start);

  const totalMinutes = shown.reduce((sum, c) => sum + c.minutes, 0);
  const longest = shown.reduce((best, c) => c.minutes > best.minutes ? c : best, { minutes: 0 });
  const callTime = new Map(), serverTime = new Map(), voiceDays = new Set();
  for (const c of shown) {
    addCount(c.type === 'Call' ? callTime : serverTime, c.key, c.minutes / 60);
    voiceDays.add(dayNumber(c.start));
  }
  const roundHours = map => topEntries(map, TOP_COUNT).map(([key, hours]) => [key, Math.round(hours * 10) / 10]);
  const period = `${filters.month >= 0 ? MONTH_NAMES[filters.month] + ' ' : ''}${selectedYear}`;

  let html =
    statCard('Hours in voice', formatNumber(Math.round(totalMinutes / 60 * 10) / 10), `across ${formatNumber(shown.length)} sessions in ${period}`) +
    statCard('Days in voice', formatNumber(voiceDays.size)) +
    statCard('Longest session', longest.minutes ? formatLength(longest.minutes) : 'None',
      longest.where ? `${longest.where}, ${longest.start.toLocaleDateString([], { month: 'short', day: 'numeric' })}` : '');
  if (!filters.who) {
    html += listCard('Most time on calls', roundHours(callTime), ' h') +
            listCard('Most time in server voice', roundHours(serverTime), ' h');
  }
  $('#voice-cards').innerHTML = html;

  const newest = shown.slice(0, CALL_ROWS);
  $('#voice-note').textContent = shown.length
    ? `Showing the ${formatNumber(newest.length)} most recent of ${formatNumber(shown.length)} sessions that match your filters.`
    : 'No voice sessions match your filters.';

  const timeFormat = { hour: 'numeric', minute: '2-digit' };
  $('#voice-rows').innerHTML = newest.map(c => `
    <tr>
      <td data-label="Date" class="no-wrap">${escapeHtml(c.start.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))}</td>
      <td data-label="Joined" class="no-wrap">${escapeHtml(c.start.toLocaleTimeString([], timeFormat))}</td>
      <td data-label="Left" class="no-wrap">${escapeHtml(c.end.toLocaleTimeString([], timeFormat))}</td>
      <td data-label="Length" class="number">${escapeHtml(formatLength(c.minutes))}</td>
      <td data-label="Type"><span class="tag">${escapeHtml(c.type)}</span></td>
      <td data-label="Where">${escapeHtml(c.where)}${c.detail ? ` <span class="muted">· ${escapeHtml(c.detail)}</span>` : ''}</td>
    </tr>`).join('');
}


// =============================================================
// 10. BUTTON AND CLICK HANDLERS
// =============================================================

// Drag and drop
const dropzone = $('#dropzone');

['dragenter', 'dragover'].forEach(name => dropzone.addEventListener(name, event => {
  event.preventDefault();
  dropzone.classList.add('dragging');
}));
['dragleave', 'drop'].forEach(name => dropzone.addEventListener(name, () => {
  dropzone.classList.remove('dragging');
}));

dropzone.addEventListener('drop', async event => {
  event.preventDefault();
  const entries = [...event.dataTransfer.items].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
  const droppedFiles = [...event.dataTransfer.files];

  try {
    setStatus('Opening…');
    if (entries.some(entry => entry.isDirectory)) {
      const results = [];
      for (const entry of entries) await readDroppedFolder(entry, '', results);
      return loadPackage(results);
    }
    const zipFile = droppedFiles.find(file => /\.zip$/i.test(file.name));
    if (zipFile) return loadPackage(await readZip(zipFile));
    setStatus('Drop the .zip file or the unzipped folder.', true);
  } catch (error) {
    setStatus(error.message, true);
  }
});

// "Choose .zip file" and "Choose unzipped folder" buttons
$('#zip-input').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    setStatus('Opening…');
    await loadPackage(await readZip(file));
  } catch (error) {
    setStatus(error.message, true);
  }
});

$('#folder-input').addEventListener('change', event => {
  const chosen = [...event.target.files];
  if (chosen.length) loadPackage(chosen.map(file => [file.webkitRelativePath || file.name, wrapFile(file)]));
});

// Year buttons
$('#year-buttons').addEventListener('click', event => {
  const button = event.target.closest('[data-year]');
  if (!button) return;
  selectedYear = Number(button.dataset.year);
  drawYearButtons();
  updateEverything();
});

// Filter bar
$('#type-buttons').addEventListener('click', event => {
  const button = event.target.closest('[data-type]');
  if (!button) return;
  filters.type = button.dataset.type;
  if (filters.who && filters.type !== 'all' && !filters.who.startsWith(filters.type + '|')) filters.who = '';
  updateEverything();
});

$('#person-select').addEventListener('change', event => {
  filters.who = event.target.value;
  updateEverything();
});

$('#month-select').addEventListener('change', event => {
  filters.month = Number(event.target.value);
  updateEverything();
});

// Waits until you stop typing for a moment before searching
let searchTimer = null;
$('#search-input').addEventListener('input', event => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    filters.search = event.target.value;
    syncFilterControls();
    drawPage();
  }, 250);
});

// Removing a filter chip
$('#active-filters').addEventListener('click', event => {
  const chip = event.target.closest('[data-clear]');
  if (!chip) return;
  const which = chip.dataset.clear;
  if (which === 'all') resetFilters();
  else if (which === 'type') filters.type = 'all';
  else if (which === 'who') filters.who = '';
  else if (which === 'month') filters.month = -1;
  else if (which === 'hour') filters.hour = -1;
  else filters.search = '';
  updateEverything();
});

// Clicking chart bars (click the same bar again to undo)
$('#month-chart').addEventListener('click', event => {
  const bar = event.target.closest('[data-index]');
  if (!bar) return;
  const i = Number(bar.dataset.index);
  filters.month = filters.month === i ? -1 : i;
  updateEverything();
});

$('#hour-chart').addEventListener('click', event => {
  const bar = event.target.closest('[data-index]');
  if (!bar) return;
  const i = Number(bar.dataset.index);
  filters.hour = filters.hour === i ? -1 : i;
  updateEverything();
});

// Clicking a name in any list
['#stat-cards', '#voice-cards'].forEach(selector => {
  $(selector).addEventListener('click', event => {
    const item = event.target.closest('[data-who]');
    if (item) pickWho(item.dataset.who);
  });
});

$('#scan-button').addEventListener('click', scanVoice);
