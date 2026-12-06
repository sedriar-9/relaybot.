/**
 * relaybot. CONNECTOR
 * Lives in a copy of the relaybot. connector sheet inside each student's Google
 * account. Every 15 minutes Google runs sync(), which sends that student's new
 * mail (inbox, updates, promotions and spam) to your relaybot. server.
 * It only reads mail. It never sends, deletes or changes anything.
 *
 * To connect a student: open the connector copy link in that student's Chrome
 * profile, click "Make a copy", then use the relaybot. menu > Connect this Gmail.
 */
var SERVER_URL = '__SERVER_URL__/api/ingest';
var INGEST_TOKEN = '__INGEST_TOKEN__';
var EVERY_MINUTES = 15;   // Apps Script allows 1, 5, 10, 15 or 30
var BACKFILL_DAYS = 30;   // on first connect, send the last 30 days
var HEARTBEAT_MS = 60 * 60 * 1000;
var MAX_SEEN = 300;

function onOpen() {
  SpreadsheetApp.getUi().createMenu('relaybot.')
    .addItem('Connect this Gmail', 'connect')
    .addItem('Sync now', 'syncNow')
    .addSeparator()
    .addItem('Disconnect', 'disconnect')
    .addToUi();
  var sh = SpreadsheetApp.getActiveSheet();
  if (!sh.getRange('A1').getValue()) {
    sh.getRange('A1').setValue('relaybot. connector').setFontSize(16).setFontWeight('bold');
    sh.getRange('A3').setValue('Open the relaybot. menu above and choose "Connect this Gmail".');
  }
}

function connect() {
  // Ask who is connecting, so the student is added to them in relaybot.
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getUserProperties();
  var ask = ui.prompt('relaybot.',
    'Type your relaybot. connect code. It is on the Connect page of your relaybot. dashboard, ' +
    'for example K7MQ-2XWD. The student is then added to you.\n\nNo code? Leave it empty and click OK.',
    ui.ButtonSet.OK_CANCEL);
  if (ask.getSelectedButton() !== ui.Button.OK) return;
  props.setProperty('ref', String(ask.getResponseText() || '').trim());
  props.deleteProperty('beat'); // make sure this first sync reaches the server
  removeTriggers_();
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(EVERY_MINUTES).create();
  var res = sync();
  var me = me_();
  var msg = res.ok
    ? 'Connected ' + me + ' to ' + host_() + '.' + who_(res) + '\n\n' + summary_(res) +
      '\n\nNew mail now syncs every ' + EVERY_MINUTES + ' minutes, even when Chrome is closed. You can close this tab.'
    : 'Connected, but the relaybot. server at ' + host_() + ' could not be reached yet (' + res.error + '). It will retry every ' +
      EVERY_MINUTES + ' minutes.';
  status_(res.ok ? 'Connected' : 'Connected, server not reachable yet', me);
  SpreadsheetApp.getUi().alert('relaybot.', msg, SpreadsheetApp.getUi().ButtonSet.OK);
}

function syncNow() {
  var res = sync();
  status_(res.ok ? 'Connected' : 'Last sync failed: ' + res.error, me_());
  SpreadsheetApp.getUi().alert('relaybot.', res.ok ? summary_(res) : 'Sync failed: ' + res.error,
    SpreadsheetApp.getUi().ButtonSet.OK);
}

function disconnect() {
  removeTriggers_();
  PropertiesService.getUserProperties().deleteAllProperties();
  status_('Disconnected', me_());
  SpreadsheetApp.getUi().alert('relaybot.', 'This Gmail is disconnected. Nothing more will be sent.',
    SpreadsheetApp.getUi().ButtonSet.OK);
}

