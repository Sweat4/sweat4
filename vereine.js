/* =====================================================================
   SWEAT4 – VEREINE & TRAINER (v62)

   Admin (Khosro, Trainergerät): Vereine, Mannschaften, Spielerzuordnung (aus der bestehenden
   Kundenverwaltung, keine Doppelkonten), Vereinstrainer, Einladungen, Freigaben, Nachrichten, Protokoll.
   Vereinstrainer (eigenes Gerät, Rolle 'coach'): Nur-Lese-Dashboard der freigegebenen Spieler + Nachrichten.

   Sicherheitsmodell (ohne Änderung am Briefkasten-Worker):
   - Der Vereinstrainer bekommt NIE Kundencodes, Kundendaten oder Schreibzugriff auf Kundenpakete.
     Er erhält ausschließlich ein eigenes, verschlüsseltes „Vereinspaket“, das das Trainergerät aus den
     freigegebenen Spielern und den freigegebenen Feldern erzeugt (Datenminimierung). Was nicht freigegeben
     ist, verlässt das Trainergerät nicht – es gibt daher auch keine URL/API, über die es abrufbar wäre.
   - Briefkasten-Adressen sind SHA-256-Werte aus zufälligen 128-Bit-Schlüsseln (nicht erratbar); Schreiben
     nur mit eigenem Schreibschlüssel (der Briefkasten prüft das serverseitig).
   - Einladung = zufällige Trainer-ID im Link + Einmal-Code (getrennt mitteilen), 7 Tage gültig.
     Beim Einlösen wählt der Trainer ein eigenes Passwort; danach wird die Einladung entwertet.
   - Nachrichten Vereinstrainer → Spieler laufen über einen eigenen Kanal je Paar (Trainer, Spieler).
     Der Spieler kann ihn nur lesen (kein Schreibschlüssel), der Vereinstrainer nur schreiben/lesen.
   - Freigabe entziehen / Zugang deaktivieren / widerrufen: Spieler sofort aus dem Paket entfernt,
     Kanal entwertet, Spieler-Update gesendet. Bereits auf dem Gerät des Vereinstrainers angezeigte Daten
     werden beim nächsten Abgleich gelöscht.
   ===================================================================== */
