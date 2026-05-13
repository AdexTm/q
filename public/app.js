const socket = io();

const STORAGE_KEY = 'myasorubka-client-id';
const SESSION_KEY = 'myasorubka-session';
const clientId = getOrCreateClientId();
const app = document.querySelector('#app');
const roomPill = document.querySelector('#roomPill');
const toast = document.querySelector('#toast');

let room = null;
let selectedQuestionId = null;
let activeTab = 'questions';
let currentRoomCode = null;
let playerName = '';
let toastTimer = null;

init();

function init() {
  const saved = readSession();
  if (saved?.roomCode && saved?.playerName) {
    playerName = saved.playerName;
    callSocket('joinRoom', {
      roomCode: saved.roomCode,
      name: saved.playerName,
      clientId
    }).then((response) => {
      if (response.ok) {
        currentRoomCode = saved.roomCode;
      } else {
        clearSession();
        renderJoin();
      }
    });
  } else {
    renderJoin();
  }

  socket.on('roomState', (state) => {
    room = state;
    currentRoomCode = state.code;
    saveSession(state.code, playerName || getMe()?.name || '');
    render();
  });

  socket.on('disconnect', () => {
    showToast('Связь с сервером потеряна. Переподключение произойдет автоматически.');
  });
}

function render() {
  if (!room) {
    renderJoin();
    return;
  }
  updateRoomPill();
  if (room.status === 'lobby') {
    renderLobby();
  } else if (room.status === 'playing') {
    renderGame();
  } else {
    renderFinished();
  }
}

function renderJoin() {
  room = null;
  currentRoomCode = null;
  roomPill.textContent = 'Нет комнаты';
  app.innerHTML = getTemplate('joinTemplate');
  const nameInput = app.querySelector('#playerName');
  const codeInput = app.querySelector('#roomCodeInput');
  nameInput.value = playerName || '';

  app.querySelector('#createRoomBtn').addEventListener('click', async () => {
    playerName = nameInput.value.trim();
    const response = await callSocket('createRoom', { name: playerName, clientId });
    handleRoomResponse(response);
  });

  app.querySelector('#joinRoomBtn').addEventListener('click', async () => {
    playerName = nameInput.value.trim();
    const response = await callSocket('joinRoom', {
      roomCode: codeInput.value,
      name: playerName,
      clientId
    });
    handleRoomResponse(response);
  });

  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });
}

function renderLobby() {
  app.innerHTML = getTemplate('lobbyTemplate');
  const host = getPlayer(room.hostId);
  const me = getMe();
  const isHost = me?.id === room.hostId;
  app.querySelector('#hostLine').textContent = isHost
    ? 'Вы ведущий. Дождитесь игроков, загрузите задачи и запускайте игру.'
    : `Ведущий: ${host?.name || 'ожидается'}. Дождитесь старта.`;

  const playersContainer = app.querySelector('#lobbyPlayers');
  playersContainer.innerHTML = room.players.map((player, index) => playerRowMarkup(player, index)).join('');

  const uploadPanel = app.querySelector('#uploadPanel');
  uploadPanel.classList.toggle('hidden', !isHost);
  app.querySelector('#startGameBtn').classList.toggle('hidden', !isHost);
  app.querySelector('#startGameBtn').disabled = room.players.length < 2 || totalQuestions() === 0;
  app.querySelector('#startGameBtn').addEventListener('click', async () => {
    const response = await callSocket('startGame', { roomCode: room.code, clientId });
    if (!response.ok) showToast(response.error);
  });

  app.querySelector('#leaveRoomBtn').addEventListener('click', leaveRoom);

  if (isHost) {
    app.querySelector('#questionFile').addEventListener('change', handleFileUpload);
  }
  renderQuestionSummary(app.querySelector('#questionSummary'));
  updateRoomPill();
}

