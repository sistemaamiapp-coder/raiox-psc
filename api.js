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
  const POLL_EVERY_MS = 30000;

  // https://script.google.com/macros/s/<ID>/exec  (novo) ou /macros/<ID>/exec (legado)
  // Conta de empresa (Google Workspace) escreve o mesmo link com /a/<dominio>/ no
  // meio. Sem aceitar essa forma, o tecnico cola o endereco certo e o sistema fica
  // silenciosamente salvando sozinho, sem avisar que o banco nao foi ligado.
  const APPS_SCRIPT = /^https?:\/\/script\.google\.com\/(?:a\/[^/?#\s]+\/)?macros\/(?:s\/)?[\w-]+\/exec$/;
  const LOCAL_TEST = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[\w./-]*exec$/;

  function usableUrl(value) {
    const url = String(value || '').trim();
    if (!url || /SUBSTITUA/i.test(url)) return '';
    return APPS_SCRIPT.test(url) || LOCAL_TEST.test(url) ? url : '';
  }

  const baked = (typeof RaioXConfig !== 'undefined' && RaioXConfig) || {};
  const API_URL = usableUrl(baked.sheetsUrl);
  const CONFIGURED = String(baked.sheetsUrl || '').trim();
  const TOKEN = baked.token || '';

  const sync = {
    enabled: !!API_URL,
    url: API_URL,
    // O que foi escrito no index.html, mesmo quando o formato não foi aceito.
    // Sem isto, um link colado pela metade é igual a "ninguém ligou o banco":
    // a tela diz "modo neste navegador" e ninguém desconfia do paste.
    configured: CONFIGURED,
    lastSync: null,
    // A fila já existia antes desta aba abrir. O campo não pode nascer zerado:
    // quem lê `sync.pending` direto veria "nada pendente" numa mesa com fila.
    pending: loadQueue().length,
    inflight: false,
    device: 'Computador'
  };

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
      if (data && data.error) {
        // "erro" que veio de dentro da planilha é resposta, não apagão: repetir a
        // mesma ordem nunca vai passar. Sem essa marca a fila para atrás do
        // primeiro pedido impossível e nada mais sobe naquele computador.
        const rejected = new Error(data.error);
        rejected.retryable = false;
        rejected.kind = 'recusa';
        throw rejected;
      }
      // Corpo que não é JSON: o endereço abriu e pôde ser lido, mas não é um script
      // respondendo. Não é cabo solto, e chamar de "sem conexão" manda o técnico
      // olhar a rede em vez da tela "Implantar". Só chega aqui o que o navegador
      // consegue ler: um "/exec" inexistente e a tela de login do Google chegam sem
      // Access-Control-Allow-Origin (medido no host real pelos dois lados: 404,
      // text/html, nenhum cabeçalho access-control) e caem no ramo de rede logo abaixo.
      const errado = new Error(response.ok ? 'resposta inválida da planilha' : `erro ${response.status} da planilha`);
      errado.kind = 'implantacao';
      throw errado;
    })).catch(err => {
      // Sem tipo aqui é o navegador dizendo que não chegou resposta nenhuma: cabo,
      // wi-fi, DNS. É a única falha que merece o rótulo de "sem conexão".
      if (err && !err.kind) err.kind = 'rede';
      throw err;
    }).finally(() => {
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
  // Recusa definitiva do banco: o alvo já não existe, porque outra mesa apagou
  // enquanto este computador estava sem rede. Repetir nunca vai passar, e guardar
  // isso na fila trava para sempre os lançamentos seguintes. Cadastro não entra
  // aqui de jeito nenhum — perder um exame é pior do que a fila parada. O que
  // sobra de um registro apagado fica na aba Lixeira da planilha.
  const DEAD_END = {
    update: ['registro_nao_encontrado'],
    delete: ['registro_nao_encontrado'],
    'delete-exam': ['registro_nao_encontrado', 'exame_nao_encontrado']
  };

  function isDeadEnd(payload, err) {
    const motivos = payload && DEAD_END[payload.action];
    return !!err && err.retryable === false && !!motivos && motivos.indexOf(err.message) >= 0;
  }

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

  function enqueue(action, err) {
    if (isDeadEnd(action, err)) return;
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
      const head = list[0].action;
      return request(head).then(() => {
        saveQueue(loadQueue().slice(1));
        sent++;
        return step();
      }, err => {
        if (isDeadEnd(head, err)) {
          // descarta só esse pedido impossível e segue com o resto da fila
          saveQueue(loadQueue().slice(1));
          return step();
        }
        return sent;
      });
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
      // Junta o que esta mesa lançou e a planilha ainda não recebeu antes de
      // espelhar: assim a linha pendente sobrevive ao voto e a um F5 no meio do
      // plantão, e não fica só remendada na tela.
      const onSheet = new Set(list.map(row => row.id));
      queuedRecords().forEach(row => {
        if (!onSheet.has(row.id)) list.push(row);
      });
      mirrorLocally(list);
      sync.lastSync = Date.now();
      sync.pending = loadQueue().length;
      if (!settings.background) notify();
      return { ok: true, records: list, device: data.device || sync.device };
    }, err => ({
      ok: false,
      error: err && err.message ? err.message : 'falha na planilha',
      kind: (err && err.kind) || 'rede'
    }));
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
    }, err => {
      enqueue({ action: 'update', record }, err);
      return null;
    });
  }

  function removeExam(recordId, examId) {
    return request({ action: 'delete-exam', id: recordId, examId }).then(data => {
      sync.pending = loadQueue().length;
      notify();
      return toRecord(data.record);
    }, err => {
      enqueue({ action: 'delete-exam', id: recordId, examId }, err);
      return null;
    });
  }

  function remove(id) {
    return request({ action: 'delete', id }).then(() => {
      sync.pending = loadQueue().length;
      notify();
      return true;
    }, err => {
      enqueue({ action: 'delete', id }, err);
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

  // Os cadastros desta mesa que ainda esperam envio. A leitura devolve a lista da
  // planilha sem eles, e uma tela que perde o exame recém-digitado faz o técnico
  // cadastrar duas vezes. Só criação entra aqui: edição de linha que já está na
  // lista é aplicada quando sobe, e exclusão não tem linha para segurar.
  function queuedRecords() {
    const out = [];
    loadQueue().forEach(item => {
      const payload = item && item.action;
      if (payload && payload.action === 'create' && payload.record && payload.record.id) {
        out.push(toRecord(payload.record));
      }
    });
    return out;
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
      // O item da fila enrola o payload: item.action é { action: 'create', record }.
      // Lasso, este filtro nunca casa e a colheita reenvia o que já está aguardando.
      const queued = new Set(loadQueue()
        .filter(item => item.action && item.action.action === 'create' && item.action.record)
        .map(item => String(item.action.record.id)));
      const missing = local.map(toRecord).filter(r => r.id && !onSheet.has(r.id) && !queued.has(r.id));
      if (!missing.length) return 0;
      missing.forEach(r => enqueue({ action: 'create', record: r }));
      return flush().then(() => missing.length);
    }, () => 0);
  }

  function start() {
    if (!sync.enabled) return;
    // A tela do plantao fica atras de outra janela ou em segundo monitor, e ai o
    // navegador marca a pagina como oculta. Parar de ler deixava essa tela parada
    // no tempo; ela continua acompanhando no ritmo que o navegador permite.
    const poll = () => {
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
    pendingCount,
    queuedRecords
  };
})();
