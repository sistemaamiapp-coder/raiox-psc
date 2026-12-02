/**
 * Raio-X PSC - Banco de dados na planilha Google
 * Copie este arquivo inteiro para Extensions > Apps Script da planilha,
 * troque o valor de CONFIG.TOKEN pela mesma chave que esta no index.html do
 * sistema, salve e publique como App da Web. O endereco que o Google mostra
 * depois de publicar termina em /exec: e esse endereco, junto com a opcao
 * marcada em "Quem pode acessar", que o sistema precisa conhecer.
 *
 * A planilha passa a ser a fonte de verdade: qualquer computador que
 * abrir o sistema le e escreve nestas abas, entao apagar os dados de um
 * navegador nao elimina mais nenhum exame.
 */

var CONFIG = {
  // Placeholder de proposito: este repo e publico, e uma segunda copia da chave aqui
  // fica permanente no historico do git mesmo depois de trocar o valor. O index.html
  // carrega o valor de verdade porque e a pagina que manda a chave no pedido; se esta
  // linha nao for preenchida, a bolha do sistema diz "Chave da planilha nao bate".
  TOKEN: '<COLE_AQUI_A_CHAVE_DO_INDEX_HTML>',
  SHEET_RECORDS: 'Exames',            // aba com os registros
  SHEET_TRASH: 'Lixeira',             // aba com o que foi excluido
  SHEET_CONFIG: 'Config',             // contadores e estado
  FUSE_HOURS: 3,                      // janela sem perguntar de novo
  TIMEZONE: 'America/Sao_Paulo',
  OP_HOUR: 7                          // plantao de 07:00 as 07:00
};

var HEADERS = [
  'ID', 'N', 'Data', 'Hora', 'Plantao', 'Mes', 'Paciente', 'BAM',
  'Tipo de paciente', 'Tecnico', 'Exames', 'Qtde exames',
  'Lista de exames (JSON)', 'Observacoes', 'Computador',
  'Registrado em', 'Atualizado em'
];

var TRASH_HEADERS = HEADERS.concat(['Removido em', 'Removido por']);

/* ----------------__ BOOTSTRAP ----------------*/

/**
 * O banco so entrega registros pelo POST autenticado. Um App da Web aceita GET
 * no mesmo endereco, e uma lista de pacientes do pronto-socorro nao pode sair
 * de um GET aberto na barra do navegador.
 */
function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || 'ping';
  if (action === 'ping') return respond_({ ok: true, service: 'raiox-psc-sheet-db', time: nowIso_() });
  return respond_({ ok: false, error: 'leitura_so_por_post' }, 405);
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return respond_({ ok: false, error: 'json_invalido' }, 400);
  }

  // "sem_autorizacao" e contrato com a pagina: app.js so mostra "Chave da planilha não
  // bate" quando o erro vem escrito exatamente assim; renomear aqui sem trocar la faz
  // a tela culpar a rede por um problema de chave.
  if (!body.token || String(body.token) !== CONFIG.TOKEN) {
    return respond_({ ok: false, error: 'sem_autorizacao' }, 403);
  }

  var action = String(body.action || '');
  try {
    if (action === 'list') return respond_(listAll_());
    if (action === 'create') return respond_(withLock_('raiox-seq', function () { return create_(body); }));
    if (action === 'update') return respond_(withLock_('raiox-seq', function () { return update_(body); }));
    if (action === 'delete') return respond_(remove_(body));
    if (action === 'delete-exam') return respond_(removeExam_(body));
    if (action === 'reset') return respond_(withLock_('raiox-seq', function () { return resetSequence_(body); }));
    if (action === 'import') return respond_(importBulk_(body));
    return respond_({ ok: false, error: 'acao_desconhecida' }, 400);
  } catch (err) {
    return respond_({ ok: false, error: String(err && err.message ? err.message : err) }, 500);
  }
}

/**
 * Numeracao e escrita de registro acontecem sob trava: dois computadores
 * lancando no mesmo segundo nunca recebem o mesmo numero.
 */
function withLock_(name, fn) {
  var lock = LockService.getScriptLock(name);
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/* ----------------__ ACOES ----------------*/

function listAll_() {
  var sheet = recordsSheet_();
  var last = sheet.getLastRow();
  var records = [];
  if (last < 2) return { ok: true, records: records, serverTime: nowIso_() };

  var values = sheet.getRange(2, 1, last - 1, HEADERS.length).getValues();
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (!row[0]) continue;
    records.push(rowToRecord_(row));
  }
  return { ok: true, records: records, serverTime: nowIso_() };
}

