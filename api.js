/* ============================================================
   Camada de banco central (planilha Google)
   - A planilha é a fonte de verdade; o navegador é só espelho
   - O número sequencial é reservado no servidor, então dois
     computadores nunca recebem o mesmo número
   - Sem internet o cadastro entra numa fila local e envia sozinho
   ============================================================ */
/* global RaioXConfig */
(() => {
  'use strict';

  const RECORDS_KEY = 'raiox.records.v1';
  const QUEUE_KEY = 'raiox.syncqueue.v1';
  const DEVICE_KEY = 'raiox.device.v1';
  const CONN_KEY = 'raiox.connection.v1';
  const POLL_EVERY_MS = 90000;

  // https://script.google.com/macros/s/<ID>/exec  (novo) ou /macros/<ID>/exec (legado)
  const APPS_SCRIPT = /^https?:\/\/script\.google\.com\/macros\/(?:s\/)?[\w-]+\/exec$/;
  const LOCAL_TEST = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[\w./-]*exec$/;

  function usableUrl(value) {
    const url = String(value || '').trim();
    if (!url || /SUBSTITUA/i.test(url)) return '';
    return APPS_SCRIPT.test(url) || LOCAL_TEST.test(url) ? url : '';
  }

  function storedConnection() {
    try {
      const raw = localStorage.getItem(CONN_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      const url = parsed && usableUrl(parsed.url);
      if (url) return { url: url, token: String(parsed.token || '') };
    } catch (err) { /* ignora */ }
    return null;
  }

  const baked = (typeof RaioXConfig !== 'undefined' && RaioXConfig) || {};
  const saved = storedConnection();
  const API_URL = (saved && saved.url) || usableUrl(baked.sheetsUrl);
  const TOKEN = (saved && saved.token) || baked.token || '';

  const sync = {
    enabled: !!API_URL,
    url: API_URL,
    lastSync: null,
    pending: 0,
    inflight: false,
    device: 'Computador'
  };

  function setConnection(url, token) {
    const clean = usableUrl(url);
    if (!clean) return { ok: false, error: 'endereço inválido: copie o link do Apps Script que termina em /exec' };
    localStorage.setItem(CONN_KEY, JSON.stringify({ url: clean, token: String(token || '').trim() }));
    return { ok: true };
  }

  function clearConnection() {
    localStorage.removeItem(CONN_KEY);
  }

  function loadDevice() {
    try {
      const saved = localStorage.getItem(DEVICE_KEY);
      if (saved) return saved;
      const value = `Computador ${Math.floor(1000 + Math.random() * 9000)}`;
      localStorage.setItem(DEVICE_KEY, value);
      return value;
    } catch (err) {
      return 'Computador';
    }
  }

  sync.device = loadDevice();

  // Content-Type texto/plain evita o "preflight" que o Apps Script não responde.
  function request(payload, timeoutMs) {
    if (!sync.enabled) return Promise.reject(new Error('planilha não configurada'));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 25000);
    const url = `${sync.url}?r=${Math.random().toString(36).slice(2, 10)}`;
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ token: TOKEN, device: sync.device }, payload)),
      redirect: 'follow',
      signal: controller.signal
    }).then(response => response.text().then(text => {
      let data = null;
      try { data = JSON.parse(text); } catch (err) { data = null; }
      if (data && data.ok) return data;
      if (data && data.error) throw new Error(data.error);
      throw new Error(response.ok ? 'resposta inválida da planilha' : `erro ${response.status} da planilha`);
    })).finally(() => {
      clearTimeout(timer);
    });
  }

  // A planilha devolve "exams" como lista; importações antigas chegam em texto JSON.
  function parseExams(value) {
    let list = value;
    if (typeof list === 'string') {
      try { list = JSON.parse(list || '[]'); } catch (err) { list = []; }
    }
    if (!Array.isArray(list)) return [];
    return list.map((ex, i) => ({
      id: String((ex && ex.id) || `ex${i + 1}`),
      type: String((ex && ex.type) || '').trim(),
      time: String((ex && ex.time) || '').trim()
    })).filter(ex => ex.type);
  }

  function toRecord(row) {
    const seq = Number(row.seq);
    return {
      id: String(row.id || ''),
      seq: Number.isFinite(seq) && seq > 0 ? seq : null,
      date: String(row.date || ''),
      time: String(row.time || ''),
      bam: String(row.bam || ''),
      patient: String(row.patient || ''),
      patientType: row.patientType === 'internado' ? 'internado' : 'emergencia',
      technician: String(row.technician || ''),
      notes: String(row.notes || ''),
      exams: parseExams(row.exams)
    };
  }

  function mirrorLocally(list) {
    try { localStorage.setItem(RECORDS_KEY, JSON.stringify(list)); } catch (err) { /* cota */ }
  }

  /* ---------------- fila para computador sem internet ---------------- */
  function loadQueue() {
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      return [];
    }
  }

  function saveQueue(list) {
    sync.pending = list.length;
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(list)); } catch (err) { /* cota */ }
    notify();
  }

  function enqueue(action) {
    const list = loadQueue();
    list.push({ action, at: Date.now() });
    saveQueue(list);
  }

  function flush() {
    if (!sync.enabled || sync.inflight) return Promise.resolve(0);
    sync.inflight = true;
    let sent = 0;
    const step = () => {
      const list = loadQueue();
      if (!list.length) return Promise.resolve(sent);
      return request(list[0].action).then(() => {
        saveQueue(loadQueue().slice(1));
        sent++;
        return step();
      }).catch(() => sent);
    };
    return step().then(count => {
      sync.inflight = false;
      notify();
      return count;
    }, () => {
      sync.inflight = false;
      notify();
      return sent;
    });
  }

  function notify() {
    window.dispatchEvent(new CustomEvent('raiox:sync-state'));
  }

  /* ---------------- operações ---------------- */
  function refresh(options) {
    const settings = options || {};
    return request({ action: 'list' }).then(data => {
      const list = (data.records || []).map(toRecord);
      mirrorLocally(list);
      sync.lastSync = Date.now();
      sync.pending = loadQueue().length;
      if (!settings.background) notify();
      return { ok: true, records: list, device: data.device || sync.device };
    }, err => ({ ok: false, error: err && err.message ? err.message : 'falha na planilha' }));
  }

  function create(draft) {
    return request({ action: 'create', record: draft }).then(data => {
      sync.pending = loadQueue().length;
      notify();
      return toRecord(data.record);
    }, () => {
      enqueue({ action: 'create', record: draft });
      return null;
    });
  }

  function update(record) {
    return request({ action: 'update', record }).then(data => {
      sync.pending = loadQueue().length;
      notify();
      return toRecord(data.record);
    }, () => {
      enqueue({ action: 'update', record });
      return null;
    });
  }

  function removeExam(recordId, examId) {
    return request({ action: 'delete-exam', id: recordId, examId }).then(data => {
      sync.pending = loadQueue().length;
      notify();
      return toRecord(data.record);
    }, () => {
      enqueue({ action: 'delete-exam', id: recordId, examId });
      return null;
    });
  }

  function remove(id) {
    return request({ action: 'delete', id }).then(() => {
      sync.pending = loadQueue().length;
      notify();
      return true;
    }, () => {
      enqueue({ action: 'delete', id });
      return false;
    });
  }

  function reset(month) {
    return request({ action: 'reset', month }).then(() => true, () => false);
  }

  function importRecords(list) {
    return request({ action: 'import', records: list }, 120000)
      .then(data => Number(data.added) || 0);
  }

  function pendingCount() {
    return loadQueue().length;
  }

  // Registros feitos neste computador antes de conectar a planilha sobem na primeira
  // oportunidade. A planilha trata o reenvio pelo mesmo ID, então nada se duplica.
  function harvestLocal() {
    if (!sync.enabled) return Promise.resolve(0);
    let local = [];
    try {
      const raw = localStorage.getItem(RECORDS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) local = parsed;
    } catch (err) {
      local = [];
    }
    if (!local.length) return Promise.resolve(0);
    return request({ action: 'list' }).then(data => {
      const onSheet = new Set((data.records || []).map(row => String(row.id || '')));
      const queued = new Set(loadQueue()
        .filter(item => item.action === 'create' && item.record)
        .map(item => String(item.record.id)));
      const missing = local.map(toRecord).filter(r => r.id && !onSheet.has(r.id) && !queued.has(r.id));
      if (!missing.length) return 0;
      missing.forEach(r => enqueue({ action: 'create', record: r }));
      return flush().then(() => missing.length);
    }, () => 0);
  }

  function start() {
    if (!sync.enabled) return;
    const poll = () => {
      if (document.visibilityState === 'hidden') return;
      flush().then(sent => {
        refresh({ background: true }).then(result => {
          if (!result.ok) return;
          window.dispatchEvent(new CustomEvent('raiox:data', { detail: result }));
          return sent;
        });
      });
    };
    setInterval(poll, POLL_EVERY_MS);
    window.addEventListener('online', poll);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') poll();
    });
  }

  window.RaioXSync = {
    sync,
    setConnection,
    clearConnection,
    refresh,
    start,
    flush,
    create,
    update,
    remove,
    removeExam,
    reset,
    importRecords,
    harvestLocal,
    pendingCount
  };
})();