function renderGame() {
  app.innerHTML = getTemplate('gameTemplate');
  const me = getMe();
  const isHost = me?.id === room.hostId;
  const currentPlayer = getPlayer(room.currentPlayerId);
  const currentStage = getCurrentStage();

  app.querySelector('#stageLabel').textContent = currentStage ? currentStage.title : 'Тур';
  app.querySelector('#featureLabel').textContent = featureLabel(room.feature);
  app.querySelector('#turnLabel').textContent = currentPlayer ? currentPlayer.name : 'ожидание';

  renderBoard();
  renderMovePad();
  renderTabs();
  renderQuestionsTab();
  renderPlayersTab();
  renderStatsTab();
  renderLogTab();

  const hostControls = app.querySelector('#hostControls');
  hostControls.classList.toggle('hidden', !isHost);
  app.querySelector('#forceEndBtn').addEventListener('click', () => hostAction('forceEndTurn'));
  app.querySelector('#finishStageBtn').addEventListener('click', () => hostAction('finishStage'));
  app.querySelector('#finishGameBtn').addEventListener('click', () => hostAction('finishGame'));

  updateRoomPill();
}

function renderFinished() {
  app.innerHTML = getTemplate('finishedTemplate');
  const me = getMe();
  const isHost = me?.id === room.hostId;
  app.querySelector('#finalScores').innerHTML = scoreTableMarkup(room.players);
  app.querySelector('#finalStats').innerHTML = completedStatsMarkup();
  app.querySelector('#restartRoomBtn').classList.toggle('hidden', !isHost);
  app.querySelector('#restartRoomBtn').addEventListener('click', () => hostAction('restartRoom'));
  app.querySelector('#finishedLeaveBtn').addEventListener('click', leaveRoom);
  updateRoomPill();
}

function renderBoard() {
  const board = app.querySelector('#board');
  const riverKeys = new Set((room.feature.river || []).map(cellKey));
  const portalsByCell = new Map((room.feature.portals || []).map((portal) => [cellKey(portal.position), portal]));
  let html = '';
  for (let row = 0; row < 6; row += 1) {
    for (let col = 0; col < 6; col += 1) {
      const cell = { row, col };
      const players = room.players.filter((player) => sameCell(player.position, cell));
      const portal = portalsByCell.get(cellKey(cell));
      const classes = ['cell', 'coord'];
      if (riverKeys.has(cellKey(cell))) classes.push('river');
      if (portal) {
        classes.push('portal-edge');
      }
      classes.push(...wallClasses(cell));
      html += `<div class="${classes.join(' ')}" data-label="${row + 1}:${col + 1}">
        ${portal ? `<span class="portal-mark" title="Телепорт ${portal.id}">T${portal.id}</span>` : ''}
        <div class="piece-stack">
          ${players.map((player) => `<div class="piece" title="${escapeHtml(player.name)}" style="background:${player.color}">${initials(player.name)}</div>`).join('')}
        </div>
      </div>`;
    }
  }
  board.innerHTML = html;
}

function renderMovePad() {
  const pad = app.querySelector('#movePad');
  const me = getMe();
  const isCurrent = room.currentPlayerId === me?.id;
  pad.querySelectorAll('button').forEach((button) => {
    button.disabled = !isCurrent || (me?.steps || 0) <= 0;
    button.addEventListener('click', async () => {
      const response = await callSocket('movePlayer', {
        roomCode: room.code,
        clientId,
        direction: button.dataset.direction
      });
      if (!response.ok) showToast(response.error);
    });
  });
}

function renderTabs() {
  app.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === activeTab);
    tab.addEventListener('click', () => {
      activeTab = tab.dataset.tab;
      renderGame();
    });
  });
  app.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `${activeTab}Tab`);
  });
}