function create_(body) {
  var input = body.record || {};
  var sheet = recordsSheet_();
  var existing = findRowIndex_(sheet, String(input.id || ''));
  if (existing > 0) {
    // mesmo cadastro chegou duas vezes (reenvio de fila): reutiliza a linha
    var kept = writeRow_(sheet, existing, recordFromRow_(sheet, existing), input, body.device, false);
    return { ok: true, record: kept };
  }

  var month = monthOf_(input.date);
  var seq = nextSequence_(month);
  var created = writeRow_(sheet, sheet.getLastRow() + 1, blankRecord_(input), {
    id: input.id || Utilities.getUuid(),
    seq: seq,
    date: input.date,
    time: input.time || hhmm_(),
    bam: input.bam,
    patient: input.patient,
    patientType: input.patientType,
    technician: input.technician,
    notes: input.notes,
    exams: input.exams || []
  }, body.device, true);

  bumpCounter_(month, seq);
  return { ok: true, record: created };
}

function update_(body) {
  var input = body.record || {};
  var sheet = recordsSheet_();
  var index = findRowIndex_(sheet, String(input.id || ''));
  if (index === 0) return { ok: false, error: 'registro_nao_encontrado' };
  var current = recordFromRow_(sheet, index);
  var merged = writeRow_(sheet, index, current, input, body.device, false);
  return { ok: true, record: merged };
}

function remove_(body) {
  var sheet = recordsSheet_();
  var index = findRowIndex_(sheet, String(body.id || ''));
  if (index === 0) return { ok: false, error: 'registro_nao_encontrado' };

  var row = sheet.getRange(index, 1, 1, HEADERS.length).getValues()[0];
  var trash = trashSheet_();
  trash.appendRow(row.concat([nowIso_(), String(body.device || 'remoto')]));
  sheet.deleteRow(index);
  return { ok: true, removed: row[0], seq: row[1] };
}

function removeExam_(body) {
  var sheet = recordsSheet_();
  var index = findRowIndex_(sheet, String(body.id || ''));
  if (index === 0) return { ok: false, error: 'registro_nao_encontrado' };
  var record = recordFromRow_(sheet, index);
  var kept = [];
  var removed = null;
  for (var i = 0; i < record.exams.length; i++) {
    if (removed === null && record.exams[i].id === body.examId) {
      removed = record.exams[i];
    } else {
      kept.push(record.exams[i]);
    }
  }
  if (!removed) return { ok: false, error: 'exame_nao_encontrado' };

  // Um exame apagado a mesa sai da linha mas nao pode sumir do mundo: a linha
  // inteira vai para a Lixeira mostrando so o exame que foi retirado.
  var snapshot = sheet.getRange(index, 1, 1, HEADERS.length).getValues()[0].slice();
  snapshot[10] = removed.type;
  snapshot[11] = 1;
  snapshot[12] = JSON.stringify([removed]);
  trashSheet_().appendRow(snapshot.concat([nowIso_(), String(body.device || 'remoto')]));

  record.exams = kept;
  var updated = writeRow_(sheet, index, recordFromRow_(sheet, index), record, body.device, false);
  return { ok: true, record: updated, removedExam: removed };
}

/**
 * "Zerar Sequencial" para um mes. Libera a numeracao para o proximo
 * cadastro, mas preserva os numeros ja emitidos (regra do sistema).
 */
function resetSequence_(body) {
  var month = String(body.month || '').slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) return { ok: false, error: 'mes_invalido' };
  setConfigValue_('RESET_' + month, '1');
  return { ok: true, month: month, reset: true };
}

/**
 * Recuperacao: recebe uma lista de registros (por exemplo extraidos de um
 * PDF de plantao) e grava todos sem perguntar em cada linha.
 */
function importBulk_(body) {
  var list = body.records || [];
  if (!list.length) return { ok: false, error: 'nenhum_registro_recebido' };
  return withLock_('raiox-import', function () {
    var added = 0;
    var skipped = 0;
    for (var i = 0; i < list.length; i++) {
      var draft = list[i];
      if (!draft || !draft.date || !draft.patient) { skipped++; continue; }
      var sheet = recordsSheet_();
      if (findRowIndex_(sheet, String(draft.id || '')) > 0) { skipped++; continue; }
      var month = monthOf_(draft.date);
      var seq = keepSeq_(month, draft.seq);
      writeRow_(sheet, sheet.getLastRow() + 1, blankRecord_(draft), Object.assign({}, draft, {
        id: draft.id || Utilities.getUuid(),
        seq: seq
      }), body.device, true);
      bumpCounter_(month, seq);
      added++;
    }
    return { ok: true, added: added, skipped: skipped };
  });
}

