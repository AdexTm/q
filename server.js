const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*'
  }
});

const PORT = Number(process.env.PORT || 3000);
const BOARD_SIZE = 6;
const MAX_PLAYERS = 6;
const MIN_PLAYERS = 2;
const COLORS = ['#e45757', '#287c9b', '#f0a202', '#4f9d69', '#915fb8', '#d96c2c'];
const DIRECTIONS = {
  up: { dr: -1, dc: 0 },
  right: { dr: 0, dc: 1 },
  down: { dr: 1, dc: 0 },
  left: { dr: 0, dc: -1 }
};

const rooms = new Map();

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

io.on('connection', (socket) => {
  socket.on('createRoom', (payload = {}, callback) => {
    try {
      const playerName = cleanName(payload.name);
      const clientId = cleanClientId(payload.clientId);
      const code = createRoomCode();
      const room = createRoom(code, clientId, playerName, socket.id);
      rooms.set(code, room);
      socket.join(code);
      sendCallback(callback, { ok: true, roomCode: code, playerId: clientId });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('joinRoom', (payload = {}, callback) => {
    try {
      const code = cleanRoomCode(payload.roomCode);
      const playerName = cleanName(payload.name);
      const clientId = cleanClientId(payload.clientId);
      const room = getRoom(code);

      const existing = room.players.find((player) => player.id === clientId);
      if (existing) {
        existing.name = playerName || existing.name;
        existing.socketId = socket.id;
        existing.connected = true;
        socket.join(code);
        sendCallback(callback, { ok: true, roomCode: code, playerId: clientId });
        emitRoom(room);
        return;
      }

      if (room.status !== 'lobby') {
        throw new Error('Игра уже началась. Подключиться можно только повторно с того же устройства.');
      }
      if (room.players.length >= MAX_PLAYERS) {
        throw new Error('В комнате уже 6 игроков.');
      }

      room.players.push(createPlayer(clientId, playerName, room.players.length));
      room.players[room.players.length - 1].socketId = socket.id;
      socket.join(code);
      room.logs.unshift(logItem(`Игрок ${playerName} подключился к комнате.`));
      sendCallback(callback, { ok: true, roomCode: code, playerId: clientId });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('leaveRoom', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      const player = getPlayer(room, cleanClientId(payload.clientId));
      player.connected = false;
      player.socketId = null;
      socket.leave(room.code);
      if (room.status === 'lobby') {
        room.players = room.players.filter((item) => item.id !== player.id);
        if (room.hostId === player.id && room.players.length) {
          room.hostId = room.players[0].id;
          room.logs.unshift(logItem(`${room.players[0].name} теперь ведущий комнаты.`));
        }
      }
      sendCallback(callback, { ok: true });
      pruneRoom(room);
      if (rooms.has(room.code)) {
        emitRoom(room);
      }
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('uploadQuestions', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      requireHost(room, payload.clientId);
      if (room.status !== 'lobby') {
        throw new Error('Банк задач можно заменить только до начала игры.');
      }
      const stages = normalizeQuestionBank(payload.bank);
      room.stages = stages;
      room.logs.unshift(logItem(`Загружен банк задач: ${stages.map((stage) => `${stage.questions.length} в ${stage.title.toLowerCase()}`).join(', ')}.`));
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('openQuestion', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      const player = requireCurrentPlayer(room, payload.clientId);
      const question = getCurrentQuestion(room, payload.questionId);
      if (question.value <= 0) {
        throw new Error('Эта задача уже выбыла из игры.');
      }
      if (question.attempts[player.id]) {
        throw new Error('Ваша команда уже сдавала эту задачу.');
      }
      if (room.activeQuestion && room.activeQuestion.questionId !== question.id) {
        throw new Error('Сначала ответьте на уже открытую задачу или завершите ход.');
      }

      room.activeQuestion = {
        playerId: player.id,
        questionId: question.id,
        at: Date.now()
      };
      room.logs.unshift(logItem(`${player.name} открыл задачу стоимостью ${question.value} ход(а).`));
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('startGame', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      requireHost(room, payload.clientId);
      if (room.status !== 'lobby') {
        throw new Error('Игра уже началась.');
      }
      if (room.players.length < MIN_PLAYERS) {
        throw new Error('Для старта нужно минимум 2 игрока.');
      }
      if (room.players.length > MAX_PLAYERS) {
        throw new Error('Максимум 6 игроков.');
      }
      if (!room.stages.some((stage) => stage.questions.length > 0)) {
        throw new Error('Сначала загрузите банк задач.');
      }
      startRoomGame(room);
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('answerQuestion', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      const player = requireCurrentPlayer(room, payload.clientId);
      const question = getCurrentQuestion(room, payload.questionId);
      if (question.value <= 0) {
        throw new Error('Эта задача уже выбыла из игры.');
      }
      if (question.attempts[player.id]) {
        throw new Error('Ваша команда уже сдавала эту задачу.');
      }
      if (!room.activeQuestion || room.activeQuestion.playerId !== player.id || room.activeQuestion.questionId !== question.id) {
        throw new Error('Сначала откройте выбранную задачу.');
      }

      const valueBefore = question.value;
      const answer = String(payload.answer || '').trim();
      if (!answer) {
        throw new Error('Введите или выберите ответ.');
      }

      const correct = isCorrectAnswer(question, answer);
      const awarded = correct ? valueBefore : 0;
      question.attempts[player.id] = {
        playerId: player.id,
        playerName: player.name,
        answer,
        correct,
        awarded,
        valueBefore,
        at: Date.now()
      };
      question.stats.attempts += 1;

      const stageCounters = room.stageStats.counters;
      stageCounters.attempts += 1;
      stageCounters.byPlayer[player.id] ||= createPlayerStageCounter(player);

      if (correct) {
        question.value = Math.max(0, question.value - 1);
        question.stats.correct += 1;
        question.stats.solvedBy.push(player.id);
        player.steps += awarded;
        player.totalScore += awarded;
        player.solved += 1;
        stageCounters.correct += 1;
        stageCounters.solved += 1;
        stageCounters.byPlayer[player.id].solved += 1;
        stageCounters.byPlayer[player.id].earnedSteps += awarded;
        const out = question.value === 0 ? ' Задача выбыла из игры.' : '';
        room.logs.unshift(logItem(`${player.name} отвечает верно на "${question.title}" и получает ${awarded} ход(а).${out}`));
      } else {
        question.value += 1;
        question.stats.wrong += 1;
        stageCounters.wrong += 1;
        stageCounters.byPlayer[player.id].wrong += 1;
        room.logs.unshift(logItem(`${player.name} ошибается в "${question.title}". Стоимость задачи выросла до ${question.value}.`));
      }

      room.activeQuestion = null;
      sendCallback(callback, { ok: true, correct, awarded, newValue: question.value });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('movePlayer', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      const player = requireCurrentPlayer(room, payload.clientId);
      const direction = String(payload.direction || '');
      if (!DIRECTIONS[direction]) {
        throw new Error('Неизвестное направление.');
      }
      if (player.steps <= 0) {
        throw new Error('Нет доступных ходов. Сначала сдайте задачу или завершите очередь.');
      }

      const result = movePlayer(room, player, direction);
      player.steps -= 1;
      room.logs.unshift(logItem(result.message));
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('endTurn', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      const player = requireCurrentPlayer(room, payload.clientId);
      if (player.steps > 0) {
        room.logs.unshift(logItem(`${player.name} завершает ход, оставив ${player.steps} неиспользованных шаг(ов).`));
      } else {
        room.logs.unshift(logItem(`${player.name} завершает ход.`));
      }
      room.activeQuestion = null;
      player.steps = 0;
      advanceTurn(room);
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('forceEndTurn', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      requireHost(room, payload.clientId);
      const player = getCurrentPlayer(room);
      if (player) {
        player.steps = 0;
        room.logs.unshift(logItem(`Ведущий пропустил ход игрока ${player.name}.`));
      }
      room.activeQuestion = null;
      advanceTurn(room);
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('finishStage', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      requireHost(room, payload.clientId);
      if (room.status !== 'playing') {
        throw new Error('Тур можно завершить только во время игры.');
      }
      finishStage(room);
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('finishGame', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      requireHost(room, payload.clientId);
      finishGame(room, 'Ведущий завершил игру.');
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('restartRoom', (payload = {}, callback) => {
    try {
      const room = getRoom(cleanRoomCode(payload.roomCode));
      requireHost(room, payload.clientId);
      resetRoomToLobby(room);
      sendCallback(callback, { ok: true });
      emitRoom(room);
    } catch (error) {
      sendCallback(callback, { ok: false, error: error.message });
    }
  });

  socket.on('disconnect', () => {
    for (const room of rooms.values()) {
      const player = room.players.find((item) => item.socketId === socket.id);
      if (!player) {
        continue;
      }
      player.connected = false;
      player.socketId = null;
      room.logs.unshift(logItem(`${player.name} отключился. Повторное подключение восстановит место.`));
      emitRoom(room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Myasorubka game is running at http://localhost:${PORT}`);
});

function createRoom(code, hostId, hostName, socketId) {
  const host = createPlayer(hostId, hostName, 0);
  host.socketId = socketId;
  return {
    code,
    hostId,
    status: 'lobby',
    players: [host],
    stages: createEmptyStages(),
    currentStageIndex: 0,
    turnOrder: [],
    currentTurnIndex: 0,
    activeQuestion: null,
    feature: createFeature(1),
    stageStats: createStageStats(1),
    completedStages: [],
    logs: [logItem(`Комната ${code} создана. ${hostName} назначен ведущим.`)]
  };
}

function createPlayer(id, name, index) {
  return {
    id,
    name,
    color: COLORS[index % COLORS.length],
    connected: true,
    socketId: null,
    position: null,
    steps: 0,
    totalScore: 0,
    solved: 0,
    kills: 0,
    deaths: 0
  };
}

function createEmptyStages() {
  return [1, 2, 3].map((number) => ({
    number,
    title: `Тур ${number}`,
    questions: []
  }));
}

function startRoomGame(room) {
  room.status = 'playing';
  room.currentStageIndex = firstStageWithQuestions(room);
  room.turnOrder = shuffle(room.players.map((player) => player.id));
  room.currentTurnIndex = 0;
  room.activeQuestion = null;
  room.completedStages = [];
  room.players.forEach((player, index) => {
    player.position = null;
    player.steps = 0;
    player.totalScore = 0;
    player.solved = 0;
    player.kills = 0;
    player.deaths = 0;
    player.color = COLORS[index % COLORS.length];
  });
  placePlayersRandomly(room);
  const currentStageNumber = getCurrentStage(room).number;
  room.feature = createFeature(currentStageNumber);
  room.stageStats = createStageStats(currentStageNumber, room.players);
  room.logs.unshift(logItem(`Игра началась. Первый ход: ${getCurrentPlayer(room).name}.`));
}

function resetRoomToLobby(room) {
  room.status = 'lobby';
  room.currentStageIndex = 0;
  room.turnOrder = [];
  room.currentTurnIndex = 0;
  room.activeQuestion = null;
  room.completedStages = [];
  room.feature = createFeature(1);
  room.stageStats = createStageStats(1, room.players);
  room.players.forEach((player) => {
    player.position = null;
    player.steps = 0;
    player.totalScore = 0;
    player.solved = 0;
    player.kills = 0;
    player.deaths = 0;
  });
  room.stages.forEach((stage) => {
    stage.questions.forEach((question) => {
      question.value = 3;
      question.attempts = {};
      question.stats = createQuestionStats();
    });
  });
  room.logs.unshift(logItem('Комната возвращена в лобби. Банк задач сохранен.'));
}

function firstStageWithQuestions(room) {
  const index = room.stages.findIndex((stage) => stage.questions.length > 0);
  return index === -1 ? 0 : index;
}

function placePlayersRandomly(room) {
  const cells = shuffle(allCells());
  room.players.forEach((player, index) => {
    player.position = cells[index];
  });
}

function createFeature(stageNumber) {
  if (stageNumber === 2) {
    return {
      type: 'walls',
      walls: createRandomWalls()
    };
  }
  if (stageNumber === 3) {
    if (Math.random() < 0.5) {
      return {
        type: 'river',
        river: createRiver()
      };
    }
    return {
      type: 'teleports',
      portals: createEdgePortals()
    };
  }
  return {
    type: 'plain',
    walls: [],
    river: [],
    portals: []
  };
}

function createRandomWalls() {
  const walls = new Set();
  const attempts = 18;
  for (let i = 0; i < attempts; i += 1) {
    const row = randomInt(0, BOARD_SIZE - 1);
    const col = randomInt(0, BOARD_SIZE - 1);
    const directions = Object.keys(DIRECTIONS).filter((direction) => {
      const next = addDirection({ row, col }, direction);
      return inBounds(next);
    });
    const direction = directions[randomInt(0, directions.length - 1)];
    const next = addDirection({ row, col }, direction);
    walls.add(wallKey({ row, col }, next));
  }
  return Array.from(walls).slice(0, 14);
}

function createRiver() {
  let col = randomInt(1, BOARD_SIZE - 2);
  const cells = [];
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    cells.push({ row, col });
    const drift = [-1, 0, 1][randomInt(0, 2)];
    col = clamp(col + drift, 0, BOARD_SIZE - 1);
  }
  return cells;
}

function createEdgePortals() {
  const count = randomInt(2, 6);
  const cells = shuffle(edgeCells()).slice(0, count);
  return cells.map((cell, index) => ({
    id: index + 1,
    position: cell,
    target: cells[(index + 1) % cells.length]
  }));
}

function movePlayer(room, player, direction) {
  const from = player.position;
  const desired = addDirection(from, direction);
  let target = desired;

  if (!inBounds(desired)) {
    throw new Error('За край поля ходить нельзя.');
  }

  if (room.feature.type === 'walls' && isWallBetween(room.feature.walls, from, target)) {
    throw new Error('Между клетками стоит стенка.');
  }

  player.position = target;
  const messages = [`${player.name} ходит ${directionLabel(direction)} на ${cellLabel(target)}.`];
  eatPlayersAt(room, player, target, messages);

  if (room.feature.type === 'teleports') {
    const portal = findPortalAt(room.feature.portals, target);
    if (portal) {
      player.position = { ...portal.target };
      messages.push(`Телепорт ${portal.id} переносит ${player.name} на ${cellLabel(portal.target)}.`);
      eatPlayersAt(room, player, portal.target, messages);
    }
  }

  if (room.feature.type === 'river' && isRiverCell(room.feature.river, target)) {
    const riverExit = room.feature.river[room.feature.river.length - 1];
    if (!sameCell(target, riverExit)) {
      player.position = { ...riverExit };
      messages.push(`Течение переносит ${player.name} на ${cellLabel(riverExit)} без траты дополнительного хода.`);
      eatPlayersAt(room, player, riverExit, messages);
    }
  }

  return { message: messages.join(' ') };
}

function eatPlayersAt(room, attacker, target, messages) {
  const victims = room.players.filter((player) => player.id !== attacker.id && sameCell(player.position, target));
  victims.forEach((victim) => {
    attacker.kills += 1;
    victim.deaths += 1;
    room.stageStats.counters.kills += 1;
    room.stageStats.counters.byPlayer[attacker.id] ||= createPlayerStageCounter(attacker);
    room.stageStats.counters.byPlayer[victim.id] ||= createPlayerStageCounter(victim);
    room.stageStats.counters.byPlayer[attacker.id].kills += 1;
    room.stageStats.counters.byPlayer[victim.id].deaths += 1;
    victim.position = randomFreeCell(room, attacker.id);
    messages.push(`${attacker.name} съедает ${victim.name}; ${victim.name} сразу возрождается на ${cellLabel(victim.position)}.`);
  });
}

function randomFreeCell(room, attackerId) {
  const occupied = new Set(
    room.players
      .filter((player) => player.id !== attackerId && player.position)
      .map((player) => cellKey(player.position))
  );
  const freeCells = allCells().filter((cell) => !occupied.has(cellKey(cell)));
  return { ...freeCells[randomInt(0, freeCells.length - 1)] };
}

function advanceTurn(room) {
  if (!room.turnOrder.length) {
    return;
  }
  room.activeQuestion = null;
  room.currentTurnIndex = (room.currentTurnIndex + 1) % room.turnOrder.length;
  const current = getCurrentPlayer(room);
  if (current) {
    room.logs.unshift(logItem(`Очередь хода: ${current.name}.`));
  }
}

function finishStage(room) {
  room.activeQuestion = null;
  const current = getCurrentStage(room);
  room.completedStages.push(snapshotStage(room, current));
  const nextIndex = room.stages.findIndex((stage, index) => index > room.currentStageIndex && stage.questions.length > 0);
  if (nextIndex === -1) {
    finishGame(room, 'Все туры завершены.');
    return;
  }
  room.currentStageIndex = nextIndex;
  room.currentTurnIndex = 0;
  room.players.forEach((player) => {
    player.steps = 0;
  });
  const stageNumber = getCurrentStage(room).number;
  room.feature = createFeature(stageNumber);
  room.stageStats = createStageStats(stageNumber, room.players);
  room.logs.unshift(logItem(`Начался ${getCurrentStage(room).title}.`));
}

function finishGame(room, reason) {
  room.activeQuestion = null;
  if (room.status === 'playing') {
    const current = getCurrentStage(room);
    const alreadySaved = room.completedStages.some((stage) => stage.number === current.number);
    if (!alreadySaved && current.questions.length > 0) {
      room.completedStages.push(snapshotStage(room, current));
    }
  }
  room.status = 'finished';
  room.players.forEach((player) => {
    player.steps = 0;
  });
  room.logs.unshift(logItem(reason));
}

function snapshotStage(room, stage) {
  const counters = room.stageStats.counters;
  return {
    number: stage.number,
    title: stage.title,
    feature: describeFeature(room.feature),
    solved: counters.solved,
    attempts: counters.attempts,
    correct: counters.correct,
    wrong: counters.wrong,
    kills: counters.kills,
    byPlayer: Object.values(counters.byPlayer).sort((a, b) => b.kills - a.kills || b.solved - a.solved || a.name.localeCompare(b.name, 'ru')),
    questions: stage.questions.map((question) => ({
      id: question.id,
      title: question.title,
      value: question.value,
      attempts: question.stats.attempts,
      correct: question.stats.correct,
      wrong: question.stats.wrong
    }))
  };
}

function createStageStats(stageNumber, players = []) {
  const byPlayer = {};
  players.forEach((player) => {
    byPlayer[player.id] = createPlayerStageCounter(player);
  });
  return {
    stageNumber,
    counters: {
      solved: 0,
      attempts: 0,
      correct: 0,
      wrong: 0,
      kills: 0,
      byPlayer
    }
  };
}

function createPlayerStageCounter(player) {
  return {
    playerId: player.id,
    name: player.name,
    solved: 0,
    wrong: 0,
    kills: 0,
    deaths: 0,
    earnedSteps: 0
  };
}

function createQuestionStats() {
  return {
    attempts: 0,
    correct: 0,
    wrong: 0,
    solvedBy: []
  };
}

function normalizeQuestionBank(input) {
  if (!input) {
    throw new Error('Файл не содержит задач.');
  }

  let stages;
  if (Array.isArray(input.stages)) {
    stages = input.stages.map((stage, index) => ({
      number: Number(stage.number || stage.stage || index + 1),
      title: String(stage.title || `Тур ${index + 1}`),
      questions: Array.isArray(stage.questions) ? stage.questions : []
    }));
  } else if (Array.isArray(input)) {
    stages = groupFlatQuestions(input);
  } else if (Array.isArray(input.questions)) {
    stages = groupFlatQuestions(input.questions);
  } else {
    throw new Error('Поддерживается JSON-массив, объект с questions или объект со stages.');
  }

  const normalized = createEmptyStages();
  stages.forEach((stage, stageIndex) => {
    const number = clamp(Number(stage.number || stageIndex + 1), 1, 3);
    const target = normalized[number - 1];
    target.title = stage.title || `Тур ${number}`;
    target.questions.push(...stage.questions.map((question, questionIndex) => normalizeQuestion(question, number, questionIndex)));
  });

  if (!normalized.some((stage) => stage.questions.length > 0)) {
    throw new Error('В банке нет ни одной задачи.');
  }

  return normalized;
}

function groupFlatQuestions(questions) {
  const hasStage = questions.some((question) => question.stage || question.tour || question.round || question['тур'] || question['этап']);
  if (hasStage) {
    const groups = new Map();
    questions.forEach((question) => {
      const number = clamp(Number(question.stage || question.tour || question.round || question['тур'] || question['этап'] || 1), 1, 3);
      if (!groups.has(number)) {
        groups.set(number, { number, title: `Тур ${number}`, questions: [] });
      }
      groups.get(number).questions.push(question);
    });
    return Array.from(groups.values());
  }

  const prepared = questions.slice();
  const chunkSize = Math.max(1, Math.ceil(prepared.length / 3));
  return [0, 1, 2].map((index) => ({
    number: index + 1,
    title: `Тур ${index + 1}`,
    questions: prepared.slice(index * chunkSize, (index + 1) * chunkSize)
  }));
}

function normalizeQuestion(raw, stageNumber, index) {
  const text = String(raw.text || raw.question || raw.task || raw['вопрос'] || raw['задача'] || '').trim();
  if (!text) {
    throw new Error(`В туре ${stageNumber}, задача ${index + 1}: нет текста вопроса.`);
  }
  const answer = raw.answer ?? raw.correctAnswer ?? raw.correct ?? raw['ответ'] ?? raw['правильный ответ'];
  if (answer === undefined || answer === null || String(answer).trim() === '') {
    throw new Error(`В туре ${stageNumber}, задача ${index + 1}: нет правильного ответа.`);
  }

  const options = normalizeOptions(raw);
  return {
    id: String(raw.id || raw.number || raw['номер'] || `${stageNumber}-${index + 1}`),
    title: String(raw.title || raw.name || raw['название'] || `Задача ${index + 1}`),
    text,
    options,
    answer: Array.isArray(answer) ? answer.map(String) : String(answer),
    value: 3,
    attempts: {},
    stats: createQuestionStats()
  };
}

function normalizeOptions(raw) {
  if (Array.isArray(raw.options)) {
    return raw.options.map((option, index) => normalizeOption(option, index)).filter((option) => option.label);
  }
  const packed = raw.options || raw.variants || raw['варианты'];
  if (typeof packed === 'string' && packed.trim()) {
    return packed.split('|').map((option, index) => normalizeOption(option, index)).filter((option) => option.label);
  }
  const keys = ['A', 'B', 'C', 'D', 'E', 'F'];
  return keys
    .map((key, index) => raw[`option${key}`] || raw[`option_${key}`] || raw[key] || raw[key.toLowerCase()] || raw[`вариант ${key}`] || raw[`вариант_${key}`])
    .map((option, index) => normalizeOption(option, index))
    .filter((option) => option.label);
}

function normalizeOption(option, index) {
  if (option && typeof option === 'object') {
    return {
      key: String(option.key || option.letter || String.fromCharCode(65 + index)).toUpperCase(),
      label: String(option.label || option.text || option.value || '').trim()
    };
  }
  return {
    key: String.fromCharCode(65 + index),
    label: String(option || '').trim()
  };
}

function isCorrectAnswer(question, answer) {
  const accepted = Array.isArray(question.answer) ? question.answer : String(question.answer).split('|');
  const normalizedAnswer = normalizeAnswer(answer);
  return accepted.some((correct) => {
    const normalizedCorrect = normalizeAnswer(correct);
    if (normalizedAnswer === normalizedCorrect) {
      return true;
    }
    const option = question.options.find((item) => normalizeAnswer(item.key) === normalizedCorrect);
    if (option) {
      return normalizedAnswer === normalizeAnswer(option.key) || normalizedAnswer === normalizeAnswer(option.label);
    }
    const answeredOption = question.options.find((item) => normalizeAnswer(item.key) === normalizedAnswer);
    if (answeredOption) {
      return normalizeAnswer(answeredOption.label) === normalizedCorrect;
    }
    return false;
  });
}

function normalizeAnswer(value) {
  return String(value)
    .trim()
    .replace(/\s+/g, ' ')
    .replace(',', '.')
    .toLowerCase();
}

function getPublicRoom(room) {
  const currentPlayer = getCurrentPlayer(room);
  return {
    code: room.code,
    hostId: room.hostId,
    status: room.status,
    players: room.players.map((player) => ({
      id: player.id,
      name: player.name,
      color: player.color,
      connected: player.connected,
      position: player.position,
      steps: player.steps,
      totalScore: player.totalScore,
      solved: player.solved,
      kills: player.kills,
      deaths: player.deaths
    })),
    stages: room.stages.map((stage) => ({
      number: stage.number,
      title: stage.title,
      questions: stage.questions.map((question, questionIndex) => publicQuestion(room, question, questionIndex))
    })),
    currentStageIndex: room.currentStageIndex,
    currentStage: room.status === 'lobby' ? null : getCurrentStage(room).number,
    turnOrder: room.turnOrder,
    currentTurnIndex: room.currentTurnIndex,
    currentPlayerId: currentPlayer ? currentPlayer.id : null,
    activeQuestion: room.activeQuestion,
    feature: room.feature,
    stageStats: room.stageStats,
    completedStages: room.completedStages,
    logs: room.logs.slice(0, 80)
  };
}

function publicQuestion(room, question, questionIndex) {
  const revealed = Boolean(room.activeQuestion && room.activeQuestion.questionId === question.id);
  return {
    id: question.id,
    title: revealed ? question.title : `Задача ${questionIndex + 1}`,
    text: revealed ? question.text : '',
    options: revealed ? question.options : [],
    revealed,
    value: question.value,
    attempts: question.attempts,
    stats: question.stats
  };
}

function emitRoom(room) {
  io.to(room.code).emit('roomState', getPublicRoom(room));
}

function requireHost(room, clientId) {
  const id = cleanClientId(clientId);
  if (room.hostId !== id) {
    throw new Error('Это действие доступно только ведущему комнаты.');
  }
  return getPlayer(room, id);
}

function requireCurrentPlayer(room, clientId) {
  if (room.status !== 'playing') {
    throw new Error('Игра еще не идет.');
  }
  const id = cleanClientId(clientId);
  const current = getCurrentPlayer(room);
  if (!current || current.id !== id) {
    throw new Error('Сейчас ходит другая команда.');
  }
  return current;
}

function getCurrentQuestion(room, questionId) {
  const question = getCurrentStage(room).questions.find((item) => item.id === String(questionId));
  if (!question) {
    throw new Error('Задача не найдена в текущем туре.');
  }
  return question;
}

function getRoom(code) {
  const room = rooms.get(code);
  if (!room) {
    throw new Error('Комната не найдена.');
  }
  return room;
}

function getPlayer(room, playerId) {
  const player = room.players.find((item) => item.id === playerId);
  if (!player) {
    throw new Error('Игрок не найден в комнате.');
  }
  return player;
}

function getCurrentStage(room) {
  return room.stages[room.currentStageIndex] || room.stages[0];
}

function getCurrentPlayer(room) {
  if (!room.turnOrder.length) {
    return null;
  }
  const id = room.turnOrder[room.currentTurnIndex];
  return room.players.find((player) => player.id === id) || null;
}

function cleanRoomCode(code) {
  const cleaned = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned) {
    throw new Error('Введите код комнаты.');
  }
  return cleaned;
}

function cleanName(name) {
  const cleaned = String(name || '').trim().slice(0, 32);
  if (!cleaned) {
    throw new Error('Введите название команды.');
  }
  return cleaned;
}

function cleanClientId(clientId) {
  const cleaned = String(clientId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!cleaned) {
    throw new Error('Не удалось определить игрока. Обновите страницу.');
  }
  return cleaned;
}

function createRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let code = '';
    for (let i = 0; i < 4; i += 1) {
      code += alphabet[randomInt(0, alphabet.length - 1)];
    }
    if (!rooms.has(code)) {
      return code;
    }
  }
  throw new Error('Не удалось создать код комнаты.');
}

function pruneRoom(room) {
  if (room.status === 'lobby' && room.players.length === 0) {
    rooms.delete(room.code);
  }
}

function sendCallback(callback, payload) {
  if (typeof callback === 'function') {
    callback(payload);
  }
}

function logItem(message) {
  return {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    at: Date.now(),
    message
  };
}

function allCells() {
  const cells = [];
  for (let row = 0; row < BOARD_SIZE; row += 1) {
    for (let col = 0; col < BOARD_SIZE; col += 1) {
      cells.push({ row, col });
    }
  }
  return cells;
}

function edgeCells() {
  return allCells().filter((cell) => (
    cell.row === 0 ||
    cell.row === BOARD_SIZE - 1 ||
    cell.col === 0 ||
    cell.col === BOARD_SIZE - 1
  ));
}

function addDirection(cell, direction) {
  const delta = DIRECTIONS[direction];
  return {
    row: cell.row + delta.dr,
    col: cell.col + delta.dc
  };
}

function inBounds(cell) {
  return cell.row >= 0 && cell.row < BOARD_SIZE && cell.col >= 0 && cell.col < BOARD_SIZE;
}

function wrapCell(cell) {
  return {
    row: (cell.row + BOARD_SIZE) % BOARD_SIZE,
    col: (cell.col + BOARD_SIZE) % BOARD_SIZE
  };
}

function wallKey(a, b) {
  const first = cellKey(a);
  const second = cellKey(b);
  return first < second ? `${first}|${second}` : `${second}|${first}`;
}

function isWallBetween(walls, a, b) {
  return walls.includes(wallKey(a, b));
}

function cellKey(cell) {
  return `${cell.row}:${cell.col}`;
}

function sameCell(a, b) {
  return Boolean(a && b && a.row === b.row && a.col === b.col);
}

function isRiverCell(river, cell) {
  return river.some((item) => sameCell(item, cell));
}

function findPortalAt(portals = [], cell) {
  return portals.find((portal) => sameCell(portal.position, cell)) || null;
}

function cellLabel(cell) {
  return `${cell.row + 1}:${cell.col + 1}`;
}

function directionLabel(direction) {
  return {
    up: 'вверх',
    right: 'вправо',
    down: 'вниз',
    left: 'влево'
  }[direction];
}

function describeFeature(feature) {
  if (feature.type === 'walls') {
    return `Стенки: ${feature.walls.length}`;
  }
  if (feature.type === 'river') {
    return 'Речка с течением';
  }
  if (feature.type === 'teleports') {
    return `Телепорты по краям: ${feature.portals.length}`;
  }
  return 'Только поле и задачи';
}

function shuffle(items) {
  const result = items.map((item) => (item && typeof item === 'object' ? { ...item } : item));
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(0, index);
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