(function () {
  'use strict';
  const VR = window.VR = { booted: false, K2: null, busy: false };
  const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const INVITE_DAYS = 7;
  const FIELDS = [
    ['plan', 'Zugeordneter Trainingsplan'],
    ['counts', 'Einheiten: vorgesehen, absolviert, offen, Fortschritt in %'],
    ['dates', 'Datum der absolvierten Einheiten'],
    ['status', 'Aktueller Trainingsstatus'],
    ['history', 'Verlauf der Trainingserfüllung (Wochen)'],
  ];
  const DEF_FIELDS = { plan: true, counts: true, dates: true, status: true, history: true };

  /* ---------------- Grundlagen ---------------- */
  const isCoach = VR.isCoach = () => typeof roleInfo === 'function' && roleInfo().value === 'coach';
  const cfg = VR.cfg = () => { const m = S.meta.get('clubs'); return m ? m : { id: 'clubs', clubs: [], teams: [], coaches: [] }; };
  const save = c => put('meta', c);
  const club = id => cfg().clubs.find(x => x.id === id);
  const team = id => cfg().teams.find(x => x.id === id);
  const coach = id => cfg().coaches.find(x => x.id === id);
  const teamsOf = clubId => cfg().teams.filter(t => t.clubId === clubId);
  const coachesOf = clubId => cfg().coaches.filter(c => c.clubId === clubId);
  const coachesOfTeam = teamId => cfg().coaches.filter(c => (c.teamIds || []).includes(teamId) && c.status !== 'revoked');
  const playersOfClub = clubId => all('clients').filter(c => c.club && c.club.clubId === clubId);
  const playersOfTeam = teamId => all('clients').filter(c => c.club && c.club.teamId === teamId);
  const adminOnly = () => { if (isClientMode() || isCoach()) { toast(T('Nur für den Trainer verfügbar')); return true; } return false; };
  const ST_LABEL = { draft: 'Noch kein Zugang', invited: 'Eingeladen', active: 'Aktiv', paused: 'Deaktiviert', revoked: 'Widerrufen' };
  const ST_CLS = { draft: 'neutral', invited: 'warn', active: 'ok', paused: 'off', revoked: 'off' };
  function log(what, info = {}) {
    const l = S.meta.get('clubLog') || { id: 'clubLog', list: [] };
    l.list.push({ at: Date.now(), what, ...info }); if (l.list.length > 1000) l.list = l.list.slice(-1000); put('meta', l);
  }
  VR.log = log;

  /* ---------------- Kryptografie & Briefkasten ---------------- */
  const sha = s => crypto.subtle.digest('SHA-256', te.encode(s)).then(hexOf);
  const rhex = n => hexOf(rnd(n));
  async function akey(k) { const raw = await crypto.subtle.digest('SHA-256', te.encode('sweat4-vr|' + k)); return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']); }
  async function enc(obj, k, header) {
    const iv = rnd(12), ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await akey(k), te.encode(JSON.stringify(obj)));
    return JSON.stringify({ app: 'sweat4', ...header, enc: 'AES-GCM-256 / SHA-256 (128-Bit-Zufallsschlüssel)', salt: b64(rnd(8)), iv: b64(iv), ct: b64(ct), createdAt: new Date().toISOString() });
  }
  async function dec(text, k) {
    const h = JSON.parse(text); let pt;
    try { pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(h.iv) }, await akey(k), unb64(h.ct)); } catch (e) { throw new Error('Schlüssel passt nicht.'); }
    return { h, p: JSON.parse(new TextDecoder().decode(pt)) };
  }
  const addr = async (kind, id, k, w) => ({ id: await sha(`sweat4-box|${kind}|${id}|${k}`), token: await sha(`sweat4-write|${kind}|${id}|${w || k}`) });
  const base = () => boxUrl();
  async function rput(a, slot, text) {
    const u = base(); if (!u) throw new Error(T('Kein Briefkasten eingerichtet.'));
    let r; try { r = await fetch(`${u}/box/${a.id}/${slot}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Box-Token': a.token }, body: text }); }
    catch (e) { throw new Error(T('Briefkasten nicht erreichbar. Bist du online?')); }
    if (!r.ok) throw new Error(r.status === 403 ? T('Briefkasten: Zugang verweigert.') : T('Briefkasten-Fehler ({s}).', { s: r.status }));
    return (await r.json()).v;
  }
  async function rget(a, slot, since, url) {
    const u = String(url || base()).replace(/\/+$/, ''); if (!u) throw new Error(T('Kein Briefkasten eingerichtet.'));
    let r; try { r = await fetch(`${u}/box/${a.id}/${slot}${since ? `?since=${since}` : ''}`, { cache: 'no-store' }); }
    catch (e) { throw new Error(T('Briefkasten nicht erreichbar. Bist du online?')); }
    if (r.status === 204) return null; if (r.status === 404) return { missing: true };
    if (!r.ok) throw new Error(T('Briefkasten-Fehler ({s}).', { s: r.status }));
    return r.json();
  }
  const normCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  function newCode() { const b = rnd(12); let s = ''; for (let i = 0; i < 12; i++) s += CODE_ABC[b[i] % CODE_ABC.length]; return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8); }
  const coachAddr = co => addr('coach', co.id, co.key);
  const invAddr = (coachId, code) => addr('coachinv', coachId, normCode(code));
  const pairAddr = ch => addr('cmsg', ch.pair, ch.k, ch.w || ch.k);
  VR._t = { enc, dec, addr, sha, normCode, newCode };

  /* =====================================================================
     ADMIN – Daten
     ===================================================================== */
  function coachVisible(co) { const cl = club(co.clubId); return co && cl && cl.active !== false && ['invited', 'active'].includes(co.status) && co.key; }
  /* Spieler, die ein Vereinstrainer sehen darf: gleicher Verein, Mannschaft des Trainers, ausdrücklich freigegeben, Einwilligung liegt vor */
  function releasedFor(co) {
    if (!coachVisible(co)) return [];
    return all('clients').filter(c => { const z = c.club; if (!z || z.clubId !== co.clubId || !(co.teamIds || []).includes(z.teamId)) return false;
      const t = team(z.teamId); if (!t || t.active === false) return false;
      return !!(z.consentAt && z.rel && z.rel[co.id] && z.rel[co.id].on); });
  }
  VR.releasedFor = releasedFor;
  /* Trainingsfortschritt eines Spielers (Zeitraum aus der Vereinszuordnung) */
  function playerStats(c) {
    const z = c.club || {}, r = clientRhythm(c), perWeek = +z.perWeek || r.perWeek, start = z.start || defStart(c), weeks = +z.weeks || 12;
    const done = sessionsOf(c.id, true, true).filter(s => (s.kind !== 'run' || !s.run || s.run.status !== 'skipped') && s.date >= start);
    const planned = Math.max(1, Math.round(perWeek * weeks)), n = done.length, open = Math.max(0, planned - n), pct = Math.min(100, Math.round(n / planned * 100));
    const el = Math.max(0, daysBetween(start, today()) + 1), due = Math.min(planned, Math.round(perWeek * Math.min(weeks, el / 7)));
    const plan = planOf(c.id);
    const wk = []; const w0 = weekOf(start), wNow = weekOf(today());
    for (let w = wNow, i = 0; w >= w0 && i < 8; i++) { const nxt = isoOf(new Date(new Date(w + 'T12:00:00').getTime() + 7 * 864e5));
      wk.unshift({ w, n: done.filter(s => s.date >= w && s.date < nxt).length, target: Math.round(perWeek * 10) / 10 });
      w = isoOf(new Date(new Date(w + 'T12:00:00').getTime() - 7 * 864e5)); }
    return { start, weeks, perWeek: Math.round(perWeek * 10) / 10, planned, done: n, open, pct, due, behind: Math.max(0, due - n),
      plan: plan ? (plan.name || T('Trainingsplan')) : null, days: clientDays(c.id).length,
      st: r.st, stLabel: RHYTHM_LABEL[r.st], last: done[0] ? done[0].date : null,
      sessions: done.slice(0, 60).map(s => ({ date: s.date, label: s.kind === 'run' ? T('Laufeinheit') : sessLabel(s), run: s.kind === 'run', complete: s.kind === 'run' ? true : !!analyzeSession(s).complete })),
      weekly: wk };
  }
  VR.playerStats = playerStats;
  function coachPackage(co) {
    const cl = club(co.clubId), f = { ...DEF_FIELDS, ...(co.fields || {}) };
    const players = releasedFor(co).map(c => {
      const st = playerStats(c), ch = (c.club.ch || {})[co.id], o = { id: c.id, name: c.name, teamId: c.club.teamId };
      if (f.plan) { o.plan = st.plan; o.days = st.days; }
      if (f.counts) Object.assign(o, { planned: st.planned, done: st.done, open: st.open, pct: st.pct, due: st.due, behind: st.behind, perWeek: st.perWeek, start: st.start, weeks: st.weeks });
      if (f.dates) { o.sessions = st.sessions; o.last = st.last; }
      if (f.status) { o.st = st.st; o.stLabel = st.stLabel; }
      if (f.history) o.weekly = st.weekly;
      if (ch) o.ch = { pair: ch.pair, k: ch.k, w: ch.w };
      o.notify = [...new Set([c.notifyCh, ...(c.notifyChs || [])].filter(Boolean))].slice(0, 3);
      return o; }).sort((a, b) => a.name.localeCompare(b.name, 'de'));
    return { kind: 'coach-package', v: 1, coachId: co.id, coach: { name: co.name }, club: { id: cl.id, name: cl.name, sport: cl.sport || '', logo: cl.logo || null },
      teams: (co.teamIds || []).map(team).filter(t => t && t.active !== false).map(t => ({ id: t.id, name: t.name })), fields: f, players };
  }
  VR.coachPackage = coachPackage;

  /* Paarkanal Vereinstrainer ↔ Spieler anlegen (Trainer schreibt zuerst → Schreibschlüssel ist registriert) */
  async function ensureChannel(c, co) {
    c.club.ch = c.club.ch || {};
    if (c.club.ch[co.id]) return false;
    const ch = { pair: uid(), k: rhex(16), w: rhex(16), at: Date.now() };
    await rput(await pairAddr(ch), 'msg', await enc({ kind: 'coach-msgs', pair: ch.pair, msgs: [] }, ch.k, { kind: 'coach-msgs', v: 1 }));
    c.club.ch[co.id] = ch; put('clients', c); return true;
  }
  async function killChannel(c, coachId) {
    const ch = c.club && c.club.ch && c.club.ch[coachId]; if (!ch) return false;
    try { await rput(await pairAddr(ch), 'msg', await enc({ kind: 'coach-msgs', pair: ch.pair, revoked: true, msgs: [] }, ch.k, { kind: 'coach-msgs', v: 1 })); } catch (e) {}
    delete c.club.ch[coachId]; put('clients', c); return true;
  }
  /* Spieler-Update senden, damit sein Gerät die aktuellen Kanäle kennt (nur wenn er schon eingeladen ist) */
  async function playerUpdate(c) { if (c && c.access && c.access.code && c.access.boxSent && boxUrl()) { try { await boxSendUpdate(c.id); return true; } catch (e) {} } return false; }
  /* Nur die Kanäle, die der Spieler sehen soll – ohne Schreibschlüssel */
  VR.stripClient = (cc, c) => {
    const z = c.club; delete cc.club; cc.coachChs = [];
    if (!z || !z.ch) return cc;
    for (const [coachId, ch] of Object.entries(z.ch)) { const co = coach(coachId);
      if (co && coachVisible(co) && z.rel && z.rel[coachId] && z.rel[coachId].on && z.consentAt && (co.teamIds || []).includes(z.teamId))
        cc.coachChs.push({ pair: ch.pair, k: ch.k, coach: co.name, club: (club(co.clubId) || {}).name || '' }); }
    return cc;
  };

  /* Abgleich aller Vereinstrainer: Einlösung prüfen, Kanäle sicherstellen, Paket nur bei Änderung hochladen */
  let syncTimer = null, running = null, again = false, againForce = false;
  VR.syncSoon = (ms = 1500) => { if (isClientMode() || isCoach() || !boxUrl()) return; clearTimeout(syncTimer); syncTimer = setTimeout(() => VR.syncAll().catch(() => {}), ms); };
  /* Läuft schon ein Abgleich, wird direkt danach ein weiterer gestartet – eine Änderung geht nie verloren */
  VR.syncAll = (force) => {
    if (isClientMode() || isCoach() || !boxUrl()) return Promise.resolve();
    if (running) { again = true; againForce = againForce || !!force; return running.then(() => running || Promise.resolve()); }
    running = (async () => { let f = force; do { again = false; await syncOnce(f); f = againForce; againForce = false; } while (again); })().finally(() => { running = null; });
    return running;
  };
  async function syncOnce(force) {
    {
      const C = cfg(); let dirty = false;
      for (const co of C.coaches) {
        if (!co.key || !['invited', 'active', 'paused'].includes(co.status)) continue;
        const a = await coachAddr(co);
        // Einlösung / „zuletzt geöffnet“ des Vereinstrainers
        try { const r = await rget(a, 'up', co.upV || 0);
          if (r && !r.missing && r.data) { const { p } = await dec(r.data, co.key);
            if (p && p.kind === 'coach-up' && p.coachId === co.id) { co.upV = r.v; dirty = true;
              if (p.claimedAt && !co.claimedAt) { co.claimedAt = p.claimedAt; if (co.status === 'invited') co.status = 'active'; log('coach-claim', { coachId: co.id, name: co.name });
                if (co.inv && !co.inv.used) { try { const ia = await invAddr(co.id, co.inv.code); await rput(ia, 'down', await encryptPayload({ kind: 'coach-invite', used: true }, normCode(co.inv.code), { kind: 'coach-invite', v: 1 })); } catch (e) {} co.inv.used = Date.now(); } }
              if (p.seenAt && p.seenAt > (co.lastSeen || 0)) { co.lastSeen = p.seenAt; } } } } catch (e) {}
        if (co.status === 'paused') { if (co.sig !== 'paused') { await rput(a, 'down', await enc({ kind: 'coach-package', coachId: co.id, paused: true }, co.key, { kind: 'coach-package', v: 1 })); co.sig = 'paused'; dirty = true; } continue; }
        if (!coachVisible(co)) { if (co.sig !== 'paused') { await rput(a, 'down', await enc({ kind: 'coach-package', coachId: co.id, paused: true }, co.key, { kind: 'coach-package', v: 1 })); co.sig = 'paused'; dirty = true; } continue; }
        for (const c of releasedFor(co)) { if (await ensureChannel(c, co)) await playerUpdate(S.clients.get(c.id)); }
        const pkg = coachPackage(co), sig = await sha(JSON.stringify(pkg));
        if (force || sig !== co.sig) { co.pkgV = await rput(a, 'down', await enc({ ...pkg, exportedAt: new Date().toISOString() }, co.key, { kind: 'coach-package', v: 1 })); co.sig = sig; co.sentAt = Date.now(); dirty = true; }
      }
      if (dirty) { const fresh = cfg(); for (const co of C.coaches) { const i = fresh.coaches.findIndex(x => x.id === co.id); if (i >= 0 && (fresh.coaches[i].status === co.status || (fresh.coaches[i].status === 'invited' && co.status === 'active'))) fresh.coaches[i] = { ...fresh.coaches[i], upV: co.upV, claimedAt: co.claimedAt, lastSeen: co.lastSeen, status: co.status, inv: co.inv, sig: co.sig, pkgV: co.pkgV, sentAt: co.sentAt }; else if (i >= 0 && co.claimedAt && !fresh.coaches[i].claimedAt) fresh.coaches[i].claimedAt = co.claimedAt; } save(fresh); }
    }
  }

  /* Freigaben/Zugänge ändern (sofort wirksam) */
  async function setRelease(c, coachId, mode) {   // mode: 'none' | 'assigned' | 'on'
    const z = c.club; if (!z) return; z.rel = z.rel || {};
    const was = z.rel[coachId] ? (z.rel[coachId].on ? 'on' : 'assigned') : 'none'; if (was === mode) return;
    if (mode === 'on' && !z.consentAt) throw new Error('Erst die Einwilligung des Spielers bestätigen.');
    if (mode === 'none') delete z.rel[coachId]; else z.rel[coachId] = { on: mode === 'on', at: Date.now() };
    put('clients', c);
    const co = coach(coachId);
    log(mode === 'on' ? 'release-on' : was === 'on' ? 'release-off' : mode === 'assigned' ? 'assign' : 'unassign', { clientId: c.id, name: c.name, coachId, coach: co && co.name });
    if (was === 'on' && mode !== 'on') { await killChannel(c, coachId); await playerUpdate(S.clients.get(c.id)); }
  }
  VR.setRelease = setRelease;
  async function revokeCoachChannels(co) {
    for (const c of all('clients')) if (c.club && c.club.ch && c.club.ch[co.id]) { await killChannel(c, co.id); await playerUpdate(S.clients.get(c.id)); }
  }

  /* =====================================================================
     ADMIN – Ansichten
     ===================================================================== */
  const tag = (txt, cls) => `<span class="tag ${cls || ''}">${esc(txt)}</span>`;
  const head = (title, sub, back = '/vereine') => topbar({ back, title, sub });
  const empty = t => `<div class="card empty">${t}</div>`;
  const fmtTs = ts => ts ? new Date(ts).toLocaleString(LOC(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
  const clubLogo = (cl, s = 40) => cl && cl.logo ? `<img src="${cl.logo}" alt="" class="vr-logo" style="width:${s}px;height:${s}px">` : `<span class="vr-logo vr-logo-ph" style="width:${s}px;height:${s}px">${esc(((cl && cl.name) || '?').trim().charAt(0).toUpperCase())}</span>`;
  const noBox = () => boxUrl() ? '' : `<div class="banner"><div><b>Briefkasten fehlt</b><div class="muted" style="font-size:14px">Trainerzugänge und Nachrichten brauchen den Online-Briefkasten (Daten &amp; Backup → Briefkasten).</div></div><a class="btn btn-sm btn-primary" href="#/data">Einrichten</a></div>`;

  VR.homeTile = () => {
    const C = cfg(), nc = C.clubs.filter(c => c.active !== false).length, act = C.coaches.filter(c => c.status === 'active').length;
    return `<a class="list-link card" href="#/vereine" style="margin:12px 0" id="vr-tile">${ic('users', 20)}<div class="grow"><b>Vereine &amp; Trainer</b><div class="muted" style="font-size:13px">${nc ? `${nc} ${nc === 1 ? 'Verein' : 'Vereine'} · ${act} ${act === 1 ? 'Trainerzugang aktiv' : 'Trainerzugänge aktiv'}` : 'Vereine, Mannschaften, Spieler & Trainerzugänge verwalten'}</div></div><span class="muted">›</span></a>`;
  };

  VR.viewAdmin = p => {
    if (isClientMode() || isCoach()) return null;
    const sub = p[1];
    if (!sub) return viewOverview();
    if (sub === 'vereine') return viewClubs();
    if (sub === 'verein' && p[2]) return viewClub(p[2]);
    if (sub === 'mannschaften') return viewTeams();
    if (sub === 'spieler') return viewPlayers();
    if (sub === 'trainer') return viewCoaches();
    if (sub === 'zugang') return viewAccess();
    if (sub === 'trainer-detail' && p[2]) return viewCoach(p[2]);
    if (sub === 'freigaben') return viewReleases();
    if (sub === 'nachrichten') return viewAdminMsgs();
    if (sub === 'protokoll') return viewLog();
    return null;
  };

  function viewOverview() {
    const C = cfg(), assigned = all('clients').filter(c => c.club).length;
    const rel = all('clients').reduce((n, c) => n + Object.values((c.club && c.club.rel) || {}).filter(r => r.on).length, 0);
    const L = [
      ['vereine', ic('pin'), 'Vereine verwalten', `${C.clubs.length} angelegt`],
      ['mannschaften', ic('list'), 'Mannschaften verwalten', `${C.teams.length} Mannschaften`],
      ['spieler', ic('users'), 'Spieler zuordnen', `${assigned} Spieler aus deiner Kundenverwaltung`],
      ['trainer', ic('edit'), 'Trainer verwalten', `${C.coaches.filter(c => c.status !== 'revoked').length} Vereinstrainer`],
      ['zugang', ic('lock'), 'Trainerzugänge erstellen', `${C.coaches.filter(c => c.status === 'active').length} aktiv · ${C.coaches.filter(c => c.status === 'invited').length} eingeladen`],
      ['freigaben', ic('check'), 'Spielerfreigaben verwalten', `${rel} aktive Freigaben`],
      ['nachrichten', ic('chat'), 'Nachrichten und Kommunikation', 'Nachrichten der Vereinstrainer an ihre Spieler'],
      ['protokoll', ic('history'), 'Protokoll', 'Änderungen und Zugriffe'],
    ];
    return head('Vereine & Trainer', 'Nur für dich als Administrator', '/') + `<main class="wrap view">${noBox()}
      <div class="card list-card">${L.map(([k, i, t, s]) => `<a class="list-link" href="#/vereine/${k}">${i}<div class="grow"><b>${t}</b><div class="muted" style="font-size:13px">${s}</div></div><span class="muted">›</span></a>`).join('')}</div>
      <div class="muted" style="font-size:12.5px;margin:12px 4px;line-height:1.45">Vereinstrainer sehen nur Spieler, die du ausdrücklich freigegeben hast – nur lesend. Trainingspläne, Kundendaten und Trainingssteuerung bleiben ausschließlich bei dir.</div></main>`;
  }

  function viewClubs() {
    const C = cfg();
    return head('Vereine verwalten', `${C.clubs.length} Vereine`) + `<main class="wrap view">
      <button class="btn btn-primary btn-block" data-action="vr-club-new">${ic('plus')} Neuer Verein</button>
      <div class="card list-card" style="margin-top:12px">${C.clubs.length ? C.clubs.map(cl => `<a class="list-link" href="#/vereine/verein/${cl.id}">${clubLogo(cl)}<div class="grow"><b>${esc(cl.name)}</b>
        <div class="muted" style="font-size:13px">${esc(cl.sport || '')}${cl.sport ? ' · ' : ''}${teamsOf(cl.id).length} Mannschaften · ${coachesOf(cl.id).filter(c => c.status !== 'revoked').length} Trainer · ${playersOfClub(cl.id).length} Spieler</div></div>${cl.active === false ? tag('deaktiviert', 'off') : ''}<span class="muted">›</span></a>`).join('') : '<div class="empty" style="padding:18px">Noch kein Verein angelegt.</div>'}</div></main>`;
  }
  function viewClub(id) {
    const cl = club(id); if (!cl) return null;
    const ts = teamsOf(id), cs = coachesOf(id).filter(c => c.status !== 'revoked'), ps = playersOfClub(id);
    return head(esc(cl.name), esc(cl.sport || 'Verein'), '/vereine/vereine') + `<main class="wrap view">
      <div class="card stack"><div class="row" style="gap:12px">${clubLogo(cl, 56)}<div class="grow"><b style="font-size:18px">${esc(cl.name)}</b>
        <div class="muted" style="font-size:13px">${esc(cl.sport || '–')}${cl.contact ? ' · Ansprechpartner: ' + esc(cl.contact) : ''}</div></div>${cl.active === false ? tag('deaktiviert', 'off') : tag('aktiv', 'ok')}</div>
        <div class="grid2"><button class="btn btn-ghost" data-action="vr-club-edit" data-id="${id}">${ic('edit', 18)} Bearbeiten</button>
        <button class="btn btn-ghost" data-action="vr-club-toggle" data-id="${id}">${cl.active === false ? 'Aktivieren' : 'Deaktivieren'}</button></div></div>
      <section class="section"><div class="section-h"><h2>Mannschaften</h2><button class="btn btn-sm btn-text" data-action="vr-team-new" data-club="${id}">${ic('plus', 16)} Mannschaft</button></div>
        <div class="card list-card">${ts.length ? ts.map(t => `<button class="list-link" data-action="vr-team-edit" data-id="${t.id}"><div class="grow"><b>${esc(t.name)}</b><div class="muted" style="font-size:13px">${coachesOfTeam(t.id).map(c => esc(c.name)).join(', ') || 'kein Trainer'} · ${playersOfTeam(t.id).length} Spieler</div></div>${t.active === false ? tag('deaktiviert', 'off') : ''}<span class="muted">›</span></button>`).join('') : '<div class="empty" style="padding:14px">Noch keine Mannschaft.</div>'}</div></section>
      <section class="section"><div class="section-h"><h2>Trainer</h2><button class="btn btn-sm btn-text" data-action="vr-coach-new" data-club="${id}">${ic('plus', 16)} Trainer</button></div>
        <div class="card list-card">${cs.length ? cs.map(c => `<a class="list-link" href="#/vereine/trainer-detail/${c.id}"><div class="grow"><b>${esc(c.name)}</b><div class="muted" style="font-size:13px">${(c.teamIds || []).map(team).filter(Boolean).map(t => esc(t.name)).join(', ') || 'keine Mannschaft'} · ${releasedFor(c).length} freigegeben</div></div>${tag(ST_LABEL[c.status], ST_CLS[c.status])}<span class="muted">›</span></a>`).join('') : '<div class="empty" style="padding:14px">Noch kein Trainer.</div>'}</div></section>
      <section class="section"><div class="section-h"><h2>Spieler</h2><button class="btn btn-sm btn-text" data-action="vr-assign" data-club="${id}">${ic('plus', 16)} Spieler zuordnen</button></div>
        <div class="card list-card">${ps.length ? ps.map(playerRow).join('') : '<div class="empty" style="padding:14px">Noch keine Spieler zugeordnet.</div>'}</div></section></main>`;
  }
  function playerRow(c) {
    const z = c.club, t = team(z.teamId), rels = Object.entries(z.rel || {}).map(([id, r]) => ({ co: coach(id), on: r.on })).filter(x => x.co && x.co.status !== 'revoked');
    return `<button class="list-link" data-action="vr-assign" data-cid="${c.id}">${avatar(c)}<div class="grow"><b>${esc(c.name)}</b>
      <div class="muted" style="font-size:13px">${esc((club(z.clubId) || {}).name || '–')} · ${esc(t ? t.name : '–')} · ${rels.length ? rels.map(x => esc(x.co.name) + (x.on ? ' ✓' : ' (nicht freigegeben)')).join(', ') : 'kein Trainer zugeordnet'}</div>
      ${z.consentAt ? '' : '<div class="down" style="font-size:12.5px;font-weight:600">Einwilligung fehlt – keine Freigabe möglich</div>'}</div><span class="muted">›</span></button>`;
  }
  function viewTeams() {
    const C = cfg();
    return head('Mannschaften verwalten', `${C.teams.length} Mannschaften`) + `<main class="wrap view">
      ${C.clubs.length ? '' : empty('Lege zuerst einen Verein an.')}
      ${C.clubs.map(cl => `<section class="section"><div class="section-h"><h2>${esc(cl.name)}</h2><button class="btn btn-sm btn-text" data-action="vr-team-new" data-club="${cl.id}">${ic('plus', 16)} Mannschaft</button></div>
        <div class="card list-card">${teamsOf(cl.id).map(t => `<button class="list-link" data-action="vr-team-edit" data-id="${t.id}"><div class="grow"><b>${esc(t.name)}</b><div class="muted" style="font-size:13px">Trainer: ${coachesOfTeam(t.id).map(c => esc(c.name)).join(', ') || '–'} · ${playersOfTeam(t.id).length} Spieler</div></div>${t.active === false ? tag('deaktiviert', 'off') : ''}<span class="muted">›</span></button>`).join('') || '<div class="empty" style="padding:14px">Noch keine Mannschaft.</div>'}</div></section>`).join('')}</main>`;
  }
  function viewPlayers() {
    const C = cfg(), list = all('clients').filter(c => c.club).sort((a, b) => a.name.localeCompare(b.name, 'de'));
    return head('Spieler zuordnen', 'Aus deiner bestehenden Kundenverwaltung') + `<main class="wrap view">
      ${C.clubs.length ? `<button class="btn btn-primary btn-block" data-action="vr-assign">${ic('plus')} Kunden einem Verein zuordnen</button>` : empty('Lege zuerst einen Verein und eine Mannschaft an.')}
      <div class="muted" style="font-size:12.5px;margin:10px 4px">Es wird kein neues Konto angelegt – der Kunde behält Plan, Zugang und alle Daten. Die Vereinszugehörigkeit ist unabhängig vom Trainer gespeichert.</div>
      <div class="card list-card">${list.length ? list.map(playerRow).join('') : '<div class="empty" style="padding:14px">Noch keine Spieler zugeordnet.</div>'}</div></main>`;
  }
  function coachRow(c) {
    const cl = club(c.clubId);
    return `<a class="list-link" href="#/vereine/trainer-detail/${c.id}"><div class="grow"><b>${esc(c.name)}</b><div class="muted" style="font-size:13px">${esc(cl ? cl.name : '–')} · ${(c.teamIds || []).map(team).filter(Boolean).map(t => esc(t.name)).join(', ') || 'keine Mannschaft'} · ${releasedFor(c).length} Spieler sichtbar</div>
      ${c.lastSeen ? `<div class="muted" style="font-size:12px">Zuletzt geöffnet: ${fmtTs(c.lastSeen)}</div>` : ''}</div>${tag(ST_LABEL[c.status], ST_CLS[c.status])}<span class="muted">›</span></a>`;
  }
  function viewCoaches() {
    const C = cfg(), list = C.coaches.filter(c => c.status !== 'revoked'), old = C.coaches.filter(c => c.status === 'revoked');
    return head('Trainer verwalten', `${list.length} Vereinstrainer`) + `<main class="wrap view">
      ${C.clubs.length ? `<button class="btn btn-primary btn-block" data-action="vr-coach-new">${ic('plus')} Neuer Vereinstrainer</button>` : empty('Lege zuerst einen Verein an.')}
      <div class="card list-card" style="margin-top:12px">${list.length ? list.map(coachRow).join('') : '<div class="empty" style="padding:14px">Noch kein Vereinstrainer.</div>'}</div>
      ${old.length ? `<section class="section"><div class="section-h"><h2>Widerrufene Zugänge</h2></div><div class="card list-card">${old.map(coachRow).join('')}</div></section>` : ''}</main>`;
  }
  function viewAccess() {
    const C = cfg(), list = C.coaches.filter(c => c.status !== 'revoked');
    return head('Trainerzugänge erstellen', 'Persönlicher Einladungslink') + `<main class="wrap view">${noBox()}
      <div class="card stack"><div class="muted" style="font-size:14px;line-height:1.45">So funktioniert es:<br>1. Verein, Mannschaft und Trainer anlegen, Spieler freigeben.<br>2. „Zugang erstellen“ – du bekommst einen <b>Link</b> und einen <b>Einmal-Code</b>.<br>3. Link und Code getrennt an den Trainer schicken (z. B. Link per WhatsApp, Code mündlich).<br>4. Der Trainer öffnet den Link, gibt den Code ein und wählt sein eigenes Passwort. Danach ist die Einladung verbraucht.</div></div>
      <div class="card list-card" style="margin-top:12px">${list.length ? list.map(c => `<div class="list-link"><div class="grow"><b>${esc(c.name)}</b><div class="muted" style="font-size:13px">${esc((club(c.clubId) || {}).name || '–')} · ${tag(ST_LABEL[c.status], ST_CLS[c.status])}${c.inv && c.status === 'invited' ? ` · gültig bis ${fmtTs(c.inv.exp)}` : ''}</div></div>
        ${c.status === 'active' ? `<a class="btn btn-sm btn-ghost" href="#/vereine/trainer-detail/${c.id}">Details</a>` : invOpen(c) ? `<div class="stack" style="gap:6px"><button class="btn btn-sm btn-primary" data-action="vr-inv-show" data-id="${c.id}">Einladung anzeigen</button><button class="btn btn-sm btn-ghost" data-action="vr-invite" data-id="${c.id}">Neue Einladung</button></div>` : `<button class="btn btn-sm btn-primary" data-action="vr-invite" data-id="${c.id}">${c.status === 'invited' ? 'Neue Einladung' : c.status === 'paused' ? 'Aktivieren' : 'Zugang erstellen'}</button>`}</div>`).join('') : '<div class="empty" style="padding:14px">Lege zuerst einen Vereinstrainer an.</div>'}</div></main>`;
  }
  function viewCoach(id) {
    const co = coach(id); if (!co) return null;
    const cl = club(co.clubId), f = { ...DEF_FIELDS, ...(co.fields || {}) }, vis = releasedFor(co);
    const cand = all('clients').filter(c => c.club && c.club.clubId === co.clubId && (co.teamIds || []).includes(c.club.teamId)).sort((a, b) => a.name.localeCompare(b.name, 'de'));
    return head(esc(co.name), esc(cl ? cl.name : 'Vereinstrainer'), '/vereine/trainer') + `<main class="wrap view">${noBox()}
      <div class="card stack"><div class="row" style="justify-content:space-between"><b style="font-size:18px">${esc(co.name)}</b>${tag(ST_LABEL[co.status], ST_CLS[co.status])}</div>
        <div class="muted" style="font-size:13px;line-height:1.5">Verein: ${esc(cl ? cl.name : '–')}<br>Mannschaften: ${(co.teamIds || []).map(team).filter(Boolean).map(t => esc(t.name)).join(', ') || '–'}${co.contact ? '<br>Kontakt: ' + esc(co.contact) : ''}
        ${co.inv ? `<br>Eingeladen: ${fmtTs(co.inv.at)}${co.claimedAt ? ` · eingelöst: ${fmtTs(co.claimedAt)}` : co.status === 'invited' ? ` · gültig bis ${fmtTs(co.inv.exp)}` : ''}` : ''}
        ${co.lastSeen ? `<br>Zuletzt geöffnet: ${fmtTs(co.lastSeen)}` : ''}${co.sentAt ? `<br>Daten zuletzt übertragen: ${fmtTs(co.sentAt)}` : ''}</div>
        <div class="grid2"><button class="btn btn-ghost" data-action="vr-coach-edit" data-id="${id}">${ic('edit', 18)} Bearbeiten</button>
          ${co.status === 'revoked' ? '' : co.status === 'active' || co.status === 'invited' ? `<button class="btn btn-ghost" data-action="vr-coach-pause" data-id="${id}">Deaktivieren</button>` : `<button class="btn btn-primary" data-action="vr-invite" data-id="${id}">${co.status === 'paused' ? 'Aktivieren' : 'Zugang erstellen'}</button>`}</div>
        ${invOpen(co) ? `<button class="btn btn-primary btn-block" data-action="vr-inv-show" data-id="${id}">Einladung anzeigen (Link + Code)</button>` : ''}
        ${co.status === 'invited' ? `<button class="btn btn-ghost btn-block" data-action="vr-invite" data-id="${id}">Neue Einladung erstellen</button>` : ''}
        ${co.status !== 'revoked' && co.key ? `<button class="btn btn-text btn-block down" data-action="vr-coach-revoke" data-id="${id}">Zugang widerrufen (endgültig)</button>` : ''}</div>
      <section class="section"><div class="section-h"><h2>Was der Trainer sehen darf</h2></div><div class="card stack">
        <div class="muted" style="font-size:13px">Immer: Vereinsname, Mannschaften, Name der freigegebenen Spieler. Nie: Gewichte, Notizen, Ernährung, Gesundheitsdaten, Fotos, Kontaktdaten.</div>
        ${FIELDS.map(([k, l]) => `<label class="toggle" style="margin:6px 0"><input type="checkbox" data-vr-field="${k}" data-id="${id}" ${f[k] ? 'checked' : ''}><span class="tg"></span><span>${l}</span></label>`).join('')}</div></section>
      <section class="section"><div class="section-h"><h2>Spielerfreigaben</h2>${cand.length ? `<button class="btn btn-sm btn-text" data-action="vr-rel-all" data-id="${id}">Alle mit Einwilligung freigeben</button>` : ''}</div>
        <div class="card list-card">${cand.length ? cand.map(c => relRow(c, co)).join('') : '<div class="empty" style="padding:14px">Keine Spieler in den Mannschaften dieses Trainers. Ordne zuerst Spieler zu.</div>'}</div>
        <div class="muted" style="font-size:12.5px;margin:8px 4px">${vis.length} von ${cand.length} Spielern sichtbar. Änderungen gelten sofort.</div>
        ${co.status !== 'revoked' && boxUrl() && co.key ? `<button class="btn btn-ghost btn-block" data-action="vr-sync" data-id="${id}">${ic('upload', 18)} Jetzt übertragen</button>` : ''}</section>
      ${vis.length ? `<section class="section"><div class="section-h"><h2>So sieht es der Trainer</h2></div>${coachCards(coachPackage(co), true)}</section>` : ''}</main>`;
  }
  function relRow(c, co) {
    const z = c.club, r = (z.rel || {})[co.id], mode = r ? (r.on ? 'on' : 'assigned') : 'none';
    return `<div class="list-link"><div class="grow"><b>${esc(c.name)}</b><div class="muted" style="font-size:13px">${esc((team(z.teamId) || {}).name || '')}${z.consentAt ? '' : ' · <span class="down">Einwilligung fehlt</span>'}</div></div>
      <select class="input" style="width:auto;max-width:170px" data-vr-rel="${c.id}" data-coach="${co.id}">
        <option value="none" ${mode === 'none' ? 'selected' : ''}>Nicht zugeordnet</option><option value="assigned" ${mode === 'assigned' ? 'selected' : ''}>Zugeordnet (nicht frei)</option>
        <option value="on" ${mode === 'on' ? 'selected' : ''} ${z.consentAt ? '' : 'disabled'}>Freigegeben</option></select></div>`;
  }
  function viewReleases() {
    const C = cfg(), list = C.coaches.filter(c => c.status !== 'revoked');
    return head('Spielerfreigaben verwalten', 'Wer darf wen sehen?') + `<main class="wrap view">
      ${list.length ? list.map(co => { const vis = releasedFor(co), cand = all('clients').filter(c => c.club && c.club.clubId === co.clubId && (co.teamIds || []).includes(c.club.teamId));
        return `<section class="section"><div class="section-h"><h2>${esc(co.name)} <span class="muted" style="font-size:13px;font-weight:500">· ${esc((club(co.clubId) || {}).name || '')}</span></h2>${tag(ST_LABEL[co.status], ST_CLS[co.status])}</div>
          <div class="card list-card">${cand.length ? cand.map(c => relRow(c, co)).join('') : '<div class="empty" style="padding:12px">Keine Spieler in seinen Mannschaften.</div>'}</div>
          <div class="row" style="justify-content:space-between;margin:6px 4px"><span class="muted" style="font-size:12.5px">${vis.length} sichtbar${['invited', 'active'].includes(co.status) ? '' : ' (Zugang nicht aktiv – niemand sichtbar)'}</span>
          ${Object.keys(cand).length ? `<button class="btn btn-sm btn-text down" data-action="vr-rel-none" data-id="${co.id}">Alle Freigaben widerrufen</button>` : ''}</div></section>`; }).join('') : empty('Noch kein Vereinstrainer angelegt.')}</main>`;
  }
  /* Nachrichten aller Vereinstrainer (aus den Paarkanälen gelesen) */
  function viewAdminMsgs() {
    setTimeout(loadAdminMsgs, 50);
    return head('Nachrichten und Kommunikation', 'Vereinstrainer → Spieler') + `<main class="wrap view">${noBox()}
      <div class="muted" style="font-size:13px;margin:0 4px 10px">Vereinstrainer können ihren freigegebenen Spielern einzeln oder als Mannschaft schreiben. Die Nachricht erscheint in der App des Spielers. Antworten sind dort nicht vorgesehen.</div>
      <div id="vr-msgs"><div class="card empty">Nachrichten werden geladen …</div></div></main>`;
  }
  async function loadAdminMsgs() {
    const el = document.getElementById('vr-msgs'); if (!el) return;
    const rows = [];
    for (const c of all('clients')) for (const [coachId, ch] of Object.entries((c.club && c.club.ch) || {})) {
      try { const r = await rget(await pairAddr(ch), 'msg'); if (!r || r.missing || !r.data) continue; const { p } = await dec(r.data, ch.k);
        for (const m of p.msgs || []) if (m && m.coachId === coachId && m.playerId === c.id) rows.push({ ...m, player: c.name }); } catch (e) {}
    }
    rows.sort((a, b) => b.at - a.at);
    const box = document.getElementById('vr-msgs'); if (!box) return;
    box.innerHTML = rows.length ? `<div class="card list-card">${rows.slice(0, 200).map(m => `<div class="list-link" style="align-items:flex-start"><span class="care-ic">💬</span><div class="grow">
      <div style="font-weight:700">${esc(m.coachName)} → ${esc(m.player)}</div><div class="muted" style="font-size:12.5px">${esc(m.clubName || '')}${m.scope === 'team' ? ' · an die Mannschaft' : ''} · ${fmtTs(m.at)}</div>
      <div style="margin-top:4px;white-space:pre-wrap">${esc(m.text)}</div></div></div>`).join('')}</div>` : '<div class="card empty">Noch keine Nachrichten von Vereinstrainern.</div>';
  }
  const LOG_TXT = { 'club-new': 'Verein angelegt', 'club-edit': 'Verein bearbeitet', 'club-off': 'Verein deaktiviert', 'club-on': 'Verein aktiviert', 'team-new': 'Mannschaft angelegt', 'team-edit': 'Mannschaft bearbeitet',
    'player-assign': 'Spieler zugeordnet', 'player-edit': 'Spielerzuordnung geändert', 'player-remove': 'Spieler aus Verein entfernt', 'consent-on': 'Einwilligung bestätigt', 'consent-off': 'Einwilligung entfernt',
    'assign': 'Trainer zugeordnet', 'unassign': 'Trainerzuordnung entfernt', 'release-on': 'Freigabe erteilt', 'release-off': 'Freigabe entzogen', 'coach-new': 'Trainer angelegt', 'coach-edit': 'Trainer bearbeitet',
    'coach-invite': 'Einladung erstellt', 'coach-claim': 'Einladung eingelöst', 'coach-pause': 'Trainerzugang deaktiviert', 'coach-revoke': 'Trainerzugang widerrufen', 'coach-fields': 'Sichtbare Felder geändert' };
  function viewLog() {
    const l = ((S.meta.get('clubLog') || {}).list || []).slice().reverse();
    return head('Protokoll', `${l.length} Einträge`) + `<main class="wrap view"><div class="card list-card">${l.length ? l.slice(0, 300).map(e => `<div class="list-link"><div class="grow"><b>${esc(LOG_TXT[e.what] || e.what)}</b>
      <div class="muted" style="font-size:12.5px">${fmtTs(e.at)}${e.name ? ' · ' + esc(e.name) : ''}${e.coach ? ' · Trainer: ' + esc(e.coach) : ''}${e.club ? ' · ' + esc(e.club) : ''}${e.info ? ' · ' + esc(e.info) : ''}</div></div></div>`).join('') : '<div class="empty" style="padding:14px">Noch keine Einträge.</div>'}</div></main>`;
  }

  /* ---------------- Admin – Dialoge ---------------- */
  function clubModal(cl) {
    VR.logoDraft = cl ? cl.logo || null : null;
    modal(cl ? 'Verein bearbeiten' : 'Neuer Verein', `<form data-form="vr-club" data-id="${cl ? cl.id : ''}">
      <div class="row" style="gap:12px;margin-bottom:10px"><span id="vr-logo-prev">${clubLogo(cl || { name: '?' }, 56)}</span><div><label class="btn btn-sm btn-ghost">Vereinslogo wählen<input type="file" id="vr-logo-in" accept="image/*" hidden></label>
        <button type="button" class="btn btn-sm btn-text" data-action="vr-logo-rm">Entfernen</button><div class="muted" style="font-size:12px">optional – nur mit Erlaubnis des Vereins</div></div></div>
      <label class="field"><span>Vollständiger Vereinsname *</span><input name="name" required maxlength="100" value="${esc(cl ? cl.name : '')}" placeholder="z. B. FC Beispiel" autocomplete="off"></label>
      <label class="field"><span>Sportart</span><input name="sport" maxlength="60" value="${esc(cl ? cl.sport || '' : 'Fußball')}" autocomplete="off"></label>
      <label class="field"><span>Ansprechpartner</span><input name="contact" maxlength="120" value="${esc(cl ? cl.contact || '' : '')}" placeholder="Name, Funktion" autocomplete="off"></label>
      <div class="sheet-actions"><button type="button" class="btn btn-ghost" data-action="modal-close">Abbrechen</button><button class="btn btn-primary">Speichern</button></div></form>`);
  }
  function teamModal(t, clubId) {
    const cid = t ? t.clubId : clubId, cs = coachesOf(cid).filter(c => c.status !== 'revoked');
    modal(t ? 'Mannschaft bearbeiten' : 'Neue Mannschaft', `<form data-form="vr-team" data-id="${t ? t.id : ''}" data-club="${cid}">
      <div class="muted" style="font-size:13px;margin-bottom:8px">${esc((club(cid) || {}).name || '')}</div>
      <label class="field"><span>Name *</span><input name="name" required maxlength="60" value="${esc(t ? t.name : '')}" placeholder="z. B. Herren 1, U19, Damen" autocomplete="off"></label>
      ${cs.length ? `<div class="field"><span>Trainer dieser Mannschaft</span>${cs.map(c => `<label class="toggle" style="margin:6px 0"><input type="checkbox" name="coach" value="${c.id}" ${t && (c.teamIds || []).includes(t.id) ? 'checked' : ''}><span class="tg"></span><span>${esc(c.name)}</span></label>`).join('')}</div>` : '<div class="muted" style="font-size:13px">Trainer kannst du danach anlegen und zuordnen.</div>'}
      ${t ? `<label class="toggle"><input type="checkbox" name="active" ${t.active === false ? '' : 'checked'}><span class="tg"></span><span>Mannschaft aktiv</span></label>` : ''}
      <div class="sheet-actions"><button type="button" class="btn btn-ghost" data-action="modal-close">Abbrechen</button><button class="btn btn-primary">Speichern</button></div></form>`);
  }
  function coachModal(co, clubId) {
    const C = cfg(), cid = co ? co.clubId : clubId || (C.clubs[0] && C.clubs[0].id);
    modal(co ? 'Trainer bearbeiten' : 'Neuer Vereinstrainer', `<form data-form="vr-coach" data-id="${co ? co.id : ''}">
      <label class="field"><span>Name *</span><input name="name" required maxlength="80" value="${esc(co ? co.name : '')}" placeholder="z. B. Max Müller" autocomplete="off"></label>
      <label class="field"><span>Kontakt (nur für dich)</span><input name="contact" maxlength="120" value="${esc(co ? co.contact || '' : '')}" placeholder="Telefon oder E-Mail" autocomplete="off"></label>
      <label class="field"><span>Verein *</span><select name="club" class="input" ${co && co.key ? 'disabled' : ''} data-vr-clubsel>${C.clubs.map(c => `<option value="${c.id}" ${c.id === cid ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      ${co && co.key ? '<div class="muted" style="font-size:12px;margin:-6px 0 8px">Der Verein ist nach dem Erstellen des Zugangs fest. Für einen anderen Verein einen neuen Trainer anlegen.</div>' : ''}
      <div class="field"><span>Mannschaften</span><div id="vr-teamchecks">${teamChecks(cid, co)}</div></div>
      <div class="sheet-actions"><button type="button" class="btn btn-ghost" data-action="modal-close">Abbrechen</button><button class="btn btn-primary">Speichern</button></div></form>`);
  }
  const teamChecks = (clubId, co) => teamsOf(clubId).map(t => `<label class="toggle" style="margin:6px 0"><input type="checkbox" name="team" value="${t.id}" ${co && (co.teamIds || []).includes(t.id) ? 'checked' : ''}><span class="tg"></span><span>${esc(t.name)}</span></label>`).join('') || '<div class="muted" style="font-size:13px">Dieser Verein hat noch keine Mannschaft.</div>';
  function assignModal(cid, clubId) {
    const C = cfg(), c = cid ? S.clients.get(cid) : null, z = c && c.club ? c.club : { clubId: clubId || (C.clubs[0] && C.clubs[0].id) };
    const free = all('clients').filter(x => !x.club).sort((a, b) => a.name.localeCompare(b.name, 'de'));
    if (!c && !free.length) return toast('Alle Kunden sind bereits zugeordnet – oder lege zuerst den Kunden an.');
    modal(c ? 'Spielerzuordnung' : 'Spieler zuordnen', `<form data-form="vr-assign" data-cid="${c ? c.id : ''}">
      ${c ? `<div class="row" style="gap:10px;margin-bottom:8px">${avatar(c)}<b>${esc(c.name)}</b></div>` : `<label class="field"><span>Bestehender Kunde *</span><select name="cid" class="input" required>${free.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>`}
      <label class="field"><span>Verein *</span><select name="club" class="input" data-vr-clubsel2>${C.clubs.map(x => `<option value="${x.id}" ${x.id === z.clubId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <label class="field"><span>Mannschaft *</span><select name="team" class="input" id="vr-teamsel">${teamOpts(z.clubId, z.teamId)}</select></label>
      <div class="grid2"><label class="field"><span>Betreuung ab</span><input type="date" name="start" class="input" value="${esc(z.start || (c ? defStart(c) : ''))}"></label>
        <label class="field"><span>Dauer (Wochen)</span><input type="number" name="weeks" class="input" min="1" max="52" value="${esc(z.weeks || 12)}"></label></div>
      <label class="field"><span>Einheiten pro Woche</span><input type="number" name="perWeek" class="input" min="1" max="14" step="0.5" value="${esc(z.perWeek || '')}" placeholder="automatisch aus dem Plan (${fmtNum(c ? clientRhythm(c).perWeek : 3)})"></label>
      <div class="card stack" style="background:var(--surface-2);margin:8px 0">
        <label class="toggle" style="margin:0"><input type="checkbox" name="consent" ${z.consentAt ? 'checked' : ''}><span class="tg"></span><span>Einwilligung liegt vor: Der Spieler ist einverstanden, dass sein Trainingsfortschritt an den Vereinstrainer weitergegeben wird.</span></label>
        <label class="toggle" style="margin:0"><input type="checkbox" name="minor" ${z.minor ? 'checked' : ''}><span class="tg"></span><span>Spieler ist minderjährig – Einwilligung der Eltern liegt vor</span></label>
        ${z.consentAt ? `<div class="muted" style="font-size:12px">Bestätigt am ${fmtTs(z.consentAt)}</div>` : ''}</div>
      <div class="muted" style="font-size:12.5px">Trainer und Freigaben stellst du danach beim Trainer oder unter „Spielerfreigaben“ ein.</div>
      <div class="sheet-actions">${c ? `<button type="button" class="btn btn-ghost down" data-action="vr-unassign" data-cid="${c.id}">Aus Verein entfernen</button>` : `<button type="button" class="btn btn-ghost" data-action="modal-close">Abbrechen</button>`}<button class="btn btn-primary">Speichern</button></div></form>`);
  }
  const defStart = c => !c ? today() : (c.restart && c.restart.date) || c.startDate || isoOf(new Date(c.createdAt || Date.now()));
  const teamOpts = (clubId, sel) => teamsOf(clubId).filter(t => t.active !== false || t.id === sel).map(t => `<option value="${t.id}" ${t.id === sel ? 'selected' : ''}>${esc(t.name)}</option>`).join('') || '<option value="">– zuerst Mannschaft anlegen –</option>';

  async function inviteCoach(co) {
    if (!boxUrl()) return toast('Erst den Briefkasten einrichten (Daten & Backup).');
    if (!(co.teamIds || []).length) return toast('Ordne dem Trainer zuerst eine Mannschaft zu.');
    const C = cfg(), x = C.coaches.find(c => c.id === co.id);
    const code = newCode(), key = x.key && x.status !== 'revoked' ? x.key : rhex(16);
    const ia = await invAddr(x.id, code);
    await rput(ia, 'down', await encryptPayload({ kind: 'coach-invite', coachId: x.id, key, exp: Date.now() + INVITE_DAYS * 864e5, club: (club(x.clubId) || {}).name, name: x.name }, normCode(code), { kind: 'coach-invite', v: 1 }));
    if (x.inv && !x.inv.used && x.inv.code !== code) { try { const oa = await invAddr(x.id, x.inv.code); await rput(oa, 'down', await encryptPayload({ kind: 'coach-invite', used: true }, normCode(x.inv.code), { kind: 'coach-invite', v: 1 })); } catch (e) {} }
    x.key = key; x.inv = { code, at: Date.now(), exp: Date.now() + INVITE_DAYS * 864e5, used: null };
    if (x.status !== 'active') x.status = x.claimedAt ? 'active' : 'invited'; x.sig = null;
    save(C); log('coach-invite', { coachId: x.id, name: x.name });
    await VR.syncAll(true);
    showInvite(x);
  }
  const invOpen = co => !!(co && co.status === 'invited' && co.inv && co.inv.code && !co.inv.used && co.inv.exp > Date.now());
  VR.inviteLink = co => `${location.href.split('#')[0]}#/vereins-zugang/${co.id}/${encodeURIComponent(boxUrl())}`;
  function showInvite(co) {
    const link = VR.inviteLink(co); UI.invite = link; VR.inviteCode = co.inv.code;
    modal('Trainerzugang bereit', `<p class="muted" style="margin-top:0">Schick <b>${esc(co.name)}</b> diesen Link. Den <b>Einmal-Code</b> teilst du getrennt mit (z. B. mündlich oder per SMS) – nie zusammen mit dem Link.</p>
      <div class="consent-txt" style="word-break:break-all;font-size:12.5px" id="vr-inv-link">${esc(link)}</div>
      <div class="card" style="text-align:center;margin:10px 0"><div class="muted" style="font-size:12px;text-transform:uppercase;letter-spacing:.08em">Einmal-Code</div><div style="font-size:24px;font-weight:800;letter-spacing:.12em" id="vr-inv-code">${esc(co.inv.code)}</div>
        <div class="muted" style="font-size:12px">gültig bis ${fmtTs(co.inv.exp)} · nur einmal verwendbar</div></div>
      <div class="stack"><button class="btn btn-primary btn-big" data-action="invite-share">${ic('upload', 22)} Link teilen</button>
      <div class="grid2"><button class="btn btn-ghost" data-action="invite-copy">Link kopieren</button><button class="btn btn-ghost" data-action="vr-code-copy">Code kopieren</button></div></div>`);
  }

  /* ---------------- Admin – Aktionen ---------------- */
  const ADMIN = {
    'vr-club-new': () => { if (adminOnly()) return; clubModal(null); },
    'vr-club-edit': el => { if (adminOnly()) return; clubModal(club(el.dataset.id)); },
    'vr-club-toggle': async el => { if (adminOnly()) return; const C = cfg(), cl = C.clubs.find(x => x.id === el.dataset.id); if (!cl) return;
      if (cl.active !== false && !(await confirmDialog('Verein deaktivieren?', `Alle Trainer von <b>${esc(cl.name)}</b> sehen sofort keine Spieler mehr. Zuordnungen bleiben gespeichert.`, { ok: 'Deaktivieren', danger: true }))) return;
      cl.active = cl.active === false; save(C); log(cl.active ? 'club-on' : 'club-off', { club: cl.name });
      if (!cl.active) for (const co of coachesOf(cl.id)) await revokeCoachChannels(co);
      await VR.syncAll(); render(); toast(cl.active ? 'Verein aktiviert' : 'Verein deaktiviert'); },
    'vr-logo-rm': () => { VR.logoDraft = null; const p = document.getElementById('vr-logo-prev'); if (p) p.innerHTML = clubLogo({ name: '?' }, 56); },
    'vr-team-new': el => { if (adminOnly()) return; if (!cfg().clubs.length) return toast('Lege zuerst einen Verein an.'); teamModal(null, el.dataset.club || cfg().clubs[0].id); },
    'vr-team-edit': el => { if (adminOnly()) return; teamModal(team(el.dataset.id)); },
    'vr-coach-new': el => { if (adminOnly()) return; if (!cfg().clubs.length) return toast('Lege zuerst einen Verein an.'); coachModal(null, el.dataset.club); },
    'vr-coach-edit': el => { if (adminOnly()) return; coachModal(coach(el.dataset.id)); },
    'vr-assign': el => { if (adminOnly()) return; if (!cfg().teams.length) return toast('Lege zuerst einen Verein und eine Mannschaft an.'); assignModal(el.dataset.cid, el.dataset.club); },
    'vr-unassign': async el => { if (adminOnly()) return; const c = S.clients.get(el.dataset.cid); if (!c || !c.club) return;
      if (!(await confirmDialog('Aus dem Verein entfernen?', `<b>${esc(c.name)}</b> bleibt dein Kunde mit allen Daten. Kein Vereinstrainer sieht ihn danach mehr.`, { ok: 'Entfernen', danger: true }))) return;
      for (const id of Object.keys(c.club.ch || {})) await killChannel(c, id);
      const cc = S.clients.get(c.id), old = cc.club; delete cc.club; put('clients', cc); log('player-remove', { clientId: c.id, name: c.name, club: (club(old.clubId) || {}).name });
      await playerUpdate(cc); await VR.syncAll(); closeModal(null); render(); toast('Spieler entfernt'); },
    'vr-invite': async el => { if (adminOnly()) return; const co = coach(el.dataset.id); if (!co) return;
      if (co.status === 'invited' && !(await confirmDialog('Neue Einladung erstellen?', 'Die bisherige Einladung wird dadurch ungültig.', { ok: 'Neue Einladung' }))) return;
      el.disabled = true; try { await inviteCoach(co); render(); } catch (e) { toast(e.message); } el.disabled = false; },
    'vr-inv-show': el => { if (adminOnly()) return; const co = coach(el.dataset.id); if (!co) return;
      if (!invOpen(co)) return toast(co && co.status === 'active' ? 'Die Einladung wurde bereits eingelöst.' : 'Die Einladung ist abgelaufen – bitte eine neue erstellen.');
      showInvite(co); },
    'vr-code-copy': () => { const c = VR.inviteCode; if (!c) return; (navigator.clipboard ? navigator.clipboard.writeText(c) : Promise.reject()).then(() => toast('Code kopiert ✓'), () => toast('Kopieren nicht möglich')); },
    'vr-coach-pause': async el => { if (adminOnly()) return; const C = cfg(), co = C.coaches.find(x => x.id === el.dataset.id); if (!co) return;
      if (!(await confirmDialog('Trainerzugang deaktivieren?', `<b>${esc(co.name)}</b> verliert sofort den Zugriff auf alle Spieler und kann keine Nachrichten mehr senden. Du kannst den Zugang später wieder aktivieren (neue Einladung nötig).`, { ok: 'Deaktivieren', danger: true }))) return;
      co.status = 'paused'; if (co.inv && !co.inv.used) co.inv.used = Date.now(); save(C); log('coach-pause', { coachId: co.id, name: co.name });
      await revokeCoachChannels(co); await VR.syncAll(); render(); toast('Zugang deaktiviert'); },
    'vr-coach-revoke': async el => { if (adminOnly()) return; const C = cfg(), co = C.coaches.find(x => x.id === el.dataset.id); if (!co) return;
      if (!(await confirmDialog('Zugang endgültig widerrufen?', `Der Zugang von <b>${esc(co.name)}</b> wird sofort gesperrt und alle Schlüssel werden vernichtet. Für einen neuen Zugang musst du ihn neu einladen.`, { ok: 'Widerrufen', danger: true }))) return;
      co.status = 'paused'; save(C); await revokeCoachChannels(co); await VR.syncAll(true);
      const C2 = cfg(), c2 = C2.coaches.find(x => x.id === co.id); c2.status = 'revoked'; c2.key = null; c2.inv = null; c2.sig = null; c2.claimedAt = null; save(C2);
      for (const c of all('clients')) if (c.club && c.club.rel && c.club.rel[co.id]) { delete c.club.rel[co.id]; put('clients', c); }
      log('coach-revoke', { coachId: co.id, name: co.name }); render(); toast('Zugang widerrufen'); },
    'vr-rel-all': async el => { if (adminOnly()) return; const co = coach(el.dataset.id); if (!co) return; let n = 0;
      for (const c of all('clients').filter(c => c.club && c.club.clubId === co.clubId && (co.teamIds || []).includes(c.club.teamId) && c.club.consentAt)) { await setRelease(c, co.id, 'on'); n++; }
      await VR.syncAll(); render(); toast(`${n} Spieler freigegeben`); },
    'vr-rel-none': async el => { if (adminOnly()) return; const co = coach(el.dataset.id); if (!co) return;
      if (!(await confirmDialog('Alle Freigaben widerrufen?', `<b>${esc(co.name)}</b> sieht danach keinen Spieler mehr.`, { ok: 'Alle widerrufen', danger: true }))) return;
      for (const c of all('clients')) if (c.club && c.club.rel && c.club.rel[co.id] && c.club.rel[co.id].on) await setRelease(c, co.id, 'assigned');
      await VR.syncAll(); render(); toast('Alle Freigaben widerrufen'); },
    'vr-sync': async el => { if (adminOnly()) return; el.disabled = true; try { await VR.syncAll(true); toast('Übertragen ✓'); } catch (e) { toast(e.message); } render(); },
  };

  async function onAdminSubmit(f, fd) {
    const k = f.dataset.form, C = cfg();
    if (k === 'vr-club') {
      const name = String(fd.get('name') || '').trim(); if (!name) return;
      let cl = f.dataset.id ? C.clubs.find(x => x.id === f.dataset.id) : null; const isNew = !cl;
      if (isNew) { cl = { id: uid(), createdAt: Date.now(), active: true }; C.clubs.push(cl); }
      Object.assign(cl, { name, sport: String(fd.get('sport') || '').trim(), contact: String(fd.get('contact') || '').trim(), logo: VR.logoDraft || null });
      save(C); log(isNew ? 'club-new' : 'club-edit', { club: name }); closeModal(null); VR.syncSoon();
      if (isNew) go('/vereine/verein/' + cl.id); render(); toast(isNew ? 'Verein angelegt' : 'Gespeichert'); return;
    }
    if (k === 'vr-team') {
      const name = String(fd.get('name') || '').trim(); if (!name) return;
      let t = f.dataset.id ? C.teams.find(x => x.id === f.dataset.id) : null; const isNew = !t;
      if (isNew) { t = { id: uid(), clubId: f.dataset.club, createdAt: Date.now(), active: true }; C.teams.push(t); }
      t.name = name; if (!isNew) t.active = fd.get('active') === 'on';
      const sel = new Set(fd.getAll('coach'));
      for (const co of C.coaches.filter(c => c.clubId === t.clubId && c.status !== 'revoked')) { const has = (co.teamIds || []).includes(t.id);
        if (sel.has(co.id) && !has) co.teamIds = [...(co.teamIds || []), t.id]; if (!sel.has(co.id) && has) co.teamIds = co.teamIds.filter(x => x !== t.id); }
      save(C); log(isNew ? 'team-new' : 'team-edit', { club: (club(t.clubId) || {}).name, info: name });
      closeModal(null); await afterChange(); toast(isNew ? 'Mannschaft angelegt' : 'Gespeichert'); return;
    }
    if (k === 'vr-coach') {
      const name = String(fd.get('name') || '').trim(); if (!name) return;
      let co = f.dataset.id ? C.coaches.find(x => x.id === f.dataset.id) : null; const isNew = !co;
      if (isNew) { co = { id: uid(), createdAt: Date.now(), status: 'draft', fields: { ...DEF_FIELDS }, teamIds: [] }; C.coaches.push(co); }
      if (!co.key) co.clubId = String(fd.get('club') || co.clubId || '');
      const teams = fd.getAll('team').filter(id => { const t = C.teams.find(x => x.id === id); return t && t.clubId === co.clubId; });
      Object.assign(co, { name, contact: String(fd.get('contact') || '').trim(), teamIds: teams });
      save(C); log(isNew ? 'coach-new' : 'coach-edit', { coachId: co.id, name, club: (club(co.clubId) || {}).name });
      closeModal(null); if (isNew) go('/vereine/trainer-detail/' + co.id); await afterChange(); toast(isNew ? 'Trainer angelegt' : 'Gespeichert'); return;
    }
    if (k === 'vr-assign') {
      const cid = f.dataset.cid || String(fd.get('cid') || ''), c = S.clients.get(cid); if (!c) return;
      const clubId = String(fd.get('club') || ''), teamId = String(fd.get('team') || '');
      if (!club(clubId) || !team(teamId) || team(teamId).clubId !== clubId) return toast('Bitte Verein und Mannschaft wählen.');
      const isNew = !c.club, old = c.club || {}, consent = fd.get('consent') === 'on';
      const z = { ...old, clubId, teamId, start: String(fd.get('start') || defStart(c)), weeks: Math.max(1, Math.min(52, +fd.get('weeks') || 12)), perWeek: +fd.get('perWeek') || null, minor: fd.get('minor') === 'on',
        consentAt: consent ? (old.consentAt || Date.now()) : null, at: old.at || Date.now(), rel: { ...(old.rel || {}) }, ch: { ...(old.ch || {}) } };
      if (z.minor && consent && fd.get('minor') !== 'on') z.minor = false;
      // Verein gewechselt → Trainerzuordnungen des alten Vereins entfallen
      const lost = Object.keys(z.rel).filter(id => { const co = coach(id); return !co || co.clubId !== clubId; });
      const lostRelease = !consent ? Object.keys(z.rel).filter(id => z.rel[id].on) : [];
      c.club = z; put('clients', c);
      for (const id of lost) { await killChannel(S.clients.get(cid), id); const cc = S.clients.get(cid); delete cc.club.rel[id]; put('clients', cc); }
      for (const id of lostRelease) await setRelease(S.clients.get(cid), id, 'assigned');
      log(isNew ? 'player-assign' : 'player-edit', { clientId: cid, name: c.name, club: club(clubId).name, info: team(teamId).name });
      if (!!old.consentAt !== consent) log(consent ? 'consent-on' : 'consent-off', { clientId: cid, name: c.name, info: z.minor ? 'Eltern' : '' });
      if (lost.length || lostRelease.length) await playerUpdate(S.clients.get(cid));
      closeModal(null); await afterChange(); toast(isNew ? 'Spieler zugeordnet' : 'Gespeichert'); return;
    }
  }
  async function afterChange() { render(); try { await VR.syncAll(); } catch (e) { toast(e.message); } render(); }

  /* =====================================================================
     SPIELERGERÄT – Nachrichten des Vereinstrainers
     ===================================================================== */
  VR.peek = pkg => { try { const pc = pkg && pkg.data && pkg.data.clients && pkg.data.clients[0]; if (!pc) return;
    put('meta', { id: 'coachPeek', list: Array.isArray(pc.coachChs) ? pc.coachChs : [], exportedAt: pkg.exportedAt || '' }); } catch (e) {} };
  function myChannels() {
    const cid = roleInfo().clientId, c = S.clients.get(cid); if (!c) return [];
    const peek = S.meta.get('coachPeek'), pk = S.meta.get('pkgInfo') || {};
    const list = peek && String(peek.exportedAt || '') > String(pk.exportedAt || '') ? peek.list : (c.coachChs || []);
    return (list || []).filter(ch => ch && /^[0-9a-f]{32}$/.test(ch.k || '') && ch.pair);
  }
  const cmState = () => S.meta.get('coachMsgs') || { id: 'coachMsgs', ch: {}, seen: {}, dead: {} };
  VR.clientSync = async cid => {
    if (!isClientMode() || !boxUrl()) return 0;
    const st = cmState(), chs = myChannels(); let neu = 0;
    for (const ch of chs) {
      if (st.dead[ch.pair]) continue;
      try { const cur = st.ch[ch.pair] || { v: 0, msgs: [] };
        const r = await rget(await pairAddr(ch), 'msg', cur.v); if (!r || r.missing || !r.data) continue;
        const { p } = await dec(r.data, ch.k); if (!p || p.pair !== ch.pair) continue;
        if (p.revoked) { st.dead[ch.pair] = true; delete st.ch[ch.pair]; continue; }
        const ok = (p.msgs || []).filter(m => m && m.playerId === cid && typeof m.text === 'string').map(m => ({ id: String(m.id), at: +m.at || 0, text: m.text.slice(0, 2000), coachName: String(m.coachName || ch.coach || ''), clubName: String(m.clubName || ch.club || ''), scope: m.scope === 'team' ? 'team' : 'single' }));
        neu += ok.filter(m => !cur.msgs.some(x => x.id === m.id)).length;
        st.ch[ch.pair] = { v: r.v, coach: ch.coach, club: ch.club, msgs: ok.slice(-100) };
      } catch (e) {}
    }
    // Kanäle, die nicht mehr freigegeben sind, verschwinden sofort
    for (const pair of Object.keys(st.ch)) if (!chs.some(ch => ch.pair === pair)) delete st.ch[pair];
    put('meta', st); return neu;
  };
  const allCoachMsgs = () => { if (!isClientMode()) return []; const st = cmState(), live = new Set(myChannels().map(c => c.pair));
    return Object.entries(st.ch).filter(([p]) => live.has(p)).flatMap(([p, x]) => (x.msgs || []).map(m => ({ ...m, pair: p }))).sort((a, b) => b.at - a.at); };
  VR._my = () => myChannels();
  VR.unread = () => { try { const st = cmState(); return allCoachMsgs().filter(m => !st.seen[m.id]).length; } catch (e) { return 0; } };
  VR.clientCard = () => {
    const ms = allCoachMsgs(); if (!ms.length) return ''; const st = cmState(), un = ms.filter(m => !st.seen[m.id]), m = un[0] || ms[0];
    return `<a class="card stack vr-cm ${un.length ? 'unread' : ''}" href="#/vereinsnachrichten" style="margin-bottom:12px;display:block">
      <div class="row" style="justify-content:space-between"><b>${un.length ? '💬 ' : ''}Nachricht von deinem Vereinstrainer</b>${un.length ? `<span class="tag">${un.length} neu</span>` : ''}</div>
      <div class="muted" style="font-size:12.5px">${esc(m.coachName)} · ${esc(m.clubName)} · ${fmtTs(m.at)}</div><div style="white-space:pre-wrap">${esc(m.text.slice(0, 220))}</div></a>`;
  };
  VR.clientNoteItems = () => { const st = cmState(); return allCoachMsgs().slice(0, 30).map(m => ({ at: m.at, unread: !st.seen[m.id], icon: '⚽', title: `Nachricht von ${m.coachName} (${m.clubName})`, sub: m.text.slice(0, 120), href: '#/vereinsnachrichten' })); };
  VR.viewClientMsgs = () => {
    const ms = allCoachMsgs(), st = cmState();
    setTimeout(() => { const s2 = cmState(); ms.forEach(m => { s2.seen[m.id] = Date.now(); }); put('meta', s2); updateBadge(); }, 1200);
    return topbar({ back: '/', title: 'Vereinstrainer', sub: 'Nachrichten an dich' }) + `<main class="wrap view">
      ${ms.length ? `<div class="card list-card">${ms.map(m => `<div class="list-link" style="align-items:flex-start"><span class="care-ic">⚽</span><div class="grow"><div style="font-weight:${st.seen[m.id] ? 500 : 700}">${esc(m.coachName)} · ${esc(m.clubName)}</div>
        <div class="muted" style="font-size:12.5px">${fmtTs(m.at)}${m.scope === 'team' ? ' · an die Mannschaft' : ''}</div><div style="margin-top:4px;white-space:pre-wrap">${esc(m.text)}</div></div></div>`).join('')}</div>
        <div class="muted" style="font-size:12.5px;margin:10px 4px">Dein Vereinstrainer sieht nur deinen Trainingsfortschritt, den dein Personal Trainer freigegeben hat. Trainingsplan und Daten bleiben bei deinem Personal Trainer.</div>` : '<div class="card empty">Noch keine Nachrichten von deinem Vereinstrainer.</div>'}</main>`;
  };

  /* =====================================================================
     VEREINSTRAINER-GERÄT
     ===================================================================== */
  VR.homeEmptyCard = () => `<div class="card stack" style="margin-top:12px"><b>Ich bin Vereinstrainer</b><div class="muted" style="font-size:13px">Du hast einen Einladungslink für den Vereinszugang bekommen? Füge ihn hier ein.</div>
    <input id="vc-paste" class="input" type="url" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="https://sweat4.github.io/…">
    <button type="button" class="btn btn-ghost" data-action="vc-open-link">Weiter</button><div class="vc-err down" style="font-size:14px;font-weight:600"></div></div>`;
  VR.viewSetup = (coachId, box) => {
    if (isCoach()) return null;
    const blocked = isClientMode() || S.clients.size;
    return topbar({ title: 'Vereinszugang', sub: 'SWEAT4 · Trainerzugang' }) + `<main class="wrap view">
      ${blocked ? `<div class="card stack"><b>Auf diesem Gerät nicht möglich</b><div class="muted" style="font-size:14px">Hier sind bereits ${isClientMode() ? 'Kundendaten' : 'Trainerdaten'} gespeichert. Den Vereinszugang richtest du auf deinem eigenen Gerät ein.</div></div>` : `
      ${isIOS() && !isStandalone() ? `<div class="card stack" style="margin-bottom:14px;border-color:var(--accent)"><b>iPhone: zuerst die App auf den Home-Bildschirm legen</b>
        <div class="muted" style="font-size:14px">1. Tippe auf „Link kopieren“.<br>2. Teilen → „Zum Home-Bildschirm“.<br>3. SWEAT4 vom Home-Bildschirm öffnen, „Ich bin Vereinstrainer“ und den Link einfügen.</div>
        <button type="button" class="btn btn-primary" data-action="setup-copy-link">${ic('upload', 18)} Link kopieren</button></div>` : ''}
      <form data-form="vc-setup" data-coach="${esc(coachId)}" data-box="${esc(box || '')}" class="card stack">
        <div class="muted" style="font-size:14px">Du wurdest als Vereinstrainer eingeladen. Gib den <b>Einmal-Code</b> ein, den du getrennt bekommen hast, und wähle dein eigenes Passwort.</div>
        <label class="field" style="margin:0"><span>Einmal-Code</span><input name="code" class="input" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX"></label>
        <label class="field" style="margin:0"><span>Eigenes Passwort (mind. 8 Zeichen)</span><input name="pw" type="password" class="input" autocomplete="new-password"></label>
        <label class="field" style="margin:0"><span>Passwort wiederholen</span><input name="pw2" type="password" class="input" autocomplete="new-password"></label>
        <label class="toggle"><input type="checkbox" name="agree"><span class="tg"></span><span>Ich nutze die Daten der Spieler nur für die Betreuung meiner Mannschaft, behandle sie vertraulich und gebe sie nicht weiter. (<a href="#/rechtliches/datenschutz" class="accent">Datenschutz</a>)</span></label>
        <button class="btn btn-primary btn-big">Zugang einrichten</button><div class="setup-err down" style="font-size:14px;font-weight:600" role="alert"></div></form>`}</main>`;
  };
  async function coachSetup(f, fd) {
    const err = m => { const e = f.querySelector('.setup-err'); if (e) e.textContent = m; if (m) toast(m); };
    if (isClientMode() || isCoach() || S.clients.size) return err('Auf diesem Gerät nicht möglich.');
    const code = normCode(fd.get('code')), pw = String(fd.get('pw') || ''), pw2 = String(fd.get('pw2') || '');
    if (code.length !== 12) return err('Der Einmal-Code hat 12 Zeichen (XXXX-XXXX-XXXX).');
    if (pw.length < 8) return err('Das Passwort braucht mindestens 8 Zeichen.');
    if (pw !== pw2) return err('Die Passwörter stimmen nicht überein.');
    if (fd.get('agree') !== 'on') return err('Bitte die Vertraulichkeit bestätigen.');
    err(''); const btn = f.querySelector('button.btn-primary'); if (btn) { btn.disabled = true; btn.textContent = 'Bitte warten …'; }
    try {
      const coachId = f.dataset.coach, box = String(f.dataset.box || '').replace(/\/+$/, '');
      if (!/^[0-9a-f-]{36}$/.test(coachId) || !/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])/.test(box)) throw new Error('Der Einladungslink ist unvollständig.');
      const ia = await invAddr(coachId, code), r = await rget(ia, 'down', 0, box);
      if (!r || r.missing || !r.data) throw new Error('Keine Einladung gefunden. Prüfe Link und Code.');
      let p; try { p = await decryptPayload(JSON.parse(r.data), code); } catch (e) { throw new Error('Der Code passt nicht zu diesem Link.'); }
      if (p.used) throw new Error('Diese Einladung wurde bereits verwendet. Bitte deinen Personal Trainer um eine neue.');
      if (p.coachId !== coachId || !/^[0-9a-f]{32}$/.test(p.key || '')) throw new Error('Die Einladung ist ungültig.');
      if (p.exp && Date.now() > p.exp) throw new Error('Die Einladung ist abgelaufen. Bitte deinen Personal Trainer um eine neue.');
      // Einladung sofort entwerten (nur einmal verwendbar)
      const used = await encryptPayload({ kind: 'coach-invite', used: true }, code, { kind: 'coach-invite', v: 1 });
      await fetch(`${box}/box/${ia.id}/down`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Box-Token': ia.token }, body: used });
      const lock = await makeLock(pw), wrapped = await encryptPayload({ k: p.key, coachId }, pw, { kind: 'coach-key', v: 1 });
      await DB.replaceAll({ meta: [{ id: 'role', value: 'coach', coachId, since: Date.now() }, lock, { id: 'box', url: box }, { id: 'coachKey', text: wrapped }, { id: 'consent', at: Date.now() }, { id: 'lang', value: I18N.cur }] });
      PH.clear(); await loadAll(); LOCK.init = true; LOCK.locked = false; BOX.code = pw; VR.K2 = p.key; VR.sessionCfg(); await sessionStart(pw);
      await coachHeartbeat(true);
      await VR.coachSync(true);
      toast('Willkommen! Dein Vereinszugang ist eingerichtet ✓'); go('/'); render();
    } catch (e) { if (btn) { btn.disabled = false; btn.textContent = 'Zugang einrichten'; } err(e && e.message || String(e)); }
  }
  async function getK2() {
    if (VR.K2) return VR.K2; const m = S.meta.get('coachKey'); if (!m || !BOX.code) return null;
    try { const p = await decryptPayload(JSON.parse(m.text), BOX.code); VR.K2 = p.k; return VR.K2; } catch (e) { return null; }
  }
  const myCoachAddr = async () => { const k = await getK2(); return k ? addr('coach', roleInfo().coachId, k) : null; };
  async function coachHeartbeat(claim) {
    const up = S.meta.get('coachUp') || { id: 'coachUp' }, now = Date.now();
    if (!claim && up.at && now - up.at < 30 * 60e3) return;
    const a = await myCoachAddr(); if (!a) return;
    await rput(a, 'up', await enc({ kind: 'coach-up', coachId: roleInfo().coachId, seenAt: now, claimedAt: up.claimedAt || (claim ? now : null) }, VR.K2, { kind: 'coach-up', v: 1 }));
    put('meta', { id: 'coachUp', at: now, claimedAt: up.claimedAt || (claim ? now : null) });
  }
  VR.coachSync = async (force) => {
    if (!isCoach() || LOCK.locked) return false;
    const a = await myCoachAddr(); if (!a) return false;
    const cur = S.meta.get('coachPkg') || { id: 'coachPkg', v: 0 };
    const r = await rget(a, 'down', force ? 0 : cur.v); let ch = false;
    if (r && !r.missing && r.data) {
      const { p } = await dec(r.data, VR.K2);
      if (p && p.kind === 'coach-package' && p.coachId === roleInfo().coachId) {
        if (p.paused) put('meta', { id: 'coachPkg', v: r.v, paused: true, at: Date.now() });   // Zugriff gesperrt → lokale Spielerdaten löschen
        else put('meta', { id: 'coachPkg', v: r.v, pkg: p, at: Date.now() });
        ch = true;
      }
    }
    coachHeartbeat(false).catch(() => {});
    return ch;
  };
  const cpkg = () => { const m = S.meta.get('coachPkg'); return m && !m.paused ? m.pkg : null; };

  function bar(pct, cls = '') { return `<div class="vr-bar ${cls}"><i style="width:${Math.max(0, Math.min(100, pct || 0))}%"></i></div>`; }
  function coachCards(pkg, preview) {
    const f = pkg.fields || {};
    return pkg.teams.map(t => { const ps = pkg.players.filter(p => p.teamId === t.id); if (!ps.length) return '';
      return `<section class="section"><div class="section-h"><h2>${esc(t.name)}</h2><span class="muted" style="font-size:13px">${ps.length} Spieler</span></div>
        <div class="stack">${ps.map(p => `<${preview ? 'div' : `a href="#/spieler/${p.id}"`} class="card vr-player" style="display:block">
          <div class="row" style="justify-content:space-between;gap:8px"><b>${esc(p.name)}</b>${f.status && p.st ? tag(p.stLabel, RHYTHM_CLS[p.st]) : ''}</div>
          ${f.plan && p.plan ? `<div class="muted" style="font-size:13px">${esc(p.plan)}</div>` : ''}
          ${f.counts ? `${bar(p.pct, p.behind > 1 ? 'warn' : '')}<div class="row" style="justify-content:space-between;font-size:13px"><span><b>${p.done}</b> von ${p.planned} absolviert · <b>${p.open}</b> offen</span><b class="accent">${p.pct} %</b></div>
            ${p.behind > 0 ? `<div class="down" style="font-size:12.5px;font-weight:600">${p.behind} ${p.behind === 1 ? 'Einheit' : 'Einheiten'} im Rückstand</div>` : ''}` : ''}
          ${f.dates && p.last ? `<div class="muted" style="font-size:12.5px">Letzte Einheit: ${fmtDate(p.last)}</div>` : ''}</${preview ? 'div' : 'a'}>`).join('')}</div></section>`; }).join('');
  }
  function viewCoachHome() {
    const m = S.meta.get('coachPkg'), pkg = cpkg();
    if (m && m.paused) return topbar({ title: 'Vereinszugang', sub: 'Gesperrt' }) + `<main class="wrap view"><div class="card stack"><b>Dein Zugang ist derzeit nicht aktiv</b>
      <div class="muted" style="font-size:14px">Dein Personal Trainer hat den Zugang deaktiviert. Es werden keine Spielerdaten mehr angezeigt. Bei Fragen wende dich direkt an ihn.</div></div>${coachFooter()}</main>`;
    if (!pkg) return topbar({ title: 'Vereinszugang', sub: 'Wird geladen …' }) + `<main class="wrap view"><div class="card empty">Daten werden geladen … Bitte prüfe deine Internetverbindung.</div><button class="btn btn-ghost btn-block" style="margin-top:10px" data-action="vc-refresh">Neu laden</button>${coachFooter()}</main>`;
    const ps = pkg.players, f = pkg.fields || {}, avg = ps.length && f.counts ? Math.round(ps.reduce((s, p) => s + (p.pct || 0), 0) / ps.length) : null;
    const behind = f.counts ? ps.filter(p => p.behind > 0).length : null;
    return topbar({ title: esc(pkg.club.name), sub: `Vereinstrainer · ${esc(pkg.coach.name)}`, right: `<button class="icon-btn" data-action="vc-refresh" aria-label="Aktualisieren">${ic('reset', 22)}</button>` }) + `<main class="wrap view">
      <div class="hero">${clubLogo(pkg.club, 56)}<div class="grow"><h1 style="font-size:22px">${esc(pkg.club.name)}</h1><div class="muted">${pkg.teams.map(t => esc(t.name)).join(' · ') || '–'}</div></div></div>
      <div class="stats"><div class="stat"><div class="stat-l">Freigegeben</div><div class="stat-v">${ps.length}</div><div class="stat-s">Spieler</div></div>
        ${avg != null ? `<div class="stat"><div class="stat-l">Ø Fortschritt</div><div class="stat-v">${avg} %</div><div class="stat-s">${behind} mit Rückstand</div></div>` : ''}</div>
      ${ps.length ? `<button class="btn btn-primary btn-block" style="margin-top:12px" data-action="vc-team-msg">${ic('chat', 18)} Nachricht an die Mannschaft</button>` : ''}
      ${ps.length ? coachCards(pkg, false) : '<div class="card empty" style="margin-top:12px">Noch keine Spieler freigegeben.</div>'}
      <div class="muted" style="font-size:12px;margin:14px 4px">Stand: ${fmtTs(new Date(pkg.exportedAt).getTime())}. Du siehst nur Spieler, die dein Personal Trainer freigegeben hat. Trainingspläne werden ausschließlich von ihm gesteuert.</div>${coachFooter()}</main>`;
  }
  const coachFooter = () => `<section class="section"><div class="card list-card"><button class="list-link" data-action="vc-lock">${ic('lock')}<div class="grow"><b>Jetzt sperren</b></div></button>
    <button class="list-link" data-action="vc-leave">${ic('trash')}<div class="grow"><b>Vereinszugang von diesem Gerät entfernen</b></div></button></div></section>`;
  function viewCoachPlayer(id) {
    const pkg = cpkg(), p = pkg && pkg.players.find(x => x.id === id); if (!p) return null; const f = pkg.fields || {};
    setTimeout(() => loadSent(p), 50);
    const maxN = Math.max(1, ...(p.weekly || []).map(w => Math.max(w.n, w.target)));
    return topbar({ back: '/', title: esc(p.name), sub: esc((pkg.teams.find(t => t.id === p.teamId) || {}).name || '') }) + `<main class="wrap view">
      <div class="card stack">${f.plan ? `<div><div class="stat-l">Trainingsplan</div><b>${esc(p.plan || '–')}</b>${p.days ? ` <span class="muted">· ${p.days} Trainingstage</span>` : ''}</div>` : ''}
        ${f.status && p.st ? `<div>${tag(p.stLabel, RHYTHM_CLS[p.st])}</div>` : ''}
        ${f.counts ? `${bar(p.pct, p.behind > 1 ? 'warn' : '')}<div class="stats" style="grid-template-columns:repeat(3,1fr)">
          <div class="stat"><div class="stat-l">Vorgesehen</div><div class="stat-v">${p.planned}</div></div><div class="stat"><div class="stat-l">Absolviert</div><div class="stat-v">${p.done}</div></div><div class="stat"><div class="stat-l">Offen</div><div class="stat-v">${p.open}</div></div></div>
          <div class="muted" style="font-size:12.5px">Fortschritt ${p.pct} % · ${fmtNum(p.perWeek)}× pro Woche · ${p.weeks} Wochen ab ${fmtDate(p.start)}${p.behind > 0 ? ` · <span class="down">${p.behind} im Rückstand</span>` : ''}</div>` : ''}</div>
      ${f.history && p.weekly && p.weekly.length ? `<section class="section"><div class="section-h"><h2>Verlauf</h2><span class="muted" style="font-size:12.5px">Einheiten pro Woche</span></div><div class="card"><div class="vr-weeks">${p.weekly.map(w => `<div class="vr-wk" title="${fmtDate(w.w)}"><div class="vr-wk-b"><i style="height:${Math.round(w.n / maxN * 100)}%" class="${w.n >= w.target ? 'ok' : ''}"></i><s style="bottom:${Math.round(w.target / maxN * 100)}%"></s></div><span>${w.n}</span><small>${fmtDate(w.w).slice(0, 5)}</small></div>`).join('')}</div>
        <div class="muted" style="font-size:12px;margin-top:6px">Linie = vorgesehen pro Woche</div></div></section>` : ''}
      ${f.dates && p.sessions ? `<section class="section"><div class="section-h"><h2>Absolvierte Einheiten</h2></div><div class="card list-card">${p.sessions.length ? p.sessions.map(s => `<div class="list-link"><span class="care-ic">${s.run ? '🏃' : s.complete ? '✅' : '☑️'}</span><div class="grow"><b>${fmtDate(s.date)}</b><div class="muted" style="font-size:13px">${esc(s.label)}${s.complete ? '' : ' · teilweise'}</div></div></div>`).join('') : '<div class="empty" style="padding:14px">Noch keine Einheit im Zeitraum.</div>'}</div></section>` : ''}
      <section class="section"><div class="section-h"><h2>Nachrichten</h2></div>
        ${p.ch ? `<form data-form="vc-msg" data-pid="${p.id}" class="card stack"><textarea name="text" rows="3" maxlength="1000" class="input" placeholder="z. B. Wie lief dein Training diese Woche?"></textarea>
          <div class="row" style="gap:6px;flex-wrap:wrap">${['Bitte denke an deine Trainingseinheit heute.', 'Wie lief dein Training diese Woche?', 'Bitte achte auf die vollständige Durchführung deines Plans.'].map(t => `<button type="button" class="pill" style="white-space:normal;text-align:left" data-action="vc-quick" data-t="${esc(t)}">${esc(t)}</button>`).join('')}</div>
          <button class="btn btn-primary">${ic('chat', 18)} Senden</button></form><div id="vc-sent" style="margin-top:10px"></div>` : '<div class="card empty">Nachrichten sind gleich verfügbar – bitte kurz neu laden.</div>'}</section></main>`;
  }
  async function loadSent(p) {
    const el = document.getElementById('vc-sent'); if (!el || !p.ch) return;
    try { const r = await rget(await pairAddr(p.ch), 'msg'); const { p: d } = r && r.data ? await dec(r.data, p.ch.k) : { p: { msgs: [] } };
      const ms = (d.msgs || []).filter(m => m.playerId === p.id).sort((a, b) => b.at - a.at);
      const box = document.getElementById('vc-sent'); if (box) box.innerHTML = ms.length ? `<div class="card list-card">${ms.slice(0, 30).map(m => `<div class="list-link" style="align-items:flex-start"><div class="grow"><div class="muted" style="font-size:12px">${fmtTs(m.at)}${m.scope === 'team' ? ' · an die Mannschaft' : ''}</div><div style="white-space:pre-wrap">${esc(m.text)}</div></div></div>`).join('')}</div>` : '<div class="muted" style="font-size:13px;margin:0 4px">Noch keine Nachrichten an diesen Spieler.</div>';
    } catch (e) {}
  }
  function viewTeamMsg() {
    const pkg = cpkg(); if (!pkg) return null;
    return topbar({ back: '/', title: 'Nachricht an die Mannschaft', sub: esc(pkg.club.name) }) + `<main class="wrap view">
      <form data-form="vc-team" class="card stack">
        <label class="field" style="margin:0"><span>An</span><select name="team" class="input"><option value="">Alle freigegebenen Spieler (${pkg.players.filter(p => p.ch).length})</option>${pkg.teams.map(t => `<option value="${t.id}">${esc(t.name)} (${pkg.players.filter(p => p.teamId === t.id && p.ch).length})</option>`).join('')}</select></label>
        <textarea name="text" rows="4" maxlength="1000" class="input" placeholder="Nachricht an deine Spieler …"></textarea>
        <div class="row" style="gap:6px;flex-wrap:wrap">${['Bitte denkt an eure Trainingseinheit heute.', 'Wie lief euer Training diese Woche?', 'Bitte achtet auf die vollständige Durchführung eurer Pläne.'].map(t => `<button type="button" class="pill" style="white-space:normal;text-align:left" data-action="vc-quick" data-t="${esc(t)}">${esc(t)}</button>`).join('')}</div>
        <button class="btn btn-primary btn-big">${ic('chat', 20)} An alle senden</button></form>
      <div class="muted" style="font-size:12.5px;margin:10px 4px">Jeder Spieler bekommt die Nachricht einzeln in seine SWEAT4 App. Antworten sind dort nicht vorgesehen.</div></main>`;
  }
  async function coachSend(players, text, scope) {
    const pkg = cpkg(); if (!pkg) throw new Error('Keine Daten.');
    let n = 0, fail = 0;
    for (const p of players) {
      if (!p.ch) { fail++; continue; }
      try {
        const a = await pairAddr(p.ch), r = await rget(a, 'msg');
        let msgs = []; if (r && !r.missing && r.data) { const { p: d } = await dec(r.data, p.ch.k); if (d.revoked) { fail++; continue; } msgs = d.msgs || []; }
        msgs.push({ id: uid(), at: Date.now(), text, from: 'coach', coachId: pkg.coachId, coachName: pkg.coach.name, clubId: pkg.club.id, clubName: pkg.club.name, teamId: p.teamId, playerId: p.id, scope });
        await rput(a, 'msg', await enc({ kind: 'coach-msgs', pair: p.ch.pair, msgs: msgs.slice(-100) }, p.ch.k, { kind: 'coach-msgs', v: 1 }));
        (p.notify || []).forEach(ch => pushPing(ch, 'msg')); n++;
      } catch (e) { fail++; }
    }
    return { n, fail };
  }
  function renderCoach() {
    const route = location.hash.slice(1) || '/', p = route.split('/').filter(Boolean), app = document.getElementById('app');
    let html = null;
    if (!p.length) html = viewCoachHome();
    else if (p[0] === 'spieler') html = viewCoachPlayer(p[1]);
    else if (p[0] === 'team-nachricht') html = viewTeamMsg();
    else if (p[0] === 'rechtliches' && typeof viewLegal === 'function') html = viewLegal(p[1]);
    if (html == null) { if (p.length) { location.hash = '#/'; return; } html = viewCoachHome(); }
    const same = route === UI.lastRoute, y = scrollY; app.innerHTML = html; if (same) scrollTo(0, y); else scrollTo(0, 0); UI.lastRoute = route;
    if (!VR._cs || Date.now() - VR._cs > 60000) { VR._cs = Date.now(); VR.coachSync(false).then(ch => { if (ch) renderCoach(); }).catch(() => {}); }
  }
  VR.renderCoach = renderCoach;
  /* Vereinstrainer: einmal einrichten, danach angemeldet bleiben (30 Tage ohne Nutzung, höchstens 90 Tage) – das Handy selbst ist durch seine Sperre geschützt */
  VR.sessionCfg = () => { if (isCoach()) { SESSION.IDLE = 30 * 864e5; SESSION.MAX = 90 * 864e5; } };
  VR.viewLock = () => `<main class="wrap view lockv"><div class="home-logo">${LOGO_FULL}</div>
    <form data-form="unlock" class="card stack"><div class="row"><span class="accent">${ic('lock', 22)}</span><h2 style="font-size:19px">Vereinszugang</h2></div>
      <div class="muted" style="font-size:14px">Gib <b>dein eigenes Passwort</b> ein, das du beim Einrichten gewählt hast. Den Einmal-Code brauchst du nicht mehr.</div>
      <input name="code" type="password" class="input" placeholder="Dein Passwort" autocomplete="current-password" autofocus>
      <button class="btn btn-primary btn-big">Entsperren</button><div id="lock-err" class="down" style="font-size:14px"></div></form>
    <button class="btn btn-text btn-block" style="margin-top:10px" data-action="lock-forgot">Passwort vergessen?</button></main>`;
  const COACH = {
    'vc-refresh': async () => { try { const ch = await VR.coachSync(true); renderCoach(); toast(ch ? 'Aktualisiert ✓' : 'Alles aktuell ✓'); } catch (e) { toast(e.message); } },
    'vc-team-msg': () => go('/team-nachricht'),
    'vc-quick': el => { const t = el.closest('form').querySelector('textarea'); if (t) { t.value = el.dataset.t; t.focus(); } },
    'vc-lock': async () => { LOCK.locked = true; VR.K2 = null; await sessionEnd(); render(); },
    'vc-leave': async () => { const v = await promptDialog('Vereinszugang entfernen', { label: 'Alle Daten des Vereinszugangs werden von diesem Gerät gelöscht. Zum Bestätigen LÖSCHEN eintippen.', placeholder: 'LÖSCHEN', ok: 'Entfernen' });
      if (!v || !isDel(v)) return; VR.K2 = null; await sessionEnd(); await DB.replaceAll({}); PH.clear(); await loadAll(); LOCK.locked = false; go('/'); render(); },
    'vc-open-link': () => { const i = document.getElementById('vc-paste'), e = document.querySelector('.vc-err');
      const m = /#\/?(vereins-zugang\/[^\s"'<>]+)/.exec(String(i && i.value || '').trim());
      if (!m) { if (e) e.textContent = 'Das ist kein Vereins-Einladungslink.'; return; } location.hash = '/' + m[1]; },
  };
  async function onCoachSubmit(f, fd) {
    const k = f.dataset.form;
    if (k === 'vc-setup') return coachSetup(f, fd);
    if (!isCoach()) return;
    const text = String(fd.get('text') || '').trim(); if (!text) return toast('Bitte eine Nachricht eingeben.');
    const pkg = cpkg(); if (!pkg) return;
    const b = f.querySelector('button.btn-primary'); if (b) b.disabled = true;
    try {
      if (k === 'vc-msg') { const p = pkg.players.find(x => x.id === f.dataset.pid); const r = await coachSend(p ? [p] : [], text, 'single');
        if (r.n) { toast('Nachricht gesendet ✓'); f.reset(); loadSent(p); } else toast('Senden nicht möglich – Freigabe prüfen.'); }
      if (k === 'vc-team') { const t = String(fd.get('team') || ''); const ps = pkg.players.filter(p => !t || p.teamId === t);
        const r = await coachSend(ps, text, 'team'); toast(`An ${r.n} Spieler gesendet ✓${r.fail ? ` (${r.fail} nicht möglich)` : ''}`); if (r.n) go('/'); }
    } catch (e) { toast(e.message); }
    if (b) b.disabled = false;
  }

  /* =====================================================================
     Start
     ===================================================================== */
  const CSS = `.vr-logo{border-radius:12px;object-fit:cover;flex:none;display:inline-flex;align-items:center;justify-content:center;background:var(--surface-3);color:var(--gold);font-weight:800;font-size:20px}
  .vr-bar{height:8px;border-radius:99px;background:var(--surface-3);overflow:hidden;margin:8px 0 6px}.vr-bar i{display:block;height:100%;background:var(--gold);border-radius:99px}.vr-bar.warn i{background:#d08a3c}
  .vr-player{color:inherit;text-decoration:none}.vr-cm.unread{border-color:var(--gold)}
  .vr-weeks{display:flex;gap:6px;align-items:flex-end}.vr-wk{flex:1;text-align:center;font-size:12px}.vr-wk-b{position:relative;height:90px;background:var(--surface-2);border-radius:8px;overflow:hidden}
  .vr-wk-b i{position:absolute;left:0;right:0;bottom:0;background:var(--surface-3);border-radius:6px 6px 0 0}.vr-wk-b i.ok{background:var(--gold)}.vr-wk-b s{position:absolute;left:0;right:0;border-top:2px dashed var(--muted);opacity:.7}
  .vr-wk span{display:block;font-weight:700;margin-top:3px}.vr-wk small{color:var(--muted);font-size:10px}`;
  VR.boot = () => {
    if (VR.booted) return; VR.booted = true;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    ICONS.users = 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75';
    Object.assign(A, ADMIN, COACH);
    Object.keys(ADMIN).forEach(k => TRAINER_ONLY.add(k));
    // Vereinstrainer-Gerät: nur die eigenen Aktionen sind erlaubt (alles andere wird abgefangen)
    const COACH_OK = new Set([...Object.keys(COACH), 'modal-close', 'modal-bg', 'dlg', 'lang-set', 'lock-forgot', 'setup-copy-link']);
    document.addEventListener('click', ev => { const el = ev.target.closest('[data-action]'); if (el && isCoach() && !COACH_OK.has(el.dataset.action)) { ev.preventDefault(); ev.stopImmediatePropagation(); } }, true);
    document.addEventListener('submit', ev => { const f = ev.target, k = f.dataset && f.dataset.form; if (!k || !/^v[rc]-/.test(k)) return;
      ev.preventDefault(); ev.stopImmediatePropagation(); const fd = new FormData(f);
      if (k.startsWith('vr-')) { if (isClientMode() || isCoach()) return; onAdminSubmit(f, fd).catch(e => toast(e.message)); } else onCoachSubmit(f, fd).catch(e => toast(e.message)); }, true);
    document.addEventListener('change', async ev => { const t = ev.target;
      if (t.id === 'vr-logo-in' && t.files && t.files[0]) { try { VR.logoDraft = await shrinkLogo(t.files[0]); const p = document.getElementById('vr-logo-prev'); if (p) p.innerHTML = `<img src="${VR.logoDraft}" class="vr-logo" style="width:56px;height:56px">`; } catch (e) { toast('Bild konnte nicht geladen werden'); } return; }
      if (t.dataset.vrClubsel != null) { const box = document.getElementById('vr-teamchecks'); if (box) box.innerHTML = teamChecks(t.value, null); return; }
      if (t.dataset.vrClubsel2 != null) { const s = document.getElementById('vr-teamsel'); if (s) s.innerHTML = teamOpts(t.value); return; }
      if (t.dataset.vrRel) { if (isClientMode() || isCoach()) return; const c = S.clients.get(t.dataset.vrRel);
        try { await setRelease(c, t.dataset.coach, t.value); await VR.syncAll(); toast(t.value === 'on' ? 'Freigegeben ✓' : 'Gespeichert'); } catch (e) { toast(e.message); } render(); return; }
      if (t.dataset.vrField) { if (isClientMode() || isCoach()) return; const C = cfg(), co = C.coaches.find(x => x.id === t.dataset.id); if (!co) return;
        co.fields = { ...DEF_FIELDS, ...(co.fields || {}), [t.dataset.vrField]: t.checked }; save(C); log('coach-fields', { coachId: co.id, coach: co.name, info: (FIELDS.find(x => x[0] === t.dataset.vrField) || [])[1] + (t.checked ? ' an' : ' aus') });
        try { await VR.syncAll(); } catch (e) {} render(); toast('Gespeichert'); }
    });
    // Vereinstrainer: regelmäßig abgleichen
    setInterval(() => { if (isCoach() && !document.hidden && !LOCK.locked) VR.coachSync(false).then(ch => { if (ch) render(); }).catch(() => {}); }, 60000);
    document.addEventListener('visibilitychange', () => { if (isCoach() && !document.hidden && !LOCK.locked) VR.coachSync(false).then(ch => { if (ch) render(); }).catch(() => {}); });
  };
  function shrinkLogo(file) {
    return new Promise((res, rej) => { const img = new Image(), u = URL.createObjectURL(file);
      img.onload = () => { const s = 160, c = document.createElement('canvas'); c.width = c.height = s; const g = c.getContext('2d'), m = Math.min(img.width, img.height);
        g.fillStyle = '#fff'; g.fillRect(0, 0, s, s); g.drawImage(img, (img.width - m) / 2, (img.height - m) / 2, m, m, 0, 0, s, s); URL.revokeObjectURL(u); res(c.toDataURL('image/jpeg', 0.85)); };
      img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('Bild')); }; img.src = u; });
  }
})();