/* ----------------__ NUMERACAO ----------------*/

/**
 * Na recuperacao, o numero que vem de outro computador so e aceito se
 * estiver livre no mes: um resgate nunca renumera nem repete um exame
 * que ja foi lancarado na planilha.
 */
function keepSeq_(month, wanted) {
  var n = Number(wanted);
  if (!isFinite(n) || n < 1) return nextSequence_(month);
  return usedSequences_(month).has(n) ? nextSequence_(month) : n;
}

/**
 * Proximo numero do mes: reaproveita o menor numero livre a partir de 1
 * (exclusoes liberam o numero). "Zerar Sequencial" descarta o contador
 * guardado, mas nunca entrega um numero que ja exista no mes.
 */
function nextSequence_(month) {
  var resetKey = 'RESET_' + month;
  if (String(getConfigValue_(resetKey, '')) === '1') {
    setConfigValue_(resetKey, '0');
    setConfigValue_('SEQ_' + month, '0');
  }
  var used = usedSequences_(month);
  var stored = Number(getConfigValue_('SEQ_' + month, 0));
  var ceiling = Math.max(stored, used.max);
  for (var candidate = 1; candidate <= ceiling + 1; candidate++) {
    if (!used.has(candidate)) return candidate;
  }
  return ceiling + 1;
}

function usedSequences_(month) {
  var sheet = recordsSheet_();
  var last = sheet.getLastRow();
  var set = {};
  var max = 0;
  if (last < 2) return { has: function () { return false; }, max: 0 };
  var rows = sheet.getRange(2, 1, last - 1, HEADERS.length).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][5]) !== month) continue;
    var n = Number(rows[i][1]);
    if (!n) continue;
    set[n] = true;
    if (n > max) max = n;
  }
  return { has: function (value) { return set[value] === true; }, max: max };
}

function bumpCounter_(month, seq) {
  var next = Number(seq) + 1;
  var current = Number(getConfigValue_('SEQ_' + month, 0));
  if (next > current) setConfigValue_('SEQ_' + month, String(next));
}

/* ----------------__ LINHAS ----------------*/

function blankRecord_(input) {
  return {
    id: input.id || '', seq: 0, date: input.date || '', time: input.time || '',
    bam: '', patient: '', patientType: 'emergencia', technician: '',
    notes: '', exams: [], createdAt: nowIso_(), device: ''
  };
}

/**
 * Mantem N (numero do mes) e Plantao sempre calculatedos pelo servidor,
 * e preserva o numero ja emitido quando alguem apenas edita o registro.
 */
function writeRow_(sheet, rowIndex, current, patch, device, isNew) {
  var merged = {
    id: patch.id || current.id || Utilities.getUuid(),
    seq: Number(current.seq || patch.seq || 0),
    date: patch.date || current.date,
    time: patch.time || current.time,
    bam: patch.bam != null ? patch.bam : current.bam,
    patient: patch.patient != null ? patch.patient : current.patient,
    patientType: patch.patientType || current.patientType || 'emergencia',
    technician: patch.technician != null ? patch.technician : current.technician,
    notes: patch.notes != null ? patch.notes : current.notes,
    exams: patch.exams || current.exams || [],
    createdAt: current.createdAt || nowIso_(),
    device: current.device || String(device || '')
  };

  // Mudar a data para outro mes nao pode levar um numero que ja existe la: a
  // numeracao e por mes, e a garantia do sistema e numero unico dentro do mes.
  // So linha que ja tinha numero e reassentada; uma recuperacao de outro
  // computador continua chegando com o numero que trouxe.
  if (merged.seq && monthOf_(current.date) !== monthOf_(merged.date)) {
    merged.seq = nextSequence_(monthOf_(merged.date));
  }

  var list = Array.isArray(merged.exams) ? merged.exams : [];
  var names = [];
  for (var i = 0; i < list.length; i++) names.push(list[i].type);

  var values = [
    merged.id,
    merged.seq,
    merged.date,
    merged.time,
    shiftDate_(merged.date, merged.time),
    monthOf_(merged.date),
    textSafe_(merged.patient),
    textSafe_(merged.bam),
    merged.patientType === 'internado' ? 'Internado' : 'Emergencia',
    textSafe_(merged.technician),
    textSafe_(names.join(', ')),
    list.length,
    JSON.stringify(list),
    textSafe_(merged.notes),
    textSafe_(String(device || merged.device)),
    merged.createdAt,
    isNew ? merged.createdAt : nowIso_()
  ];

  // Data, Hora, Plantao, Mes, BAM, lista JSON e carimbos de tempo ficam como
  // texto: assim 01/12 nao vira numero e um BAM comeca-zero nao perde digito.
  var TEXT_COLS = { 3: true, 4: true, 5: true, 6: true, 8: true, 13: true, 16: true, 17: true };
  var formats = [];
  for (var col = 1; col <= values.length; col++) {
    formats.push(TEXT_COLS[col] ? '@' : 'General');
  }

  sheet.getRange(rowIndex, 1, 1, values.length)
    .setNumberFormats([formats])
    .setValues([values]);

  return recordFromRow_(sheet, rowIndex);
}