function renderQuestionsTab() {
  const me = getMe();
  const currentPlayer = getPlayer(room.currentPlayerId);
  const currentStage = getCurrentStage();
  const isCurrent = me?.id === currentPlayer?.id;
  const turnCard = app.querySelector('#turnCard');
  turnCard.innerHTML = currentPlayer
    ? `<span class="meta-label">${isCurrent ? 'Ваш ход' : 'Сейчас ходит'}</span>
      <strong>${escapeHtml(currentPlayer.name)}</strong>
      <p class="hint">${currentPlayer.steps} доступных шаг(ов). Можно сдавать несколько задач, затем пройти заработанные шаги крестом.</p>
      ${isCurrent ? '<button id="endTurnBtn" type="button">Завершить ход</button>' : ''}`
    : '<p class="hint">Ожидание очереди.</p>';

  const endButton = app.querySelector('#endTurnBtn');
  if (endButton) {
    endButton.addEventListener('click', async () => {
      const response = await callSocket('endTurn', { roomCode: room.code, clientId });
      if (!response.ok) showToast(response.error);
    });
  }

  const questions = currentStage?.questions || [];
  if (room.activeQuestion?.questionId && questions.some((question) => question.id === room.activeQuestion.questionId)) {
    selectedQuestionId = room.activeQuestion.questionId;
  } else if (!questions.some((question) => question.id === selectedQuestionId)) {
    selectedQuestionId = questions[0]?.id || null;
  }

  const list = app.querySelector('#questionList');
  list.innerHTML = questions.length
    ? questions.map((question) => questionItemMarkup(question, me)).join('')
    : '<div class="empty-state">В этом туре нет задач.</div>';
  list.querySelectorAll('.question-item').forEach((button) => {
    button.addEventListener('click', () => {
      selectedQuestionId = button.dataset.id;
      renderGame();
    });
  });

  renderAnswerBox(isCurrent);
}

function renderAnswerBox(isCurrent) {
  const box = app.querySelector('#answerBox');
  const question = selectedQuestion();
  const me = getMe();
  if (!question) {
    box.innerHTML = '<div class="empty-state">Выберите задачу.</div>';
    return;
  }
  const attempted = Boolean(question.attempts?.[me?.id]);
  const attempt = question.attempts?.[me?.id];
  const status = question.value <= 0
    ? 'Задача выбыла из игры.'
    : attempted
      ? `Вы уже сдавали эту задачу: ${attempt.correct ? 'верно' : 'неверно'}.`
      : question.revealed
        ? isCurrent ? 'Выберите вариант или введите ответ.' : 'Задача открыта для текущего хода.'
        : isCurrent ? 'Откройте задачу, чтобы увидеть текст и варианты.' : 'Текст задачи появится, когда игрок откроет ее в свой ход.';

  if (!question.revealed) {
    const canOpen = isCurrent && !attempted && question.value > 0 && (!room.activeQuestion || room.activeQuestion.questionId === question.id);
    box.innerHTML = `
      <h3>${escapeHtml(question.title)}</h3>
      <p class="hint">Стоимость: ${question.value}. ${status}</p>
      <div class="empty-state">Содержание задачи скрыто до открытия.</div>
      ${isCurrent ? `<button class="primary" id="openQuestionBtn" type="button" ${canOpen ? '' : 'disabled'}>Открыть задачу</button>` : ''}`;
    const openButton = box.querySelector('#openQuestionBtn');
    if (openButton) {
      openButton.addEventListener('click', async () => {
        const response = await callSocket('openQuestion', {
          roomCode: room.code,
          clientId,
          questionId: question.id
        });
        if (!response.ok) showToast(response.error);
      });
    }
    return;
  }

  const disabled = !isCurrent || attempted || question.value <= 0;

  box.innerHTML = `
    <h3>${escapeHtml(question.title)}</h3>
    <p>${escapeHtml(question.text)}</p>
    <p class="hint">Стоимость: ${question.value}. ${status}</p>
    ${question.options?.length ? `<div class="answer-options">${question.options.map((option) => `<button data-answer="${escapeAttr(option.key)}" ${disabled ? 'disabled' : ''}><strong>${escapeHtml(option.key)}.</strong> ${escapeHtml(option.label)}</button>`).join('')}</div>` : ''}
    <div class="answer-form">
      <input id="answerInput" placeholder="Ответ" ${disabled ? 'disabled' : ''} />
      <button id="submitAnswerBtn" type="button" ${disabled ? 'disabled' : ''}>Сдать</button>
    </div>`;

  box.querySelectorAll('.answer-options button').forEach((button) => {
    button.addEventListener('click', () => submitAnswer(button.dataset.answer));
  });
  box.querySelector('#submitAnswerBtn').addEventListener('click', () => {
    submitAnswer(box.querySelector('#answerInput').value);
  });
  box.querySelector('#answerInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      submitAnswer(event.currentTarget.value);
    }
  });
}

