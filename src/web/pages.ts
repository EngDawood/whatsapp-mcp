/** The pages a person sees while signing in and linking their phone. */
import { REPO, esc, page, xLink } from './ui.js';

export function messagePage(title: string, text: string, status?: { href: string; label: string }) {
  return page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>${status ? `<a class="button" href="${esc(status.href)}">${esc(status.label)}</a>` : ''}`);
}

export function consentPage(clientName: string, signInUrl: string, full = false, limit = 0, sends = false) {
  return page('Allow access', `
<h1>Give ${esc(clientName)} ${sends ? 'access to read and send' : 'read access'}?</h1>
<p>It will be able to search and read your WhatsApp messages, and to save names for phone numbers. ${sends ? 'Sending is turned on for this server, so it will also be able to send messages, files and reactions as you.' : "It can't send anything."}</p>
${full ? `<p class="notice">New signups are closed for now: ${limit ? `all ${limit.toLocaleString()} spots` : 'every spot'} are taken. If you already have an account, continue. If not, <a href="/#waitlist">join the waitlist</a> and I'll email you when a spot opens.</p>` : ''}
<a class="button" href="${esc(signInUrl)}">Continue</a>
<p class="muted" style="margin-top:20px"><a href="/privacy">Privacy policy</a> and <a href="/tos">terms of service</a></p>`);
}

/** Why it's full, in the operator's words. Shared by the front page and the "full" page. */
export const fullLine = (limit: number) =>
  `I set this up for ${limit ? `${limit.toLocaleString()} people` : 'a limited number of people'} on my own Cloudflare account, and they're all here. I'm working on making room for more. Leave your email and I'll let you know when a spot opens.`;

/** Scoped to .waitlist, because the front page has its own .field and .hint. */
export const waitlistCss = `
.waitlist { margin: 0 0 24px; }
.waitlist .wl-hint { margin: 6px 0 0; }
`;

/** The waitlist form. `source` says where it was shown, so the operator can tell a landing visitor from a sign-in. */
export function waitlistForm(source: string, email = '') {
  return `<form method="post" action="/waitlist" class="waitlist">
  <label for="wl-email">Your email</label>
  <input id="wl-email" type="email" name="email" autocomplete="email" required maxlength="254" value="${esc(email)}">
  <p class="muted wl-hint">I'll email you when a spot opens.</p>
  <input type="hidden" name="source" value="${esc(source)}">
  <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px">
  <button class="primary" type="submit">Join the waitlist</button>
</form>`;
}

/** Shown to someone who tries to sign up after the cap. */
export function fullPage(limit: number, contact?: string, email = '') {
  return page('Full for now', `
<h1>Full for now</h1>
<p>${fullLine(limit)}</p>
${waitlistForm('sign-in', email)}
<p>${contact ? `Questions? I'm ${xLink(contact)} on X. ` : ''}You can also run your own copy, which has no limit. <a href="${REPO}">The setup guide</a> takes a few minutes.</p>
<p class="muted"><a href="/">Back</a></p>`, { css: waitlistCss });
}

/** After joining the waitlist. */
export function waitlistDonePage(added: boolean, contact?: string) {
  return page('On the list', `
<h1>${added ? "You're on the list" : "You're already on the list"}</h1>
<p>I'll email you when a spot opens. ${contact ? `Questions? I'm ${xLink(contact)} on X.` : ''}</p>
<p class="muted"><a href="/">Back</a></p>`);
}

/** A waitlist submission that isn't an email address. */
export function waitlistErrorPage(contact?: string) {
  return page('Check the email', `
<h1>That doesn't look like an email address</h1>
${waitlistForm('retry')}
<p class="muted">${contact ? `Or message ${xLink(contact)} on X. ` : ''}<a href="/">Back</a></p>`, { css: waitlistCss });
}

const field = (id: string, label: string, input: string, hint = '') =>
  `<div class="field"><label for="${id}">${label}</label>${input}${hint ? `<p class="muted hint">${hint}</p>` : ''}</div>`;

const formCss = `
.field { margin: 0 0 18px; }
.hint { margin: 6px 0 0; }
`;

/** The password page of a copy that has one person. Everyone else signs in with Google and never sees this. */
export function loginPage(action: string, o: { error?: string }) {
  return page('Sign in', `
<h1>Your password</h1>
<form method="post" action="${esc(action)}">
  ${field('pw', 'The password you set for this server',
    `<input id="pw" type="password" name="password" autocomplete="current-password" autofocus required aria-describedby="${o.error ? 'e' : ''}">`)}
  ${o.error ? `<p class="err" id="e" role="alert">${esc(o.error)}</p>` : ''}
  <button class="primary">Sign in</button>
</form>`, { css: formCss });
}

const pairCss = `
.link { display: flex; gap: 28px; align-items: center; margin: 0 0 22px; }
.qr { flex: none; width: 236px; aspect-ratio: 1; padding: 12px; border-radius: 16px; background: #fff; display: grid; place-items: center; box-shadow: 0 0 0 1px var(--rule); }
.qr svg { width: 100%; height: 100%; display: block; }
.qr-wait { color: #55656f; font-size: 0.9rem; text-align: center; padding: 0 12px; }
@media (max-width: 560px) { .link { flex-direction: column; align-items: flex-start; } .qr { width: min(100%, 300px); } }

.code { display: flex; gap: 6px; margin: 0 0 22px; align-items: center; }
.code span { width: 2.2ch; padding: 10px 0; text-align: center; border: 1.5px solid var(--rule); border-radius: 8px; background: var(--theirs); font: 600 1.6rem/1 ui-monospace, SFMono-Regular, Menlo, monospace; }
.code i { width: 10px; height: 2px; background: var(--muted); }

.progress { height: 10px; border-radius: 999px; background: var(--rule); overflow: hidden; margin: 6px 0 14px; max-width: 34rem; }
.bar { height: 100%; width: 0; border-radius: 999px; background: var(--action); transition: width .6s ease; }
.bar.wait { width: 35%; animation: slide 1.4s ease-in-out infinite; }
@keyframes slide { 0% { margin-left: -35%; } 100% { margin-left: 100%; } }
@media (prefers-reduced-motion: reduce) { .bar { transition: none; } .bar.wait { animation: none; margin-left: 0; } }
.stat { font-size: 1.05rem; }
.tick { display: inline-block; vertical-align: -3px; margin-right: 8px; color: var(--action); }
.section { margin-top: 34px; }
.quiet { margin-top: 44px; padding-top: 18px; border-top: 1px solid var(--rule); }
.quiet .row { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; }

/* the dashboard: a card for the linked phone (status on top, its actions below), then the agents */
:root { --card: #ffffff; --soft: #f6f8f9; --ok-bg: #dcefe5; --ok-ink: #0b5d4b; --warn-bg: #fbeed8; --warn-ink: #7a4a0b; --busy-bg: #e1e9f5; --busy-ink: #1d4a85; }
@media (prefers-color-scheme: dark) { :root { --card: #16232c; --soft: #132029; --ok-bg: #1d3d31; --ok-ink: #8fe0bf; --warn-bg: #3b2e17; --warn-ink: #f2c98a; --busy-bg: #1b2b40; --busy-ink: #a9c6f0; } }
.cards { display: grid; gap: 14px; }
.addnum { margin: 14px 0 0; }
.addnum form, .ask form { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.addnum input, .ask input { flex: 1 1 12rem; min-width: 0; width: auto; margin: 0; }
.addnum button.primary { margin: 0; }
.actions.ask form { flex: 1 1 100%; padding: 12px 16px; }
.card { background: var(--card); border: 1px solid var(--rule); border-radius: 16px; overflow: hidden; }
.card-body { padding: 16px 18px; display: grid; gap: 12px; }
.card-body p { margin: 0; }
.card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.label { font-weight: 650; font-size: 1.1rem; line-height: 1.3; overflow-wrap: anywhere; }
.phone { font-variant-numeric: tabular-nums; letter-spacing: .01em; color: var(--ink); opacity: .85; }
.pill { flex: none; font-size: .8rem; font-weight: 650; border-radius: 999px; padding: 4px 10px; }
.pill.ok { background: var(--ok-bg); color: var(--ok-ink); } .pill.warn { background: var(--warn-bg); color: var(--warn-ink); } .pill.busy { background: var(--busy-bg); color: var(--busy-ink); }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: 8px; }
.stats .k { display: block; font-size: .82rem; color: var(--muted); } .stats .v { font-weight: 550; font-variant-numeric: tabular-nums; }
.meter { height: 6px; border-radius: 99px; background: var(--rule); overflow: hidden; }
.meter i { display: block; height: 100%; background: var(--action); border-radius: 99px; transition: width .6s ease; }
.meter.wait i { width: 35%; animation: slide 1.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) { .meter i { transition: none; } .meter.wait i { animation: none; } }
.card-body .button { justify-self: start; }
.warnline { border-left: 3px solid var(--warn-ink); padding-left: 12px; }
.actions { display: flex; border-top: 1px solid var(--rule); background: var(--soft); }
.actions > button { flex: 1; font: 550 .95rem/1.2 ui-sans-serif, system-ui, sans-serif; background: none; border: 0; padding: 13px 8px; color: var(--ink); cursor: pointer; min-height: 44px; }
.actions > button + button { border-left: 1px solid var(--rule); }
.actions > button:hover { background: var(--fog); }
.danger { color: var(--err) !important; }
.actions.ask { flex-wrap: wrap; }
.actions.ask span { flex: 1 1 100%; font-size: .92rem; padding: 12px 16px 4px; }
.rows { background: var(--card); border: 1px solid var(--rule); border-radius: 14px; margin: 10px 0 14px; }
.agent { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 16px; min-height: 48px; }
.agent + .agent { border-top: 1px solid var(--rule); }
.aname { font-weight: 550; }
.agent .ask { display: flex; gap: 14px; }
.how-agent summary { cursor: pointer; font-weight: 600; color: var(--action); margin: 4px 0 10px; }
.how-agent p { margin: 6px 0 0; }
`;

/** `req` is the base64 OAuth request to complete once linked, or null for the standalone /setup flow. */
export function pairPage(token: string, req: string | null) {
  return page('WhatsApp MCP', `<div id="app" aria-live="polite"></div>`, {
    css: pairCss,
    script: `var T = ${JSON.stringify(token)}, REQ = ${JSON.stringify(req)};\n${PAIR_JS}`,
  });
}

// No template literals in here on purpose: this is plain browser JS embedded in a TS template string.
const PAIR_JS = `
var app = document.getElementById('app');
var mode = 'qr', view = '', redirecting = false, shownCode = null;
var LINK = null;    // the number being linked right now, or null while the dashboard shows
var numbers = [];   // the account's numbers as last loaded, main first
var room = false;   // may another number be added
var tickIcon = '<svg class="tick" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

function post(path, body) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + T }, body: JSON.stringify(body || {}) });
}
function get(path) {
  return fetch(path, { headers: { authorization: 'Bearer ' + T } }).then(function (r) { if (r.status === 401) throw new Error('expired'); return r.json(); });
}
function onLink(path) { return path + '?n=' + LINK; }
function el(id) { return document.getElementById(id); }
function fmt(n) { return Number(n).toLocaleString(); }
function howto(steps) { return '<ol class="how">' + steps.map(function (s) { return '<li>' + s + '</li>'; }).join('') + '</ol>'; }

// Rebuild a screen only when it changes, so the QR and progress bar can update in place without flicker.
function screen(name, html) {
  if (view === name) return false;
  view = name; app.innerHTML = html; return true;
}

function qrScreen() {
  if (!screen('qr',
    '<h1>Link your phone</h1>' +
    '<div class="link"><div class="qr" id="qr"><div class="qr-wait">Connecting to WhatsApp...</div></div>' +
    howto(['Open WhatsApp on your phone', 'Go to Settings, then Linked Devices', 'Tap Link a Device and scan this code']) + '</div>' +
    '<p class="muted">The code refreshes by itself. <button class="text" id="switch" type="button">Use a phone number instead</button></p>' + foot())) return;
  wireFoot();
  el('switch').onclick = function () { mode = 'code'; shownCode = null; };
}

function codeScreen() {
  var first = screen('code',
    '<h1>Link with a phone number</h1>' +
    '<div id="codeArea"><form id="f"><label for="phone">Your WhatsApp number, with country code</label>' +
    '<input id="phone" inputmode="tel" autocomplete="tel" placeholder="+ country code, then your number" required autofocus>' +
    '<p id="codeErr" class="err" role="alert" style="margin:10px 0 0"></p><button class="primary" type="submit">Get code</button></form></div>' +
    '<p class="muted" style="margin-top:22px"><button class="text" id="switch" type="button">Scan a QR code instead</button></p>' + foot());
  if (!first) return;
  wireFoot();
  el('switch').onclick = function () { mode = 'qr'; };
  el('f').onsubmit = function (e) {
    e.preventDefault();
    var btn = e.target.querySelector('button'); btn.disabled = true; btn.textContent = 'Requesting...';
    post(onLink('/pair/code'), { phone: el('phone').value }).then(function (r) { return r.json(); }).then(function (j) {
      if (j.code) {
        shownCode = j.code;
        var chars = j.code.replace(/[^A-Za-z0-9]/g, '').split('');
        el('codeArea').innerHTML = '<div class="code" aria-label="Pairing code">' +
          chars.map(function (c, i) { return (i === 4 ? '<i></i>' : '') + '<span>' + c + '</span>'; }).join('') + '</div>' +
          '<p><button class="primary" id="copyCode" type="button">Copy code</button></p>' +
          howto(['Copy the code, then open WhatsApp: Settings, then Linked Devices', 'Tap Link a Device, then Link with phone number instead', 'Paste or type the code']);
        // linking on the same phone means switching to WhatsApp to enter it, so copying beats remembering 8 characters
        wireCopy(el('copyCode'), chars.join(''));
      } else {
        el('codeErr').textContent = j.error || 'Could not get a code. Check the number and try again.';
        btn.disabled = false; btn.textContent = 'Get code';
      }
    });
  };
}

function importScreen(s) {
  screen('import',
    '<h1>Importing your messages</h1>' +
    '<div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="bar" id="bar"></div></div>' +
    '<p class="stat" id="count"></p>' +
    '<p class="muted">You can close this page. The import keeps going in the background.</p>');
  var bar = el('bar');
  if (typeof s.progress === 'number') { bar.className = 'bar'; bar.style.width = Math.max(4, s.progress) + '%'; bar.parentNode.setAttribute('aria-valuenow', s.progress); }
  else { bar.className = 'bar wait'; }
  el('count').textContent = s.messages ? fmt(s.messages) + ' messages from ' + fmt(s.chats) + ' chats' + (typeof s.progress === 'number' ? ' (' + s.progress + '%)' : '') : 'Waiting for WhatsApp to send your history...';
}

function rejectedScreen(s) {
  var lim = s.limits.messages ? fmt(s.limits.messages) + ' messages' : s.limits.mb + ' MB';
  var dm = s.contact ? ' Message <a href="https://x.com/' + s.contact + '" rel="noopener">@' + s.contact + '</a> on X and we can talk about it.' : '';
  if (!screen('rejected',
    '<h1>Your history is too big for this service</h1>' +
    '<p>WhatsApp sent more than this service takes (' + lim + '). Nothing was kept: what arrived has been deleted and your phone is unlinked.</p>' +
    '<p>You can run your own copy, which has no limit: <a href="${REPO}">the setup guide</a> takes a few minutes.' + dm + '</p>' +
    '<div class="quiet"><div class="row" id="relinkRow"><button class="text" id="erase" type="button">Delete my account</button><a href="/signout">Sign out</a></div></div>')) return;
  wireErase();
}

// someone who never finishes linking can still leave
var LEAVE = '<div class="quiet"><div class="row" id="relinkRow"><button class="text" id="erase" type="button">Delete my data</button><a href="/signout">Sign out</a></div></div>';

// the linking screens end with a way back when there is a dashboard to go back to, else with a way to leave for good
function foot() { return numbers.length > 1 ? '<div class="quiet"><button class="text" id="back" type="button">Back to the dashboard</button></div>' : LEAVE; }
function wireFoot() {
  if (numbers.length < 2) return wireErase();
  var n = numbers.filter(function (x) { return x.slot === LINK; })[0];
  if (n) app.querySelector('h1').textContent += ': ' + n.label;
  el('back').onclick = function () { LINK = null; restart(); };
}

function wireErase() {
  el('erase').onclick = function () {
    var row = el('relinkRow');
    row.innerHTML = '<span>Delete every message' + (numbers.length > 1 ? ' of all ' + numbers.length + ' numbers' : '') + ' and your account? This can\\'t be undone.</span> <button class="primary" id="yes" type="button">Delete everything</button> <button class="text" id="no" type="button">Cancel</button><span class="err" id="eraseErr" role="alert"></span>';
    el('no').onclick = function () { row.parentNode.outerHTML = LEAVE; wireErase(); };
    el('yes').onclick = function () {
      var b = this; b.disabled = true; b.textContent = 'Deleting...';
      post('/pair/delete').then(ok).then(function () { location.href = '/signout'; }).catch(function () {
        b.disabled = false; b.textContent = 'Delete everything'; el('eraseErr').textContent = 'That didn\\'t work. Try again.';
      });
    };
  };
}

// ---------- the dashboard: the linked phone, then the agents ----------
// Phone numbers and agent names only ever go in as text (h() below), never as HTML.

function h(tag, props, kids) {
  var e = document.createElement(tag);
  for (var k in props || {}) {
    if (k === 'text') e.textContent = props[k];
    else if (k === 'on') e.onclick = props[k];
    else if (k === 'cls') e.className = props[k];
    else e.setAttribute(k, props[k]);
  }
  (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
  return e;
}
function ok(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }
function wireCopy(b, value) {
  var label = b.textContent;
  b.onclick = function () {
    function said(t) { b.textContent = t; setTimeout(function () { b.textContent = label; }, 1800); }
    if (navigator.clipboard) navigator.clipboard.writeText(value).then(function () { said('Copied'); }, function () { said('Select it'); });
    else said('Select it');
  };
  return b;
}
function copyRow(value) { return h('div', { cls: 'cmd' }, [h('code', { text: value }), wireCopy(h('button', { type: 'button', text: 'Copy' }), value)]); }
function ago(ms) {
  if (!ms) return 'Not yet';
  var m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'Just now';
  if (m < 60) return m + ' min ago';
  if (m < 48 * 60) return Math.round(m / 60) + ' h ago';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function day(s) { return new Date(s * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); }

// a session also runs for a quick routine sync; only a first link or arriving history is an import
function importing(s) { return s.running && (typeof s.progress === 'number' || !s.lastPull); }

var asking = false; // a question is open on the card, so a refresh must not wipe it

function dashboard() {
  if (screen('dashboard', '<h1>WhatsApp MCP</h1><div id="cards" class="cards"></div><div id="addnum" class="addnum"></div><section class="section" aria-labelledby="agentsh"><h2 id="agentsh">Agents</h2><div id="agents"><p class="muted">Loading...</p></div></section>' + LEAVE)) {
    asking = false; wireErase(); el('agents').parentNode.appendChild(howToConnect()); loadAgents();
  }
  if (asking) return;
  el('cards').replaceChildren.apply(el('cards'), numbers.map(card));
  addIdle();
}

function nameForm(value, button, onName, onCancel) {
  var input = h('input', { type: 'text', maxlength: '40', required: '', 'aria-label': 'Name for this number', placeholder: 'A name, like Work or Personal' });
  input.value = value;
  var go = h('button', { type: 'submit', cls: 'primary', text: button }), err = h('span', { cls: 'err', role: 'alert' });
  var f = h('form', {}, [input, go, h('button', { type: 'button', cls: 'text', text: 'Cancel', on: onCancel }), err]);
  f.onsubmit = function (e) {
    e.preventDefault(); go.disabled = true; err.textContent = '';
    onName(input.value).catch(function (x) { go.disabled = false; err.textContent = /^HTTP/.test(x.message) ? 'That didn\\'t work. Try again.' : x.message; });
  };
  setTimeout(function () { input.focus(); }, 0);
  return f;
}
function said(r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status); return j; }); }

function addIdle() {
  el('addnum').replaceChildren(room ? h('button', { type: 'button', cls: 'text', text: 'Add another WhatsApp number', on: function () {
    asking = true;
    el('addnum').replaceChildren(nameForm('', 'Add and link', function (label) {
      return post('/pair/numbers/add', { label: label }).then(said).then(function (j) { return load().then(function () { link(j.slot); }); });
    }, function () { asking = false; dashboard(); }));
  } }) : '');
}

// show the linking screen for one number
function link(slot) {
  asking = false; LINK = slot; mode = 'qr'; shownCode = null;
  return post(onLink('/pair/start')).then(ok).then(restart, restart);
}

function card(s) {
  var many = numbers.length > 1, name = many ? s.label : 'Your WhatsApp';
  var body = h('div', { cls: 'card-body' }), busy = s.paired && importing(s);
  var pill = s.broken ? ['Unavailable', 'warn'] : !s.paired ? ['Not linked', 'warn'] : busy ? ['Importing', 'busy'] : s.full ? ['Full', 'warn'] : s.lastFail ? ['Sync failing', 'warn'] : s.undecrypted ? ['Missing messages', 'warn'] : ['Linked', 'ok'];
  body.appendChild(h('div', { cls: 'card-head' }, [
    h('div', {}, [h('div', { cls: 'label', text: name }), s.phone ? h('div', { cls: 'phone', dir: 'ltr', text: s.phone }) : null]),
    h('span', { cls: 'pill ' + pill[1], text: pill[0] })]));
  if (s.broken) {
    body.appendChild(h('p', { cls: 'muted', text: 'This number could not be loaded just now. The page keeps trying.' }));
  } else if (busy) {
    var pct = typeof s.progress === 'number' ? s.progress : null;
    body.appendChild(h('div', { cls: 'meter' + (pct === null ? ' wait' : '') }, [h('i', pct === null ? {} : { style: 'width:' + Math.max(4, pct) + '%' })]));
    body.appendChild(h('p', { cls: 'muted', text: s.messages ? fmt(s.messages) + ' messages from ' + fmt(s.chats) + ' chats so far' + (pct === null ? '' : ' (' + pct + '%)') : 'Waiting for WhatsApp to send your history...' }));
    body.appendChild(h('p', { cls: 'muted', text: 'You can close this page. The import keeps going in the background.' }));
  } else {
    body.appendChild(h('div', { cls: 'stats' }, [['Last sync', ago(s.lastPull)], ['Messages', fmt(s.messages || 0)], ['Chats', fmt(s.chats || 0)]].map(function (x) {
      return h('div', {}, [h('span', { cls: 'k', text: x[0] }), h('span', { cls: 'v', text: x[1] })]);
    })));
    if (!s.paired) body.appendChild(h('p', { cls: 'muted', text: s.messages ? 'No phone is linked, so no new messages arrive. What is stored is kept.' : 'Link the phone with this number to bring in its messages.' }));
    if (s.paired && s.lastFail) body.appendChild(h('p', { cls: 'warnline', text: s.lastFail.reason === 'no_backlog_signal'
      ? 'WhatsApp stopped delivering new messages here. On your phone, remove this device under Linked Devices, then use "Unlink and scan again" below. Stored messages are kept.'
      : 'The latest sync failed (' + s.lastFail.reason + ', ' + ago(s.lastFail.at) + '), so newer messages may be missing.' }));
    if (s.paired && s.undecrypted) body.appendChild(h('p', { cls: 'warnline', text: fmt(s.undecrypted.n) + ' messages could not be decrypted (' + ago(s.undecrypted.at) + '), so some are probably missing. If this stays, remove this device under Linked Devices on your phone, then use "Unlink and scan again" below. Stored messages are kept.' }));
    if (s.full) body.appendChild(h('p', { cls: 'warnline' }, ['This account has reached the size limit, so new messages are no longer being added.', s.contact ? h('span', {}, [' Message ', h('a', { href: 'https://x.com/' + s.contact, rel: 'noopener', text: '@' + s.contact }), ' on X.']) : null]));
    if (s.unnamed) body.appendChild(h('p', { cls: 'muted', text: fmt(s.unnamed) + ' chats are known only by phone number. Ask your agent to find their names in your contacts.' }));
  }
  if (s.messages) body.appendChild(h('a', { cls: 'button', href: '/chats' + (s.slot === 1 ? '' : '?n=' + s.slot), text: many ? 'Open chats' : 'Open your chats' }));

  var actions = h('div', { cls: 'actions' });
  function reset() { asking = false; dashboard(); }
  // a question in place of the card's buttons; the card stays put until it is answered
  function confirm(question, label, doing, act) {
    return function () {
      asking = true;
      var q = h('span', { text: question }), yes = h('button', { type: 'button', cls: 'danger', text: label });
      yes.onclick = function () {
        yes.disabled = true; yes.textContent = doing;
        act().catch(function () { yes.disabled = false; yes.textContent = label; q.textContent = 'That didn\\'t work. Try again?'; });
      };
      actions.className = 'actions ask';
      actions.replaceChildren(q, yes, h('button', { type: 'button', text: 'Cancel', on: reset }));
      yes.focus();
    };
  }
  if (many && !s.broken) actions.appendChild(h('button', { type: 'button', text: 'Rename', 'aria-label': 'Rename ' + s.label, on: function () {
    asking = true;
    actions.className = 'actions ask';
    actions.replaceChildren(nameForm(s.label, 'Save', function (label) {
      return post('/pair/numbers/rename', { slot: s.slot, label: label }).then(said).then(load).then(reset);
    }, reset));
  } }));
  if (!s.broken) actions.appendChild(s.paired
    ? h('button', { type: 'button', cls: 'danger', text: 'Unlink and scan again', on: confirm('Unlink this phone? Your stored messages are kept.', 'Unlink', 'Unlinking...', function () {
        return post('/pair/relink?n=' + s.slot).then(ok).then(function () { return link(s.slot); });
      }) })
    : h('button', { type: 'button', text: 'Link a phone', on: function () { link(s.slot); } }));
  if (s.slot !== 1) actions.appendChild(h('button', { type: 'button', cls: 'danger', text: 'Remove', 'aria-label': 'Remove ' + s.label, on: confirm(
    'Remove ' + s.label + ' and delete everything stored for it' + (s.messages ? ' (' + fmt(s.messages) + ' messages)' : '') + ', notes included? This can\\'t be undone.', 'Remove', 'Removing...', function () {
      return post('/pair/numbers/remove', { slot: s.slot }).then(ok).then(load).then(reset);
    }) }));
  return h('article', { cls: 'card', 'aria-label': name }, [body, actions]);
}

function howToConnect() {
  var url = location.origin + '/mcp';
  return h('details', { cls: 'how-agent', id: 'how' }, [
    h('summary', { text: 'Connect another agent' }),
    h('p', { text: 'In Claude, ChatGPT or Grok, add this address as a connector, then sign in:' }), copyRow(url),
    h('p', { text: 'In Claude Code, run this, then type /mcp and sign in:' }), copyRow('claude mcp add --transport http whatsapp ' + url),
    h('p', {}, [h('a', { href: '/guide', text: 'Steps for ChatGPT, Claude, Codex, Grok and others' })]),
  ]);
}

function loadAgents() {
  get('/pair/agents').then(showAgents).catch(function () { if (el('agents')) el('agents').replaceChildren(h('p', { cls: 'muted', text: 'Could not load the list of agents. Reload to try again.' })); });
}
function showAgents(r) {
  var box = el('agents');
  if (!box) return;
  box.textContent = '';
  if (!r.agents.length) {
    box.appendChild(h('p', { cls: 'muted' }, ['No agent has signed in yet. If an app says it\\'s connected and it isn\\'t listed here, it was probably added somewhere that never asks you to sign in. ', h('a', { href: '/guide', text: 'Steps for each app' }), '.']));
    el('how').open = true; el('how').querySelector('summary').textContent = 'Connect an agent';
  } else {
    box.appendChild(h('div', { cls: 'rows' }, r.agents.map(agentRow)));
  }
  if (r.bearer) box.appendChild(h('p', { cls: 'muted', text: 'Apps that use the fixed token at /connect are not listed. To cut them off, change MCP_BEARER_TOKEN.' }));
}
function agentRow(a) {
  var end = h('span', { cls: 'ask' });
  function idle() { end.replaceChildren(h('button', { type: 'button', cls: 'text', text: 'Disconnect', 'aria-label': 'Disconnect ' + a.name, on: ask })); }
  function ask() {
    var yes = h('button', { type: 'button', cls: 'text danger', text: 'Disconnect' });
    yes.onclick = function () { yes.disabled = true; post('/pair/agents/disconnect', { id: a.id }).then(ok).then(loadAgents).catch(function () { yes.disabled = false; yes.textContent = 'Failed, try again'; }); };
    end.replaceChildren(yes, h('button', { type: 'button', cls: 'text', text: 'Cancel', on: idle }));
    yes.focus();
  }
  idle();
  return h('div', { cls: 'agent' }, [h('span', {}, [h('span', { cls: 'aname', text: a.name }), h('span', { cls: 'muted', text: ' connected ' + day(a.since) })]), end]);
}

function finish() {
  if (redirecting) return; redirecting = true;
  post('/pair/finish', { req: REQ }).then(function (r) { return r.json(); }).then(function (j) {
    if (j.redirectTo) location.href = j.redirectTo;
    else { redirecting = false; app.appendChild(h('p', { cls: 'err', text: j.error || 'Could not finish sign-in.' })); }
  });
}

// One loop at a time: restart() drops the running one, so an answer that was on its way can't draw over the new screen.
var loop = 0, timer = 0;
function restart() { clearTimeout(timer); loop++; tick(); }
function load() { return get('/pair/numbers').then(function (r) { if (!r.numbers) throw new Error(r.error || 'failed'); numbers = r.numbers; room = numbers.length < r.max; }); }

function tick() {
  var mine = loop;
  function again(ms) { if (mine === loop) timer = setTimeout(tick, ms); }
  (LINK === null ? load().then(function () { if (mine === loop) home(again); })
    : get(onLink('/pair/status')).then(function (s) { if (mine === loop) linking(s, again); })
  ).catch(function (e) {
    if (e.message === 'expired') {
      app.innerHTML = '<h1>Session expired</h1><p>Sign in again to continue.</p><a class="button" href="/setup">Sign in</a>';
    } else { again(3000); }
  });
}

function home(again) {
  // nothing linked yet, or an agent's sign-in waiting on a first link: straight to linking
  if (REQ || (numbers.length === 1 && !numbers[0].paired && !numbers[0].broken)) return void link(1);
  dashboard();
  again(numbers.some(function (n) { return n.broken || (n.paired && importing(n)); }) ? 3000 : 30000);
}

function linking(s, again) {
  if (s.error) throw new Error(s.error);
  if (s.rejected) rejectedScreen(s);
  else if (s.paired && REQ) { // an agent's sign-in: wait for the import, then hand back to it
    if (s.running) importScreen(s);
    else { screen('finishing', '<h1>' + tickIcon + 'Linked</h1><p>Finishing sign-in...</p>'); finish(); }
  }
  else if (s.paired) { LINK = null; return restart(); }
  else if (mode === 'qr') { qrScreen(); var q = el('qr'); if (q && s.qrSvg) q.innerHTML = s.qrSvg; }
  else codeScreen();
  again(1500);
}

tick();
`;