function recordFromRow_(sheet, rowIndex) {
  var row = sheet.getRange(rowIndex, 1, 1, HEADERS.length).getValues()[0];
  return rowToRecord_(row);
}

function rowToRecord_(row) {
  var exams = [];
  try { exams = JSON.parse(row[12] || '[]'); } catch (err) { exams = []; }
  return {
    id: String(row[0]),
    seq: Number(row[1]) || 0,
    date: String(row[2]),
    time: String(row[3]),
    shiftDate: String(row[4]),
    month: String(row[5]),
    patient: String(row[6]),
    bam: String(row[7]),
    patientType: String(row[8]) === 'Internado' ? 'internado' : 'emergencia',
    technician: String(row[9]),
    examLabels: String(row[10]),
    examCount: Number(row[11]) || 0,
    exams: exams,
    notes: String(row[13]),
    device: String(row[14]),
    createdAt: String(row[15]),
    updatedAt: String(row[16])
  };
}

function findRowIndex_(sheet, id) {
  if (!id) return 0;
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var ids = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === id) return i + 2;
  }
  return 0;
}

/* ----------------__ PLANILHA ----------------*/

function book_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss;
}

function recordsSheet_() {
  return ensureSheet_(CONFIG.SHEET_RECORDS, HEADERS);
}

function trashSheet_() {
  return ensureSheet_(CONFIG.SHEET_TRASH, TRASH_HEADERS);
}

function configSheet_() {
  return ensureSheet_(CONFIG.SHEET_CONFIG, ['Chave', 'Valor', 'Atualizado']);
}

function ensureSheet_(name, headers) {
  var ss = book_();
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  var last = sheet.getLastRow();
  var first = last === 0 ? '' : String(sheet.getRange(1, 1).getValue());
  if (!first) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers])
      .setFontWeight('bold').setBackground('#0f141b').setFontColor('#e6edf5');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function getConfigValue_(key, fallback) {
  var sheet = configSheet_();
  var index = findConfigRow_(sheet, key);
  if (index === 0) return fallback;
  return String(sheet.getRange(index, 2).getValue());
}

function setConfigValue_(key, value) {
  var sheet = configSheet_();
  var index = findConfigRow_(sheet, key);
  if (index === 0) {
    sheet.appendRow([key, value, nowIso_()]);
  } else {
    sheet.getRange(index, 2, 1, 2).setValues([[value, nowIso_()]]);
  }
}

function findConfigRow_(sheet, key) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var rows = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === key) return i + 2;
  }
  return 0;
}

/* ----------------__ UTIL ----------------*/

function respond_(payload, status) {
  var out = Object.assign({ status: status || 200 }, payload);
  return ContentService.createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}

function nowIso_() {
  return new Date().toISOString();
}

function hhmm_() {
  return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'HH:mm');
}

function monthOf_(date) {
  return String(date || '').slice(0, 7);
}

function textSafe_(value) {
  var text = String(value == null ? '' : value);
  return /^[\s]/.test(text) || /^[-+=@]/.test(text) ? "'" + text : text;
}

/**
 * Data do plantao: registro antes das 07:00 pertence ao dia anterior.
 */
function shiftDate_(date, time) {
  if (!date) return '';
  var hour = Number(String(time || '00:00').split(':')[0]);
  if (!hour && hour !== 0) return date;
  if (hour < CONFIG.OP_HOUR) {
    var parts = date.split('-');
    var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    d.setDate(d.getDate() - 1);
    return Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  }
  return date;
}
