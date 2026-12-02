import { authorize } from './lib/auth.js';
import { getStore } from '@netlify/blobs';
import { licenseStore } from './lib/licenze.js';

// Sequenza di default se lo studio non ne sceglie una diversa per il singolo preventivo
// (vedi sanitizeSequenceDays): promemoria dopo 3, 7 e 14 giorni dall'attivazione.
const DEFAULT_SEQUENCE_DAYS = [3, 7, 14];

function addDaysIso(fromIso, days) {
  const d = new Date(fromIso);
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

// Lo studio può personalizzare, per ogni preventivo/cliente, dopo quanti giorni mandare ogni
// promemoria (o disattivarne alcuni), dal box "Promemoria automatici" nell'editor del
// preventivo. Qui si valida quanto arriva dal client: solo numeri interi tra 1 e 120 giorni,
// in ordine crescente; un array vuoto è valido e significa "nessun promemoria automatico, solo
// tracciamento" (lo studio ha deselezionato tutti e tre). Se il campo manca o non è un array
// (versioni precedenti del client, o chiamata diretta all'API) si usa la sequenza di default.
function sanitizeSequenceDays(input) {
  if (!Array.isArray(input)) return DEFAULT_SEQUENCE_DAYS;
  const days = input
    .map((d) => Math.trunc(Number(d)))
    .filter((d) => Number.isFinite(d) && d > 0 && d <= 120);
  return Array.from(new Set(days)).sort((a, b) => a - b);
}

// Allegati PDF dell'email di invio (preventivo + lettera di incarico + eventuali PDF scelti dallo studio).
// Limiti: massimo 5 file, solo PDF, massimo 4 MB di PDF in tutto (il base64 pesa circa un terzo in più e
// la richiesta alla Netlify Function ha un limite di circa 6 MB). Gli allegati non vengono salvati.
const MAX_ATTACH_FILES = 5;
const MAX_ATTACH_BYTES = 4 * 1024 * 1024;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

// Dimensione decodificata del base64, oppure -1 se il contenuto non è base64 valido.
function base64DecodedSize(b64) {
  const clean = b64.replace(/\s/g, '');
  if (!clean.length || clean.length % 4 !== 0 || !B64_RE.test(clean)) return -1;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return (clean.length / 4) * 3 - pad;
}

// Nome file ripulito (senza accenti né caratteri strani), sempre con estensione .pdf; se il nome
// compare più volte nello stesso invio si aggiunge un numero: "Offerta (2).pdf".
function cleanAttachmentName(name, used) {
  let base = String(name || '').replace(/\.pdf$/i, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  base = base.replace(/[^A-Za-z0-9 ._-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  if (!base) base = 'allegato';
  let candidate = base + '.pdf';
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base} (${n}).pdf`;
    n += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

// Valida gli allegati arrivati dal client (attachments[] e il singolo attachment della lettera di incarico).
// Ritorna { error, reason } se non vanno bene, altrimenti { list } pronti per Resend.
function validateAttachments(body) {
  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    return { error: 'attachments_invalid', reason: 'formato allegati non valido' };
  }
  const raw = [...(Array.isArray(body.attachments) ? body.attachments : []), ...(body.attachment ? [body.attachment] : [])];
  if (raw.length > MAX_ATTACH_FILES) {
    return { error: 'attachments_invalid', reason: `troppi file: massimo ${MAX_ATTACH_FILES}` };
  }
  const used = new Set();
  const list = [];
  let totalBytes = 0;
  for (const item of raw) {
    if (!item || typeof item.filename !== 'string' || typeof item.contentBase64 !== 'string' || !item.contentBase64) {
      return { error: 'attachments_invalid', reason: 'allegato incompleto' };
    }
    if (!/\.pdf$/i.test(item.filename)) {
      return { error: 'attachments_invalid', reason: `"${item.filename}" non è un PDF: si possono allegare solo file .pdf` };
    }
    const size = base64DecodedSize(item.contentBase64);
    if (size < 0) {
      return { error: 'attachments_invalid', reason: `"${item.filename}" non è un file valido` };
    }
    // I PDF iniziano con "%PDF": in base64 diventa "JVBERi0".
    if (!item.contentBase64.startsWith('JVBERi0')) {
      return { error: 'attachments_invalid', reason: `"${item.filename}" non sembra un PDF` };
    }
    totalBytes += size;
    list.push({ filename: cleanAttachmentName(item.filename, used), content: item.contentBase64.replace(/\s/g, '') });
  }
  if (totalBytes > MAX_ATTACH_BYTES) {
    return { error: 'attachments_invalid', reason: 'allegati troppo grandi: in tutto massimo 4 MB di PDF. Riduci o comprimi i file e riprova.' };
  }
  return { list };
}

// null quando la sequenza è vuota (nessun promemoria automatico scelto per questo preventivo):
// il follow-up resta attivo per tracciare apertura/click/firma, ma followup-cron.js non ha
// nulla da inviare (step < sequenceDays.length è già falso con lunghezza 0).
function nextDueForSequence(fromIso, sequenceDays) {
  return sequenceDays.length ? addDaysIso(fromIso, sequenceDays[0]) : null;
}

// Follow-up "di presentazione": parte dalla richiesta (lead) prima che esista un preventivo.
// quoteRef è 'pres_<leadId>', quindi non si scontra mai con i numeri di preventivo. linkUrl è la
// pagina pubblica della presentazione, usata anche nei promemoria automatici (followup-cron.js).
function presentationFields(f) {
  if (f.kind !== 'presentazione') return {};
  let linkUrl = '';
  try { linkUrl = f.linkUrl ? new URL(String(f.linkUrl)).href : ''; } catch (e) { linkUrl = ''; }
  return { kind: 'presentazione', leadId: String(f.leadId || ''), linkUrl };
}

// Quando parte il follow-up del preventivo di una richiesta, quello della presentazione
// precedente si chiude: il cliente non deve ricevere due sequenze di promemoria insieme.
function supersedePresentation(list, f, nowIso) {
  if (f.kind === 'presentazione' || !f.leadId) return;
  list.forEach((x) => {
    if (x.kind === 'presentazione' && x.leadId === String(f.leadId) && x.active) {
      x.active = false;
      x.events.push({ type: 'sostituito_da_preventivo', at: nowIso });
    }
  });
}

export default async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'method not allowed' }), { status: 405 });
  }

  let body;
  try {
    body = await req.json();
  } catch (err) {
    return new Response(JSON.stringify({ error: 'invalid body' }), { status: 400 });
  }

  // Accesso: sessione (email + password) o, finché lo studio non attiva i login, chiave di licenza.
  const auth = await authorize(body, 'followups');
  if (auth.error) return auth.error;
  body.key = auth.key;

  const key = (body.key || '').trim().toUpperCase();
  if (!key) {
    return new Response(JSON.stringify({ error: 'missing key' }), { status: 400 });
  }

  const licenses = licenseStore();
  const license = await licenses.get(key, { type: 'json' });
  if (!license || license.status !== 'active') {
    return new Response(JSON.stringify({ error: 'invalid_license' }), { status: 401 });
  }

  const followupsStore = getStore('followups');
  const list = (await followupsStore.get(key, { type: 'json', consistency: 'strong' })) || [];

  if (body.action === 'list') {
    return new Response(JSON.stringify({ followups: list }), { status: 200 });
  }

  if (body.action === 'start') {
    const f = body.followup || {};
    if (!f.quoteRef || !f.clienteEmail) {
      return new Response(JSON.stringify({ error: 'missing_fields' }), { status: 400 });
    }
    const now = new Date().toISOString();
    const sequenceDays = sanitizeSequenceDays(f.sequenceDays);
    const entry = {
      id: 'fu_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
      quoteRef: f.quoteRef,
      numero: f.numero || '',
      clienteNome: f.clienteNome || '',
      clienteEmail: f.clienteEmail,
      oggetto: f.oggetto || '',
      totale: f.totale || '',
      ...presentationFields(f),
      status: 'freddo',
      step: 0,
      active: true,
      startedAt: now,
      sequenceDays,
      nextDueAt: nextDueForSequence(now, sequenceDays),
      events: [{ type: 'attivato', at: now }]
    };
    supersedePresentation(list, f, now);
    // Se esisteva già un follow-up per lo stesso preventivo, lo sostituisce (si riparte da zero).
    const filtered = list.filter(x => x.quoteRef !== f.quoteRef);
    filtered.push(entry);
    await followupsStore.setJSON(key, filtered);
    return new Response(JSON.stringify({ ok: true, followup: entry }), { status: 200 });
  }

  if (body.action === 'send') {
    const f = body.followup || {};
    if (!f.quoteRef || !f.clienteEmail || !f.html) {
      return new Response(JSON.stringify({ error: 'missing_fields' }), { status: 400 });
    }

    const dataStore = getStore('studio-data');
    const studioData = await dataStore.get(key, { type: 'json' });
    const settings = (studioData && studioData.studioSettings) || {};
    const resendKey = settings.resendApiKey;
    const fromEmail = settings.resendFromEmail;
    const fromName = settings.resendFromName || settings.nome || 'Studio';
    if (!resendKey || !fromEmail) {
      return new Response(JSON.stringify({ error: 'email_not_configured' }), { status: 400 });
    }

    const checked = validateAttachments(body);
    if (checked.error) {
      return new Response(JSON.stringify(checked), { status: 400 });
    }
    const attachments = checked.list;

    const now = new Date().toISOString();
    const sequenceDays = sanitizeSequenceDays(f.sequenceDays);
    let entry = list.find((x) => x.quoteRef === f.quoteRef);
    if (!entry) {
      entry = {
        id: 'fu_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
        quoteRef: f.quoteRef,
        numero: f.numero || '',
        clienteNome: f.clienteNome || '',
        clienteEmail: f.clienteEmail,
        oggetto: f.oggetto || '',
        totale: f.totale || '',
        ...presentationFields(f),
        status: 'freddo',
        step: 0,
        active: true,
        startedAt: now,
        sequenceDays,
        nextDueAt: nextDueForSequence(now, sequenceDays),
        events: []
      };
      list.push(entry);
    } else {
      // Un nuovo invio del preventivo riparte con il conteggio dei promemoria automatici,
      // ma mantiene tutta la cronologia eventi precedente. La sequenza scelta in questo invio
      // (anche se diversa da quella di un'eventuale attivazione precedente) è quella che vale
      // da qui in avanti.
      entry.clienteEmail = f.clienteEmail;
      entry.clienteNome = f.clienteNome || entry.clienteNome;
      entry.numero = f.numero || entry.numero;
      entry.oggetto = f.oggetto || entry.oggetto;
      entry.totale = f.totale || entry.totale;
      Object.assign(entry, presentationFields(f));
      entry.step = 0;
      entry.active = true;
      entry.startedAt = now;
      entry.sequenceDays = sequenceDays;
      entry.nextDueAt = nextDueForSequence(now, sequenceDays);
    }

    supersedePresentation(list, f, now);
    const isPres = f.kind === 'presentazione';
    const subject = f.subject || (isPres ? 'La nostra presentazione' : `Preventivo${f.numero ? ' n. ' + f.numero : ''}`);
    // Allegato PDF opzionale (copia del preventivo da conservare): generato lato client
    // (buildQuotePdfBase64 in index.html) e passato qui come base64 grezzo, nel formato
    // atteso dall'API Resend (`attachments[].content`). La firma resta sempre tramite il
    // link online, mai tramite questo allegato.
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resendKey}`
        },
        body: JSON.stringify({
          from: `${fromName} <${fromEmail}>`,
          to: f.clienteEmail,
          subject,
          html: f.html,
          ...(attachments.length ? { attachments } : {}),
          tags: [
            { name: 'followup_id', value: entry.id },
            { name: 'license_key', value: key.toLowerCase() }
          ]
        })
      });
      if (!res.ok) {
        const detail = await res.text();
        return new Response(JSON.stringify({ error: 'send_failed', detail }), { status: 502 });
      }
    } catch (e) {
      return new Response(JSON.stringify({ error: 'send_failed', detail: String(e) }), { status: 502 });
    }

    entry.events.push({ type: isPres ? 'inviato_presentazione' : 'inviato_preventivo', at: now, allegati: attachments.length });
    await followupsStore.setJSON(key, list);
    return new Response(JSON.stringify({ ok: true, followup: entry }), { status: 200 });
  }

  // Email "di servizio" legata a un preventivo (es. riepilogo pagamenti con il pulsante per pagare):
  // parte dall'account Resend dello studio ma non crea né modifica il follow-up automatico.
  if (body.action === 'sendNotice') {
    const { to, subject, html } = body;
    if (!to || !subject || !html) {
      return new Response(JSON.stringify({ error: 'missing_fields' }), { status: 400 });
    }
    const dataStore = getStore('studio-data');
    const studioData = await dataStore.get(key, { type: 'json' });
    const settings = (studioData && studioData.studioSettings) || {};
    const resendKey = settings.resendApiKey;
    const fromEmail = settings.resendFromEmail;
    const fromName = settings.resendFromName || settings.nome || 'Studio';
    if (!resendKey || !fromEmail) {
      return new Response(JSON.stringify({ error: 'email_not_configured' }), { status: 400 });
    }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resendKey}` },
        body: JSON.stringify({
          from: `${fromName} <${fromEmail}>`,
          to, subject, html,
          tags: [{ name: 'license_key', value: key.toLowerCase() }, { name: 'kind', value: 'notice' }]
        })
      });
      if (!res.ok) {
        const detail = await res.text();
        return new Response(JSON.stringify({ error: 'send_failed', detail }), { status: 502 });
      }
    } catch (e) {
      return new Response(JSON.stringify({ error: 'send_failed', detail: String(e) }), { status: 502 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }

  if (body.action === 'updateStatus') {
    const { followupId, newStatus } = body;
    const entry = list.find(x => x.id === followupId);
    if (!entry) {
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    }
    const now = new Date().toISOString();
    const stopStatuses = ['risposto', 'accettato', 'rifiutato', 'non_interessato', 'disattivato'];
    entry.events.push({ type: newStatus, at: now });
    if (stopStatuses.includes(newStatus)) {
      entry.active = false;
      // Lo stato scelto resta visibile (prima cambiava solo per "accettato" e il resto sembrava non salvato).
      entry.status = newStatus === 'accettato' ? 'convertito' : newStatus;
    }
    entry.aggiornatoAt = now;
    await followupsStore.setJSON(key, list);
    return new Response(JSON.stringify({ ok: true, followup: entry }), { status: 200 });
  }

  // Elimina il follow-up (es. email inviata per sbaglio): spariscono dalla lista e i promemoria
  // automatici si fermano. L'email già partita ovviamente non si può richiamare.
  if (body.action === 'delete') {
    const { followupId } = body;
    if (!followupId) {
      return new Response(JSON.stringify({ error: 'missing_fields' }), { status: 400 });
    }
    const fresh = (await followupsStore.get(key, { type: 'json', consistency: 'strong' })) || [];
    const filtered = fresh.filter(x => x.id !== followupId);
    if (filtered.length === fresh.length) {
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    }
    await followupsStore.setJSON(key, filtered);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }

  // Riporta un follow-up concluso (accettato/rifiutato/disattivato...) in "da seguire".
  if (body.action === 'reopen') {
    const { followupId } = body;
    const fresh = (await followupsStore.get(key, { type: 'json', consistency: 'strong' })) || [];
    const entry = fresh.find(x => x.id === followupId);
    if (!entry) {
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    }
    entry.active = true;
    const opens = (entry.events || []).filter(e => e.type === 'aperto').length;
    const clicks = (entry.events || []).filter(e => e.type === 'cliccato').length;
    entry.status = (clicks >= 2 || opens >= 3) ? 'caldo' : clicks >= 1 ? 'attivo' : opens >= 1 ? 'interessato' : 'freddo';
    entry.events = entry.events || [];
    entry.events.push({ type: 'riaperto', at: new Date().toISOString() });
    await followupsStore.setJSON(key, fresh);
    return new Response(JSON.stringify({ ok: true, followup: entry }), { status: 200 });
  }

  return new Response(JSON.stringify({ error: 'unknown_action' }), { status: 400 });
};
