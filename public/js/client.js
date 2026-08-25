(() => {
  const socket = io();

  // ---------- Screen helpers ----------
  const screens = {
    landing: document.getElementById('screen-landing'),
    lobby: document.getElementById('screen-lobby'),
    game: document.getElementById('screen-game'),
    reveal: document.getElementById('screen-reveal')
  };
  function showScreen(name) {
    Object.values(screens).forEach((s) => s.classList.remove('active'));
    screens[name].classList.add('active');
  }

  const phases = {
    word: document.getElementById('phase-word'),
    draw: document.getElementById('phase-draw'),
    guess: document.getElementById('phase-guess'),
    waiting: document.getElementById('phase-waiting')
  };
  function showPhase(name) {
    Object.values(phases).forEach((p) => p.classList.add('hidden'));
    phases[name].classList.remove('hidden');
  }

  let toastTimeout;
  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  // ---------- State ----------
  let myId = null;
  let roomCode = null;
  let isHost = false;
  let hasSubmittedThisPhase = false;
  let timerInterval = null;
  let currentPhaseType = null;

  // ---------- Landing ----------
  const inputName = document.getElementById('input-name');
  const inputCode = document.getElementById('input-code');

  const savedName = localStorage.getItem('tt_name');
  if (savedName) inputName.value = savedName;

  inputCode.addEventListener('input', () => {
    inputCode.value = inputCode.value.replace(/\D/g, '').slice(0, 4);
  });

  document.getElementById('btn-create').addEventListener('click', () => {
    const name = inputName.value.trim();
    if (!name) return toast('닉네임을 입력해주세요.');
    localStorage.setItem('tt_name', name);
    socket.emit('create_room', { name });
  });

  document.getElementById('btn-join').addEventListener('click', () => {
    const name = inputName.value.trim();
    const code = inputCode.value.trim().replace(/\D/g, '');
    if (!name) return toast('닉네임을 입력해주세요.');
    if (code.length !== 4) return toast('4자리 방 코드를 입력해주세요.');
    localStorage.setItem('tt_name', name);
    socket.emit('join_room', { code, name });
  });

  document.getElementById('btn-leave-lobby').addEventListener('click', () => {
    socket.emit('leave_room');
    roomCode = null;
    isHost = false;
    updateResetButtonVisibility();
    showScreen('landing');
  });

  // ---------- Host reset ----------
  const btnResetRoom = document.getElementById('btn-reset-room');
  function updateResetButtonVisibility() {
    btnResetRoom.classList.toggle('hidden', !(isHost && roomCode));
  }
  btnResetRoom.addEventListener('click', () => {
    if (!confirm('정말 게임을 리셋하고 모두 대기실로 되돌릴까요?')) return;
    socket.emit('reset_room');
  });

  // ---------- Socket base events ----------
  socket.on('connect', () => { myId = socket.id; });

  socket.on('error_msg', (msg) => toast(msg));

  socket.on('room_joined', ({ code }) => {
    roomCode = code;
    document.getElementById('lobby-code').textContent = code;
    showScreen('lobby');
  });

  socket.on('room_update', (room) => {
    isHost = room.hostId === myId;
    updateResetButtonVisibility();
    if (room.state === 'lobby') {
      clearInterval(timerInterval);
      renderLobby(room);
      showScreen('lobby');
    } else if (['word', 'draw', 'guess'].includes(room.state)) {
      updateWaitingCount(room);
    }
  });

  function renderLobby(room) {
    const list = document.getElementById('player-list');
    list.innerHTML = '';
    room.players.forEach((p) => {
      const li = document.createElement('li');
      li.className = (p.id === myId ? 'me ' : '') + (p.connected ? '' : 'offline');
      const left = document.createElement('div');
      left.className = 'player-name';
      left.innerHTML = `${p.isHost ? '<span class="crown">👑</span>' : ''}<span>${escapeHtml(p.name)}${p.id === myId ? ' (나)' : ''}</span>`;
      const badge = document.createElement('span');
      badge.className = 'badge' + (p.ready ? ' ready' : '');
      badge.textContent = p.ready ? '준비 완료' : '대기 중';
      li.append(left, badge);
      list.appendChild(li);
    });

    const me = room.players.find((p) => p.id === myId);
    const btnReady = document.getElementById('btn-ready');
    btnReady.textContent = me && me.ready ? '준비 취소' : '준비 완료';

    const btnStart = document.getElementById('btn-start');
    btnStart.classList.toggle('hidden', !isHost);
    const count = room.players.length;
    const allReady = room.players.every((p) => p.ready);
    btnStart.disabled = !(isHost && count >= 3 && count <= 8 && allReady);
    btnStart.textContent = count < 3
      ? `게임 시작 (최소 3명 필요)`
      : !allReady
        ? '게임 시작 (모두 준비 필요)'
        : '게임 시작';
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  document.getElementById('btn-ready').addEventListener('click', () => {
    socket.emit('toggle_ready');
  });
  document.getElementById('btn-start').addEventListener('click', () => {
    socket.emit('start_game');
  });

  function updateWaitingCount(room) {
    const el = document.getElementById('waiting-count');
    if (el) el.textContent = `${room.submittedCount} / ${room.totalToSubmit} 명 제출 완료`;
  }

  // ---------- Timer ----------
  function startTimer(duration, endsAt) {
    clearInterval(timerInterval);
    const fill = document.getElementById('timer-fill');
    const text = document.getElementById('timer-text');
    fill.classList.remove('warn');

    function tick() {
      const remainMs = endsAt - Date.now();
      const remain = Math.max(0, Math.ceil(remainMs / 1000));
      text.textContent = remain + 's';
      const pct = Math.max(0, Math.min(100, (remainMs / (duration * 1000)) * 100));
      fill.style.width = pct + '%';
      if (remain <= 10) fill.classList.add('warn');
      if (remainMs <= 0) {
        clearInterval(timerInterval);
        autoSubmitOnTimeout();
      }
    }
    tick();
    timerInterval = setInterval(tick, 250);
  }

  // Time's up and the player never pressed submit: send whatever they have
  // right now (partial drawing, typed-so-far guess, etc.) instead of letting
  // the server fall back to a blank placeholder for the next player.
  function autoSubmitOnTimeout() {
    if (hasSubmittedThisPhase) return;
    if (currentPhaseType === 'word') submitWordNow();
    else if (currentPhaseType === 'draw') submitDrawingNow();
    else if (currentPhaseType === 'guess') submitGuessNow();
  }

  // ---------- Game phase handling ----------
  socket.on('phase_start', (data) => {
    hasSubmittedThisPhase = false;
    currentPhaseType = data.phase;
    showScreen('game');
    document.getElementById('game-round').textContent =
      data.phase === 'word' ? '단어 정하기' : `${data.round}`;
    startTimer(data.duration, data.endsAt);

    if (data.phase === 'word') {
      showPhase('word');
      const input = document.getElementById('input-word');
      input.value = '';
      input.focus();
      document.getElementById('btn-random-word').dataset.suggestion = data.task.suggestion;
    } else if (data.phase === 'draw') {
      showPhase('draw');
      document.getElementById('draw-word').textContent = data.task.content;
      resetCanvas();
    } else if (data.phase === 'guess') {
      showPhase('guess');
      document.getElementById('guess-image').src = data.task.content || '';
      const input = document.getElementById('input-guess');
      input.value = '';
      input.focus();
    }
  });

  document.getElementById('btn-random-word').addEventListener('click', (e) => {
    document.getElementById('input-word').value = e.currentTarget.dataset.suggestion || '';
  });

  function submitWordNow() {
    if (hasSubmittedThisPhase) return;
    hasSubmittedThisPhase = true;
    const word = document.getElementById('input-word').value.trim();
    socket.emit('submit_word', { word });
    showPhase('waiting');
  }

  document.getElementById('btn-submit-word').addEventListener('click', () => {
    if (hasSubmittedThisPhase) return;
    const word = document.getElementById('input-word').value.trim();
    if (!word) return toast('단어를 입력해주세요.');
    submitWordNow();
  });

  function submitGuessNow() {
    if (hasSubmittedThisPhase) return;
    hasSubmittedThisPhase = true;
    const guess = document.getElementById('input-guess').value.trim();
    socket.emit('submit_guess', { guess });
    showPhase('waiting');
  }

  document.getElementById('btn-submit-guess').addEventListener('click', () => {
    if (hasSubmittedThisPhase) return;
    const guess = document.getElementById('input-guess').value.trim();
    if (!guess) return toast('정답을 입력해주세요.');
    submitGuessNow();
  });

  // ---------- Canvas drawing ----------
  const canvas = document.getElementById('draw-canvas');
  const ctx = canvas.getContext('2d');
  let strokes = []; // array of {color, size, points:[{x,y}]}
  let currentStroke = null;
  let drawing = false;
  let brushColor = '#1a1a1a';
  let brushSize = 5;

  function resetCanvas() {
    strokes = [];
    currentStroke = null;
    redraw();
  }

  function redraw() {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    strokes.forEach((s) => paintStroke(s));
  }

  function paintStroke(s) {
    if (s.points.length < 2) {
      if (s.points.length === 1) {
        ctx.beginPath();
        ctx.arc(s.points[0].x, s.points[0].y, s.size / 2, 0, Math.PI * 2);
        ctx.fillStyle = s.color;
        ctx.fill();
      }
      return;
    }
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(s.points[0].x, s.points[0].y);
    for (let i = 1; i < s.points.length; i++) {
      ctx.lineTo(s.points[i].x, s.points[i].y);
    }
    ctx.stroke();
  }

  function getPos(e) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return { x: (clientX - rect.left) * scaleX, y: (clientY - rect.top) * scaleY };
  }

  function startDraw(e) {
    e.preventDefault();
    drawing = true;
    currentStroke = { color: brushColor, size: brushSize, points: [getPos(e)] };
    strokes.push(currentStroke);
    redraw();
  }
  function moveDraw(e) {
    if (!drawing) return;
    e.preventDefault();
    currentStroke.points.push(getPos(e));
    redraw();
  }
  function endDraw() {
    drawing = false;
    currentStroke = null;
  }

  canvas.addEventListener('mousedown', startDraw);
  canvas.addEventListener('mousemove', moveDraw);
  window.addEventListener('mouseup', endDraw);
  canvas.addEventListener('touchstart', startDraw, { passive: false });
  canvas.addEventListener('touchmove', moveDraw, { passive: false });
  canvas.addEventListener('touchend', endDraw);

  document.querySelectorAll('.color-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.color-swatch').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      brushColor = btn.dataset.color;
    });
  });
  document.querySelectorAll('.size-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.size-swatch').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      brushSize = Number(btn.dataset.size);
    });
  });
  document.querySelector('.color-swatch').classList.add('active');
  document.querySelector('.size-swatch[data-size="5"]').classList.add('active');

  document.getElementById('btn-undo').addEventListener('click', () => {
    strokes.pop();
    redraw();
  });
  document.getElementById('btn-clear').addEventListener('click', () => {
    strokes = [];
    redraw();
  });

  function submitDrawingNow() {
    if (hasSubmittedThisPhase) return;
    hasSubmittedThisPhase = true;
    // Send whatever is currently on the canvas, even if the player never
    // clicked submit (e.g. ran out of time) — a partial drawing beats a
    // blank one for whoever guesses it next.
    const imageData = canvas.toDataURL('image/png', 0.8);
    socket.emit('submit_drawing', { imageData });
    showPhase('waiting');
  }

  document.getElementById('btn-submit-drawing').addEventListener('click', submitDrawingNow);

  // ---------- Reveal ----------
  socket.on('reveal_data', ({ books, players }) => {
    showScreen('reveal');
    clearInterval(timerInterval);

    const scoreBoard = document.getElementById('score-board');
    scoreBoard.innerHTML = '';
    [...players].sort((a, b) => b.score - a.score).forEach((p) => {
      const li = document.createElement('li');
      li.innerHTML = `<span>${p.isHost ? '👑 ' : ''}${escapeHtml(p.name)}</span><span class="score-val">${p.score}점</span>`;
      scoreBoard.appendChild(li);
    });

    const timelines = document.getElementById('timelines');
    timelines.innerHTML = '';
    books.forEach((book) => {
      const card = document.createElement('div');
      card.className = 'timeline-card' + (book.matched ? ' matched' : '');

      const header = document.createElement('div');
      header.className = 'timeline-header';
      header.innerHTML = `
        <span class="timeline-title">${escapeHtml(book.ownerName)}의 단어: "${escapeHtml(book.originalWord)}"</span>
        <span class="timeline-result ${book.matched ? 'win' : ''}">${book.matched ? '✓ 원래 단어와 일치!' : '변형됨'}</span>
      `;
      card.appendChild(header);

      const strip = document.createElement('div');
      strip.className = 'timeline-strip';

      const startItem = document.createElement('div');
      startItem.className = 'timeline-item';
      startItem.innerHTML = `<div class="timeline-word">${escapeHtml(book.originalWord)}</div><div class="timeline-by">시작 단어 · ${escapeHtml(book.ownerName)}</div>`;
      strip.appendChild(startItem);

      book.entries.forEach((entry) => {
        const item = document.createElement('div');
        item.className = 'timeline-item';
        if (entry.type === 'drawing') {
          item.innerHTML = entry.content
            ? `<img src="${entry.content}" alt="drawing" />`
            : `<div class="timeline-word">(제출 안 함)</div>`;
        } else {
          item.innerHTML = `<div class="timeline-word">${escapeHtml(entry.content || '(제출 안 함)')}</div>`;
        }
        item.innerHTML += `<div class="timeline-by">${escapeHtml(entry.playerName)}</div>`;
        strip.appendChild(item);
      });

      card.appendChild(strip);
      timelines.appendChild(card);
    });

    document.getElementById('btn-play-again').classList.toggle('hidden', !isHost);
  });

  document.getElementById('btn-play-again').addEventListener('click', () => {
    socket.emit('play_again');
  });
})();