function renderPlayersTab() {
  app.querySelector('#scoreTable').innerHTML = scoreTableMarkup(room.players);
  const order = room.turnOrder
    .map((id, index) => ({ player: getPlayer(id), index }))
    .filter((item) => item.player);
  app.querySelector('#turnOrder').innerHTML = `<h3>Очередность</h3>${order
    .map(({ player, index }) => `<div class="order-row">
      <div class="token-dot" style="background:${player.color}"></div>
      <div><strong>${index + 1}. ${escapeHtml(player.name)}</strong><br><small>${player.connected ? 'онлайн' : 'нет связи'}</small></div>
      <span class="metric">${room.currentTurnIndex === index ? 'ходит' : 'ждет'}</span>
    </div>`)
    .join('')}`;
}

function renderStatsTab() {
  const container = app.querySelector('#stageStats');
  const current = room.status === 'playing' ? currentStatsMarkup() : '';
  container.innerHTML = `${current}${completedStatsMarkup()}`;
}

function renderLogTab() {
  const list = app.querySelector('#logList');
  list.innerHTML = room.logs.length
    ? room.logs.map((item) => `<div class="log-item">${formatTime(item.at)} · ${escapeHtml(item.message)}</div>`).join('')
    : '<div class="empty-state">Пока пусто.</div>';
}

function renderQuestionSummary(container) {
  if (!container) return;
  container.innerHTML = room.stages
    .map((stage) => `<div class="summary-item"><span>${escapeHtml(stage.title)}</span><strong>${stage.questions.length}</strong><small>задач</small></div>`)
    .join('');
}

async function handleFileUpload(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const text = await readFileText(file);
    const bank = parseQuestionFile(text, file.name);
    const response = await callSocket('uploadQuestions', {
      roomCode: room.code,
      clientId,
      bank
    });
    if (!response.ok) {
      showToast(response.error);
      return;
    }
    showToast('Банк задач загружен.');
  } catch (error) {
    showToast(error.message);
  } finally {
    event.target.value = '';
  }
}

async function readFileText(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.slice(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.slice(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.slice(2));
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1251').decode(bytes);
  }
}

function parseQuestionFile(text, fileName) {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Файл пустой.');
  }
  if (fileName.toLowerCase().endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  return parseCsvBank(trimmed);
}

function parseCsvBank(text) {
  const delimiter = detectDelimiter(text);
  const rows = parseDelimitedRows(text, delimiter).filter((row) => row.some((cell) => cell.trim()));
  if (rows.length < 2) {
    throw new Error('CSV должен содержать строку заголовков и хотя бы одну задачу.');
  }
  const headers = rows[0].map((header) => normalizeHeader(header));
  const questions = rows.slice(1).map((row) => {
    const item = {};
    headers.forEach((header, index) => {
      item[header] = row[index] || '';
    });
    return {
      stage: item.stage || item.tour || item.round || item['тур'] || item['этап'],
      id: item.id || item.number || item['номер'],
      title: item.title || item.name || item['название'],
      question: item.question || item.task || item.text || item['вопрос'] || item['задача'],
      optionA: item.optiona || item.a || item['вариантa'] || item['вариант a'],
      optionB: item.optionb || item.b || item['вариантb'] || item['вариант b'],
      optionC: item.optionc || item.c || item['вариантc'] || item['вариант c'],
      optionD: item.optiond || item.d || item['вариантd'] || item['вариант d'],
      options: item.options || item.variants || item['варианты'],
      answer: item.answer || item.correct || item['ответ'] || item['правильныйответ'] || item['правильный ответ']
    };
  });
  return { questions };
}

function detectDelimiter(text) {
  const firstLine = text.split(/\r?\n/)[0];
  const options = [';', ',', '\t'];
  return options
    .map((delimiter) => ({ delimiter, count: firstLine.split(delimiter).length }))
    .sort((a, b) => b.count - a.count)[0].delimiter;
}

function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (char === '"') {
      if (quoted && next === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === delimiter && !quoted) {
      row.push(cell.trim());
      cell = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && next === '\n') i += 1;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  row.push(cell.trim());
  rows.push(row);
  return rows;
}

