const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_ROOMS = 20;
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 8;
const ROOM_CODE_CHARS = '0123456789';

const WORD_DURATION = 30; // seconds
const DRAW_DURATION = 60;
const GUESS_DURATION = 30;

const WORD_BANK = [
  '사과', '바나나', '기린', '코끼리', '피아노', '자전거', '우산', '눈사람',
  '축구공', '무지개', '고양이', '강아지', '토끼', '거북이', '나비', '해바라기',
  '눈썹', '안경', '시계', '냉장고', '텔레비전', '스마트폰', '컴퓨터', '책상',
  '의자', '창문', '문어', '고래', '상어', '펭귄', '공룡', '용',
  '마법사', '해적', '로봇', '외계인', '유령', '산타클로스', '눈싸움', '불꽃놀이',
  '피자', '햄버거', '아이스크림', '케이크', '커피', '라면', '김밥', '떡볶이',
  '비행기', '기차', '자동차', '배', '로켓', '풍선', '연날리기', '줄넘기',
  '축구', '농구', '야구', '수영', '등산', '캠핑', '낚시', '눈썰매',
  '학교', '교실', '칠판', '가방', '연필', '지우개', '태양', '달',
  '별', '구름', '번개', '폭포', '섬', '사막', '숲', '바다'
];

function createApp() {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, {
    maxHttpBufferSize: 5 * 1024 * 1024 // allow base64 drawing payloads
  });

  app.use(express.static(path.join(__dirname, 'public')));

  /** @type {Map<string, Room>} */
  const rooms = new Map();

  function genRoomCode() {
    let code;
    do {
      code = Array.from({ length: 4 }, () =>
        ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)]
      ).join('');
    } while (rooms.has(code));
    return code;
  }

  function randomWord() {
    return WORD_BANK[Math.floor(Math.random() * WORD_BANK.length)];
  }

  function normalize(text) {
    return String(text || '').trim().toLowerCase().replace(/\s+/g, '');
  }

  function publicPlayers(room) {
    return Array.from(room.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      ready: p.ready,
      score: p.score,
      connected: p.connected,
      isHost: p.id === room.hostId
    }));
  }

  function roomSummary(room) {
    return {
      code: room.code,
      state: room.state,
      round: room.round,
      totalPostWordRounds: room.totalPostWordRounds,
      players: publicPlayers(room),
      hostId: room.hostId,
      submittedCount: room.submittedThisRound ? room.submittedThisRound.size : 0,
      totalToSubmit: room.order ? room.order.length : room.players.size
    };
  }

  function broadcastRoom(room) {
    io.to(room.code).emit('room_update', roomSummary(room));
  }

  function clearPhaseTimer(room) {
    if (room.phaseTimeout) {
      clearTimeout(room.phaseTimeout);
      room.phaseTimeout = null;
    }
  }

  function deleteRoomIfEmpty(room) {
    const anyone = Array.from(room.players.values()).some((p) => p.connected);
    if (!anyone) {
      clearPhaseTimer(room);
      rooms.delete(room.code);
    }
  }

  function startGame(room) {
    const order = Array.from(room.players.values())
      .filter((p) => p.connected)
      .map((p) => p.id);

    room.order = order;
    room.orderIndex = new Map(order.map((id, idx) => [id, idx]));
    const n = order.length;
    const post = (n - 1) % 2 === 0 ? n - 1 : n;
    room.totalPostWordRounds = post;
    room.books = order.map((id) => ({
      ownerId: id,
      ownerName: room.players.get(id).name,
      originalWord: null,
      entries: []
    }));
    room.round = 0;
    room.state = 'word';
    room.submittedThisRound = new Set();
    room.assignment = new Map(); // playerId -> bookIndex for current round

    broadcastRoom(room);
    beginWordPhase(room);
  }

  function beginWordPhase(room) {
    const duration = WORD_DURATION;
    const endsAt = Date.now() + duration * 1000;
    room.phaseEndsAt = endsAt;

    room.order.forEach((playerId) => {
      io.to(playerId).emit('phase_start', {
        phase: 'word',
        round: 0,
        duration,
        endsAt,
        task: { type: 'word', suggestion: randomWord() }
      });
    });

    clearPhaseTimer(room);
    room.phaseTimeout = setTimeout(() => forceAdvance(room), duration * 1000 + 1500);
  }

  function beginActionRound(room) {
    const n = room.order.length;
    const round = room.round;
    const actionType = round % 2 === 1 ? 'draw' : 'guess';
    const duration = actionType === 'draw' ? DRAW_DURATION : GUESS_DURATION;
    const endsAt = Date.now() + duration * 1000;

    room.state = actionType;
    room.phaseEndsAt = endsAt;
    room.submittedThisRound = new Set();
    room.assignment = new Map();

    room.order.forEach((playerId, idx) => {
      const bookIdx = ((idx - round) % n + n) % n;
      room.assignment.set(playerId, bookIdx);
      const book = room.books[bookIdx];
      const last = book.entries.length
        ? book.entries[book.entries.length - 1]
        : { type: 'word', content: book.originalWord };

      io.to(playerId).emit('phase_start', {
        phase: actionType,
        round,
        duration,
        endsAt,
        task: { type: actionType, content: last.content }
      });
    });

    broadcastRoom(room);
    clearPhaseTimer(room);
    room.phaseTimeout = setTimeout(() => forceAdvance(room), duration * 1000 + 1500);
  }

  function computeScores(room) {
    const results = room.books.map((book) => {
      const final = book.entries[book.entries.length - 1];
      const matched =
        final && final.type === 'word' && normalize(final.content) === normalize(book.originalWord);
      if (matched) {
        const owner = room.players.get(book.ownerId);
        if (owner) owner.score += 1;
      }
      return {
        ownerId: book.ownerId,
        ownerName: book.ownerName,
        originalWord: book.originalWord,
        entries: book.entries,
        matched: !!matched
      };
    });
    return results;
  }

  function goToReveal(room) {
    room.state = 'reveal';
    clearPhaseTimer(room);
    const books = computeScores(room);
    io.to(room.code).emit('reveal_data', {
      books,
      players: publicPlayers(room)
    });
    broadcastRoom(room);
  }

  function autoSubmitMissing(room) {
    const n = room.order.length;
    if (room.state === 'word') {
      room.order.forEach((playerId) => {
        if (!room.submittedThisRound.has(playerId)) {
          const bookIdx = room.orderIndex.get(playerId);
          room.books[bookIdx].originalWord = randomWord();
          room.submittedThisRound.add(playerId);
        }
      });
    } else if (room.state === 'draw' || room.state === 'guess') {
      room.order.forEach((playerId) => {
        if (!room.submittedThisRound.has(playerId)) {
          const bookIdx = room.assignment.get(playerId);
          const book = room.books[bookIdx];
          const player = room.players.get(playerId);
          if (room.state === 'draw') {
            book.entries.push({ type: 'drawing', playerId, playerName: player.name, content: null });
          } else {
            book.entries.push({ type: 'word', playerId, playerName: player.name, content: '(시간 초과)' });
          }
          room.submittedThisRound.add(playerId);
        }
      });
    }
  }

  function forceAdvance(room) {
    autoSubmitMissing(room);
    advanceRound(room);
  }

  function advanceRound(room) {
    clearPhaseTimer(room);
    if (room.state === 'word') {
      room.round = 1;
    } else {
      room.round += 1;
    }

    if (room.round > room.totalPostWordRounds) {
      goToReveal(room);
      return;
    }
    beginActionRound(room);
  }

  function maybeAdvance(room) {
    const total = room.order.length;
    if (room.submittedThisRound.size >= total) {
      advanceRound(room);
    } else {
      broadcastRoom(room);
    }
  }

  io.on('connection', (socket) => {
    socket.on('create_room', ({ name }) => {
      if (rooms.size >= MAX_ROOMS) {
        socket.emit('error_msg', '방이 가득 찼습니다. 잠시 후 다시 시도해주세요.');
        return;
      }
      const cleanName = String(name || '').trim().slice(0, 16) || '플레이어';
      const code = genRoomCode();
      const room = {
        code,
        hostId: socket.id,
        players: new Map(),
        state: 'lobby',
        round: 0,
        order: [],
        books: [],
        submittedThisRound: new Set(),
        phaseTimeout: null
      };
      room.players.set(socket.id, {
        id: socket.id,
        name: cleanName,
        ready: false,
        score: 0,
        connected: true
      });
      rooms.set(code, room);
      socket.join(code);
      socket.data.roomCode = code;
      socket.emit('room_joined', { code });
      broadcastRoom(room);
    });

    socket.on('join_room', ({ code, name }) => {
      const room = rooms.get(String(code || '').toUpperCase());
      if (!room) {
        socket.emit('error_msg', '존재하지 않는 방 코드입니다.');
        return;
      }
      if (room.state !== 'lobby') {
        socket.emit('error_msg', '이미 게임이 진행 중인 방입니다.');
        return;
      }
      if (room.players.size >= MAX_PLAYERS) {
        socket.emit('error_msg', '방 인원이 가득 찼습니다 (최대 8명).');
        return;
      }
      const cleanName = String(name || '').trim().slice(0, 16) || '플레이어';
      room.players.set(socket.id, {
        id: socket.id,
        name: cleanName,
        ready: false,
        score: 0,
        connected: true
      });
      socket.join(room.code);
      socket.data.roomCode = room.code;
      socket.emit('room_joined', { code: room.code });
      broadcastRoom(room);
    });

    socket.on('toggle_ready', () => {
      const room = rooms.get(socket.data.roomCode);
      if (!room || room.state !== 'lobby') return;
      const player = room.players.get(socket.id);
      if (!player) return;
      player.ready = !player.ready;
      broadcastRoom(room);
    });

    socket.on('start_game', () => {
      const room = rooms.get(socket.data.roomCode);
      if (!room) return;
      if (socket.id !== room.hostId) {
        socket.emit('error_msg', '방장만 게임을 시작할 수 있습니다.');
        return;
      }
      if (room.state !== 'lobby') return;
      const players = Array.from(room.players.values());
      if (players.length < MIN_PLAYERS || players.length > MAX_PLAYERS) {
        socket.emit('error_msg', `플레이어는 ${MIN_PLAYERS}~${MAX_PLAYERS}명이어야 합니다.`);
        return;
      }
      const allReady = players.every((p) => p.ready);
      if (!allReady) {
        socket.emit('error_msg', '모든 플레이어가 준비 완료해야 시작할 수 있습니다.');
        return;
      }
      startGame(room);
    });

    socket.on('submit_word', ({ word }) => {
      const room = rooms.get(socket.data.roomCode);
      if (!room || room.state !== 'word') return;
      if (room.submittedThisRound.has(socket.id)) return;
      const bookIdx = room.orderIndex.get(socket.id);
      if (bookIdx === undefined) return;
      const clean = String(word || '').trim().slice(0, 20);
      room.books[bookIdx].originalWord = clean || randomWord();
      room.submittedThisRound.add(socket.id);
      maybeAdvance(room);
    });

    socket.on('submit_drawing', ({ imageData }) => {
      const room = rooms.get(socket.data.roomCode);
      if (!room || room.state !== 'draw') return;
      if (room.submittedThisRound.has(socket.id)) return;
      const bookIdx = room.assignment.get(socket.id);
      if (bookIdx === undefined) return;
      const player = room.players.get(socket.id);
      room.books[bookIdx].entries.push({
        type: 'drawing',
        playerId: socket.id,
        playerName: player.name,
        content: typeof imageData === 'string' ? imageData.slice(0, 3_000_000) : null
      });
      room.submittedThisRound.add(socket.id);
      maybeAdvance(room);
    });

    socket.on('submit_guess', ({ guess }) => {
      const room = rooms.get(socket.data.roomCode);
      if (!room || room.state !== 'guess') return;
      if (room.submittedThisRound.has(socket.id)) return;
      const bookIdx = room.assignment.get(socket.id);
      if (bookIdx === undefined) return;
      const player = room.players.get(socket.id);
      const clean = String(guess || '').trim().slice(0, 20) || '(제출 안 함)';
      room.books[bookIdx].entries.push({
        type: 'word',
        playerId: socket.id,
        playerName: player.name,
        content: clean
      });
      room.submittedThisRound.add(socket.id);
      maybeAdvance(room);
    });

    socket.on('play_again', () => {
      const room = rooms.get(socket.data.roomCode);
      if (!room) return;
      if (socket.id !== room.hostId) return;
      if (room.state !== 'reveal') return;
      room.state = 'lobby';
      room.round = 0;
      room.books = [];
      room.order = [];
      room.submittedThisRound = new Set();
      room.players.forEach((p) => {
        p.ready = false;
      });
      broadcastRoom(room);
    });

    socket.on('reset_room', () => {
      const room = rooms.get(socket.data.roomCode);
      if (!room) return;
      if (socket.id !== room.hostId) {
        socket.emit('error_msg', '방장만 게임을 리셋할 수 있습니다.');
        return;
      }
      clearPhaseTimer(room);
      room.state = 'lobby';
      room.round = 0;
      room.books = [];
      room.order = [];
      room.orderIndex = null;
      room.assignment = new Map();
      room.submittedThisRound = new Set();
      // Drop players who dropped off mid-game so the lobby only shows who's actually here.
      for (const [id, p] of room.players) {
        if (!p.connected) room.players.delete(id);
      }
      room.players.forEach((p) => {
        p.ready = false;
      });
      broadcastRoom(room);
    });

    socket.on('leave_room', () => {
      handleLeave(socket);
    });

    socket.on('disconnect', () => {
      handleLeave(socket);
    });

    function handleLeave(sock) {
      const code = sock.data.roomCode;
      if (!code) return;
      const room = rooms.get(code);
      if (!room) return;
      const player = room.players.get(sock.id);
      if (!player) return;

      const activeGame = ['word', 'draw', 'guess'].includes(room.state);

      if (activeGame) {
        // Keep the player's slot so book indices stay valid; auto-submit on their behalf.
        player.connected = false;
      } else {
        room.players.delete(sock.id);
        if (room.hostId === sock.id) {
          const next = Array.from(room.players.keys())[0];
          if (next) room.hostId = next;
        }
      }

      sock.leave(code);
      deleteRoomIfEmpty(room);
      if (rooms.has(code)) {
        broadcastRoom(room);
        if (activeGame && room.submittedThisRound) {
          maybeAdvance(room);
        }
      }
    }
  });

  // Periodic sweep for abandoned empty rooms
  setInterval(() => {
    for (const room of rooms.values()) {
      deleteRoomIfEmpty(room);
    }
  }, 60_000).unref();

  return server;
}

if (require.main === module) {
  const server = createApp();
  server.listen(PORT, () => {
    console.log(`Telestrations server listening on port ${PORT}`);
  });
}

module.exports = { createApp };