// Called by the time trigger. Returns { ok, sent, error }.
function sync() {
  var lock = LockService.getUserLock();
  if (!lock.tryLock(5000)) return { ok: true, sent: 0 };
  try {
    var props = PropertiesService.getUserProperties();
    var me = me_();
    var since = Number(props.getProperty('since')) || (Date.now() - BACKFILL_DAYS * 86400000);
    var seenList = JSON.parse(props.getProperty('seen') || '[]');
    var seen = {};
    seenList.forEach(function (id) { seen[id] = 1; });

    var after = Math.floor(since / 1000) - 3600; // one hour of overlap; duplicates are skipped via `seen`
    var items = [];
    collect_('after:' + after + ' -in:sent -in:drafts -in:chats', false, since, me, seen, items);
    collect_('in:spam after:' + after, true, since, me, seen, items);
    items.sort(function (a, b) { return a.date - b.date; });

    var lastBeat = Number(props.getProperty('beat')) || 0;
    if (!items.length && Date.now() - lastBeat < HEARTBEAT_MS) return { ok: true, sent: 0, stored: 0, skipped: 0 };

    var batches = items.length ? chunk_(items, 20) : [[]];
    var sent = 0, stored = 0, skipped = 0, keepDays = 0, connectedBy = '', badCode = false;
    for (var i = 0; i < batches.length; i++) {
      var r = post_(me, batches[i]);
      if (!r.ok) { save_(props, since, seenList); return { ok: false, sent: sent, error: r.error }; }
      stored += r.stored || 0; skipped += r.skipped || 0; keepDays = r.keepDays || keepDays;
      connectedBy = r.connectedBy || connectedBy; badCode = badCode || r.badCode;
      batches[i].forEach(function (m) {
        seenList.push(m.id);
        if (m.date > since) since = m.date;
      });
      sent += batches[i].length;
    }
    props.setProperty('beat', String(Date.now()));
    save_(props, since, seenList);
    return { ok: true, sent: sent, stored: stored, skipped: skipped, keepDays: keepDays, connectedBy: connectedBy, badCode: badCode };
  } catch (err) {
    return { ok: false, sent: 0, error: String(err && err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function collect_(query, spam, since, me, seen, out) {
  for (var start = 0; start < 300; start += 50) {
    var threads = GmailApp.search(query, start, 50);
    for (var t = 0; t < threads.length; t++) {
      var msgs = threads[t].getMessages();
      for (var k = 0; k < msgs.length; k++) {
        var m = msgs[k];
        var id = m.getId();
        var ts = m.getDate().getTime();
        if (seen[id] || ts < since - 3600000 || m.isDraft()) continue;
        var from = m.getFrom();
        if (me && from.toLowerCase().indexOf(me) !== -1) continue; // the student's own replies
        var body = '';
        try { body = clean_(m.getPlainBody()); } catch (e) {}
        out.push({
          id: id, threadId: threads[t].getId(), date: ts, from: from, to: m.getTo(),
          subject: m.getSubject(), snippet: body.slice(0, 280), body: body.slice(0, 15000),
          unread: m.isUnread(), spam: spam
        });
        seen[id] = 1;
      }
    }
    if (threads.length < 50) break;
  }
}

function post_(me, items) {
  try {
    var res = UrlFetchApp.fetch(SERVER_URL, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, followRedirects: true,
      payload: JSON.stringify({ token: INGEST_TOKEN, account: me, items: items,
        ref: PropertiesService.getUserProperties().getProperty('ref') || '' })
    });
    var code = res.getResponseCode();
    if (code !== 200) return { ok: false, error: 'server replied ' + code };
    var body;
    try { body = JSON.parse(res.getContentText()); } catch (e) { return { ok: false, error: 'that address is not a relaybot. server' }; }
    // Only a relaybot. server answers with service "relaybot.".
    if (body.ok && body.service !== 'relaybot.') return { ok: false, error: 'that address is not a relaybot. server. Copy the connector script again from your relaybot. dashboard' };
    return body.ok ? { ok: true, stored: body.stored || 0, skipped: body.skipped || 0, keepDays: body.keepDays || 0,
      connectedBy: body.connectedBy || '', badCode: !!body.badCode } : { ok: false, error: body.error || 'server error' };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
}

function save_(props, since, seenList) {
  props.setProperty('since', String(since));
  props.setProperty('seen', JSON.stringify(seenList.slice(-MAX_SEEN)));
}

function clean_(s) {
  return String(s || '')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function chunk_(arr, n) {
  var out = [];
  for (var i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

function removeTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'sync') ScriptApp.deleteTrigger(t);
  });
}

function status_(state, me) {
  try {
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    sh.getRange('A5:B8').setValues([
      ['Status', state],
      ['Account', me],
      ['Server', host_()],
      ['Updated', new Date()]
    ]);
  } catch (e) {}
}

function host_() { return String(SERVER_URL).replace(/^https?:\/\//, '').split('/')[0]; }

function who_(res) {
  if (res.connectedBy) return '\n\nAdded to ' + res.connectedBy + ' in relaybot.';
  if (res.badCode) return '\n\nThat connect code was not recognised, so the student is not assigned to anyone yet. ' +
    'Check the code on your Connect page and choose relaybot. > Connect this Gmail again.';
  return '';
}

function summary_(res) {
  if (!res.sent) return 'No new mail to send right now.';
  var s = res.stored + ' new mail' + (res.stored === 1 ? '' : 's') + ' saved on the server.';
  if (res.skipped) s += ' ' + res.skipped + ' older than ' + (res.keepDays || 10) + ' days skipped (the server only keeps the last ' + (res.keepDays || 10) + ' days).';
  if (res.sent > res.stored + res.skipped) s += ' ' + (res.sent - res.stored - res.skipped) + ' were already there.';
  return s;
}

function me_() { return String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); }