function normalizeHeader(header) {
  return header.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

async function submitAnswer(answer) {
  const question = selectedQuestion();
  const response = await callSocket('answerQuestion', {
    roomCode: room.code,
    clientId,
    questionId: question.id,
    answer
  });
  if (!response.ok) {
    showToast(response.error);
    return;
  }
  showToast(response.correct ? `Верно. +${response.awarded} ход(а).` : `Неверно. Стоимость теперь ${response.newValue}.`);
}

async function hostAction(eventName) {
  const response = await callSocket(eventName, { roomCode: room.code, clientId });
  if (!response.ok) showToast(response.error);
}

async function leaveRoom() {
  if (room) {
    await callSocket('leaveRoom', { roomCode: room.code, clientId });
  }
  clearSession();
  room = null;
  currentRoomCode = null;
  renderJoin();
}

function handleRoomResponse(response) {
  if (!response.ok) {
    showToast(response.error);
    return;
  }
  currentRoomCode = response.roomCode;
  saveSession(response.roomCode, playerName);
}

function callSocket(eventName, payload) {
  return new Promise((resolve) => {
    socket.emit(eventName, payload, (response) => resolve(response || { ok: false, error: 'Сервер не ответил.' }));
  });
}

function questionItemMarkup(question, me) {
  const attempted = Boolean(question.attempts?.[me?.id]);
  const active = selectedQuestionId === question.id;
  const disabled = question.value <= 0;
  const sub = disabled
    ? 'выбыла'
    : attempted
      ? question.attempts[me.id].correct ? 'вы уже решили' : 'вы уже пробовали'
      : `${question.stats.correct} верно, ${question.stats.wrong} неверно`;
  return `<button class="question-item ${active ? 'active' : ''}" data-id="${escapeAttr(question.id)}" type="button">
    <span>
      <span class="question-title">${escapeHtml(question.title)}</span>
      <span class="question-sub">${escapeHtml(sub)}</span>
    </span>
    <span class="value-badge ${question.value <= 0 ? 'zero' : ''}">${question.value}</span>
  </button>`;
}

function playerRowMarkup(player, index) {
  const host = player.id === room.hostId ? 'ведущий' : 'игрок';
  return `<div class="player-row">
    <div class="token-dot" style="background:${player.color}"></div>
    <div><strong>${index + 1}. ${escapeHtml(player.name)}</strong><br><small>${host} · ${player.connected ? 'онлайн' : 'нет связи'}</small></div>
    <span class="metric">${player.position ? cellLabel(player.position) : 'лобби'}</span>
  </div>`;
}

function scoreTableMarkup(players) {
  return players
    .slice()
    .sort((a, b) => b.kills - a.kills || b.solved - a.solved || b.totalScore - a.totalScore || a.name.localeCompare(b.name, 'ru'))
    .map((player, index) => `<div class="score-row">
      <div class="token-dot" style="background:${player.color}"></div>
      <div><strong>${index + 1}. ${escapeHtml(player.name)}</strong><br><small>${player.connected ? 'онлайн' : 'нет связи'} · ${player.position ? cellLabel(player.position) : 'без позиции'}</small></div>
      <div class="score-metrics">
        <span class="metric">съел: ${player.kills}</span>
        <span class="metric">решил: ${player.solved}</span>
        <span class="metric">баллы: ${player.totalScore}</span>
        <span class="metric">съеден: ${player.deaths}</span>
      </div>
    </div>`)
    .join('');
}

function currentStatsMarkup() {
  const counters = room.stageStats?.counters;
  if (!counters) return '';
  return `<div class="stage-block">
    <h3>Текущий тур</h3>
    ${statsGridMarkup(counters)}
    <div class="score-table">${Object.values(counters.byPlayer).map(stagePlayerMarkup).join('')}</div>
  </div>`;
}

function completedStatsMarkup() {
  if (!room.completedStages?.length) {
    return '<div class="empty-state">Завершенные туры появятся здесь.</div>';
  }
  return room.completedStages
    .map((stage) => `<div class="stage-block">
      <h3>${escapeHtml(stage.title)} · ${escapeHtml(stage.feature)}</h3>
      ${statsGridMarkup(stage)}
      <div class="score-table">${stage.byPlayer.map(stagePlayerMarkup).join('')}</div>
    </div>`)
    .join('');
}

function statsGridMarkup(stats) {
  return `<div class="stats-grid">
    <div class="stat-box"><span>Сдано</span><strong>${stats.attempts}</strong></div>
    <div class="stat-box"><span>Верно</span><strong>${stats.correct}</strong></div>
    <div class="stat-box"><span>Неверно</span><strong>${stats.wrong}</strong></div>
    <div class="stat-box"><span>Решено</span><strong>${stats.solved}</strong></div>
    <div class="stat-box"><span>Съедено</span><strong>${stats.kills}</strong></div>
  </div>`;
}

function stagePlayerMarkup(item) {
  return `<div class="score-row">
    <div class="token-dot" style="background:#8b948c"></div>
    <div><strong>${escapeHtml(item.name)}</strong><br><small>ходов за задачи: ${item.earnedSteps}</small></div>
    <div class="score-metrics">
      <span class="metric">решил: ${item.solved}</span>
      <span class="metric">ошибки: ${item.wrong}</span>
      <span class="metric">съел: ${item.kills}</span>
      <span class="metric">съеден: ${item.deaths}</span>
    </div>
  </div>`;
}

function wallClasses(cell) {
  if (room.feature.type !== 'walls') return [];
  const classes = [];
  const checks = [
    ['top', { row: cell.row - 1, col: cell.col }],
    ['right', { row: cell.row, col: cell.col + 1 }],
    ['bottom', { row: cell.row + 1, col: cell.col }],
    ['left', { row: cell.row, col: cell.col - 1 }]
  ];
  checks.forEach(([side, other]) => {
    if (inBounds(other) && room.feature.walls.includes(wallKey(cell, other))) {
      classes.push(`wall-${side}`);
    }
  });
  return classes;
}

function selectedQuestion() {
  return getCurrentStage()?.questions.find((question) => question.id === selectedQuestionId) || null;
}

function getCurrentStage() {
  return room.stages[room.currentStageIndex] || null;
}

function getMe() {
  return room?.players.find((player) => player.id === clientId) || null;
}

function getPlayer(id) {
  return room?.players.find((player) => player.id === id) || null;
}

function totalQuestions() {
  return room.stages.reduce((sum, stage) => sum + stage.questions.length, 0);
}

function updateRoomPill() {
  if (!room) {
    roomPill.textContent = 'Нет комнаты';
    return;
  }
  roomPill.textContent = `Комната ${room.code}`;
}

function featureLabel(feature) {
  if (feature.type === 'walls') return `случайные стенки (${feature.walls.length})`;
  if (feature.type === 'river') return 'речка с течением';
  if (feature.type === 'teleports') return `телепорты по краям (${feature.portals.length})`;
  return 'только поле и задачи';
}

function getTemplate(id) {
  return document.querySelector(`#${id}`).innerHTML;
}

function getOrCreateClientId() {
  let value = localStorage.getItem(STORAGE_KEY);
  if (!value) {
    value = crypto.randomUUID();
    localStorage.setItem(STORAGE_KEY, value);
  }
  return value;
}

function saveSession(roomCode, name) {
  if (!roomCode || !name) return;
  localStorage.setItem(SESSION_KEY, JSON.stringify({ roomCode, playerName: name }));
}

function readSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
  } catch {
    return null;
  }
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3400);
}

function initials(name) {
  return escapeHtml(
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0])
      .join('')
      .slice(0, 2)
      .toUpperCase()
  );
}

function cellKey(cell) {
  return `${cell.row}:${cell.col}`;
}

function cellLabel(cell) {
  return `${cell.row + 1}:${cell.col + 1}`;
}

function sameCell(a, b) {
  return Boolean(a && b && a.row === b.row && a.col === b.col);
}

function inBounds(cell) {
  return cell.row >= 0 && cell.row < 6 && cell.col >= 0 && cell.col < 6;
}

function wallKey(a, b) {
  const first = cellKey(a);
  const second = cellKey(b);
  return first < second ? `${first}|${second}` : `${second}|${first}`;
}

function formatTime(timestamp) {
  return new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).format(new Date(timestamp));
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#096;');
}
