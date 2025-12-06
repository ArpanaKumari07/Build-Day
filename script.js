(() => {
  "use strict";

  const STORAGE_KEY = "livelylist-v1";

  // DOM
  const form = document.getElementById("task-form");
  const titleInput = document.getElementById("title");
  const deadlineInput = document.getElementById("deadline");
  const prioritySelect = document.getElementById("priority");
  const tasksList = document.getElementById("tasks");
  const toastEl = document.getElementById("toast");
  const soundToggle = document.getElementById("sound-toggle");
  const segButtons = Array.from(document.querySelectorAll(".seg"));
  const statsEl = document.getElementById("stats");
  const screenFlash = (() => {
    const el = document.createElement("div");
    el.className = "screen-flash";
    document.body.appendChild(el);
    return el;
  })();

  // in-memory
  let tasks = []; // array of task objects
  let timer = null; // interval for countdown updates
  let audioAllowed = false;
  let audioEngine = null; // instance of AudioEngine
  let filterMode = "all";

  // Expose read-only debug window._lively
  Object.defineProperty(window, "_lively", {
    value: {
      get tasks() { return tasks.map(t => ({...t})); },
      get audioAllowed() { return audioAllowed; },
      STORAGE_KEY
    },
    writable: false,
    configurable: false
  });

//     Utilities
  const uid = (len = 6) => {
    const a = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
    let s = "";
    for (let i = 0; i < len; i++) s += a[(Math.random() * a.length) | 0];
    return s;
  };

  const nowISO = () => new Date().toISOString();

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
    } catch (e) {
      console.warn("Could not save tasks", e);
    }
    renderStats();
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) tasks = parsed.map(normalizeTask);
    } catch (e) {
      console.warn("Failed to load tasks", e);
    }
  }

  function normalizeTask(t) {
    // ensure expected shape
    return {
      id: t.id || uid(6),
      title: String(t.title || "").trim(),
      createdAt: t.createdAt || nowISO(),
      done: !!t.done,
      deadline: t.deadline || null, // ISO or null
      priority: t.priority || "medium",
      popped: !!t.popped, // UI animation flag
      dueNotified: !!t.dueNotified // whether expiry was already processed
    };
  }

  function showToast(msg, timeout = 2500) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastEl._hideTimeout);
    toastEl._hideTimeout = setTimeout(() => {
      toastEl.classList.remove("show");
    }, timeout);
  }

  function formatCountdown(deadlineISO) {
    if (!deadlineISO) return "";
    const target = new Date(deadlineISO).getTime();
    const diff = Math.max(0, target - Date.now());
    const s = Math.floor(diff / 1000);
    if (s <= 0) return "0s";
    const days = Math.floor(s / 86400);
    const hours = Math.floor((s % 86400) / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${mins}m`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
  }

  function isToday(dateISO) {
    if (!dateISO) return false;
    const d = new Date(dateISO);
    const today = new Date();
    return d.getFullYear() === today.getFullYear() &&
      d.getMonth() === today.getMonth() &&
      d.getDate() === today.getDate();
  }
  function isTomorrow(dateISO) {
    if (!dateISO) return false;
    const d = new Date(dateISO);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return d.getFullYear() === tomorrow.getFullYear() &&
      d.getMonth() === tomorrow.getMonth() &&
      d.getDate() === tomorrow.getDate();
  }
  function isLater(dateISO) {
    if (!dateISO) return true;
    return !isToday(dateISO) && !isTomorrow(dateISO) && new Date(dateISO) > new Date();
  }

  function isDueTask(t) {
    return t.deadline && !t.done && new Date(t.deadline).getTime() <= Date.now();
  }


//   Audio engine (Web Audio + fallback)

     class AudioEngine {
    constructor() {
      this.ctx = null;
      this.gain = null;
      this.supportsOffline = typeof OfflineAudioContext === "function";
      this.fallbackAudioEls = {}; // stores Blobs for names
      this._init();
    }

    async _init() {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) throw new Error("No AudioContext");
        this.ctx = new AudioCtx({ latencyHint: "interactive" });
        this.gain = this.ctx.createGain();
        this.gain.gain.value = 0.9;
        this.gain.connect(this.ctx.destination);
      } catch (e) {
        this.ctx = null;
      }
    }

    async ensureStartedByUser() {
      if (!this.ctx) return false;
      if (this.ctx.state === "running") return true;
      try {
        await this.ctx.resume();
        return this.ctx.state === "running";
      } catch (e) {
        return false;
      }
    }

    playOsc({ type = "sine", freq = 440, duration = 0.12, detune = 0 }) {
      if (!this.ctx) return this._fallbackRenderAndPlay({ type, freq, duration, detune });
      try {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = type;
        osc.frequency.value = freq;
        osc.detune.value = detune;
        g.gain.value = 0.0001;
        osc.connect(g);
        g.connect(this.gain);
        const t = this.ctx.currentTime;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.8, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + duration);
        osc.start(t);
        osc.stop(t + duration + 0.02);
        return true;
      } catch (e) {
        return this._fallbackRenderAndPlay({ type, freq, duration, detune });
      }
    }

    playExpiry() {
      if (this.ctx) {
        try {
          const now = this.ctx.currentTime;
          const g = this.ctx.createGain();
          g.connect(this.gain);
          g.gain.value = 0.0001;
          const osc = this.ctx.createOscillator();
          osc.type = "square";
          osc.frequency.setValueAtTime(880, now);
          osc.frequency.linearRampToValueAtTime(440, now + 0.32);
          osc.connect(g);
          g.gain.setValueAtTime(0.0001, now);
          g.gain.exponentialRampToValueAtTime(0.9, now + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
          osc.start(now);
          osc.stop(now + 0.36);
          return true;
        } catch (e) {
          return this._fallbackRenderAndPlay({ type: "square", freq: 880, duration: 0.36 });
        }
      } else {
        return this._fallbackRenderAndPlay({ type: "square", freq: 880, duration: 0.36 });
      }
    }

    async _fallbackRenderAndPlay({ type = "sine", freq = 440, duration = 0.15, detune = 0 }) {
      if (!this.supportsOffline) {
        return false;
      }
      const key = `${type}:${freq}:${duration}:${detune}`;
      if (this.fallbackAudioEls[key]) {
        this.fallbackAudioEls[key].currentTime = 0;
        this.fallbackAudioEls[key].play().catch(()=>{});
        return true;
      }
      try {
        const sampleRate = 44100;
        const offlineCtx = new OfflineAudioContext(1, sampleRate * (duration + 0.05), sampleRate);
        const osc = offlineCtx.createOscillator();
        osc.type = type;
        osc.frequency.value = freq;
        const g = offlineCtx.createGain();
        g.gain.value = 0.0001;
        osc.connect(g);
        g.connect(offlineCtx.destination);
        osc.start(0);
        g.gain.exponentialRampToValueAtTime(0.8, 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, duration - 0.01);
        osc.stop(duration + 0.02);
        const buffer = await offlineCtx.startRendering();
        const wav = audioBufferToWav(buffer);
        const blob = new Blob([wav], { type: "audio/wav" });
        const url = URL.createObjectURL(blob);
        const audio = document.createElement("audio");
        audio.src = url;
        audio.setAttribute("preload","auto");
        audio.style.display = "none";
        document.body.appendChild(audio);
        audio.play().catch(()=>{});
        this.fallbackAudioEls[key] = audio;
        setTimeout(()=>{ try{ URL.revokeObjectURL(url) }catch(e){} }, 60000);
        return true;
      } catch (e) {
        console.warn("fallback render failed", e);
        return false;
      }
    }
  }

  function audioBufferToWav(buffer) {
    const numChannels = Math.min(2, buffer.numberOfChannels);
    const sampleRate = buffer.sampleRate;
    const bitDepth = 16;
    const samples = buffer.getChannelData(0);
    const blockAlign = numChannels * bitDepth / 8;
    const bufferLength = 44 + samples.length * (bitDepth / 8);
    const arrayBuffer = new ArrayBuffer(bufferLength);
    const view = new DataView(arrayBuffer);
    writeString(view, 0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitDepth, true);
    writeString(view, 36, 'data');
    view.setUint32(40, samples.length * 2, true);
    floatTo16BitPCM(view, 44, samples);
    return view;
  }
  function writeString(view, offset, string) {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  }
  function floatTo16BitPCM(output, offset, input) {
    for (let i = 0; i < input.length; i++, offset += 2) {
      let s = Math.max(-1, Math.min(1, input[i]));
      s = s < 0 ? s * 0x8000 : s * 0x7FFF;
      output.setInt16(offset, s, true);
    }
  }

  /* -------------------------
     Rendering
  ---------------------------*/

  function priorityEmoji(priority) {
    return priority === "high" ? "🔥" : priority === "medium" ? "☀️" : "🌿";
  }

  function createTaskElement(task, animate = false) {
    const li = document.createElement("li");
    li.className = "task";
    li.dataset.id = task.id;

    if (task.done) li.classList.add("done");
    if (isDueTask(task)) li.classList.add("due");

    // token => priority emoji
    const token = document.createElement("div");
    token.className = `token ${task.priority}`;
    token.textContent = priorityEmoji(task.priority);
    li.appendChild(token);

    // meta
    const meta = document.createElement("div");
    meta.className = "task-meta";

    const row = document.createElement("div");
    row.className = "task-row";

    const title = document.createElement("div");
    title.className = "title";
    title.textContent = task.title;

    const actions = document.createElement("div");
    actions.className = "actions";

    // countdown
    const small = document.createElement("div");
    small.className = "small";
    small.setAttribute("data-countdown-for", task.id);
    small.textContent = task.deadline ? formatCountdown(task.deadline) : "";
    actions.appendChild(small);

    // due badge if due now
    if (isDueTask(task)) {
      const dueBadge = document.createElement("span");
      dueBadge.className = "badge-due";
      dueBadge.textContent = "DUE";
      actions.appendChild(dueBadge);
    }

    // priority change button
    const prBtn = document.createElement("button");
    prBtn.className = "btn-delete";
    prBtn.title = "Change priority";
    prBtn.setAttribute("aria-label", "Change priority");
    prBtn.textContent = priorityEmoji(task.priority);
    prBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cyclePriority(task.id);
    });
    actions.appendChild(prBtn);

    // delete
    const del = document.createElement("button");
    del.className = "btn-delete";
    del.title = "Delete task";
    del.setAttribute("aria-label", "Delete task");
    del.textContent = "🗑️";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      removeTask(task.id);
    });
    actions.appendChild(del);

    row.appendChild(title);
    row.appendChild(actions);

    meta.appendChild(row);

    // secondary small info: created time only (no id)
    const sub = document.createElement("div");
    sub.className = "small";
    sub.textContent = `${new Date(task.createdAt).toLocaleString()}`;
    meta.appendChild(sub);

    li.appendChild(meta);

    // click toggles done
    li.addEventListener("click", () => toggleDone(task.id));

    // animate token pop
    if (animate) {
      requestAnimationFrame(()=> token.classList.add("pop"));
      setTimeout(()=> token.classList.remove("pop"), 900);
    }

    return li;
  }

  function render() {
    tasksList.innerHTML = "";
    const filtered = tasks
      .filter(t => {
        if (filterMode === "all") return true;
        if (filterMode === "today") return isToday(t.deadline);
        if (filterMode === "tomorrow") return isTomorrow(t.deadline);
        if (filterMode === "later") return isLater(t.deadline);
        if (filterMode === "due") return isDueTask(t);
        return true;
      })
      .sort((a,b) => {
        if (a.done !== b.done) return a.done ? 1 : -1;
        const prOrder = { high: 0, medium: 1, low: 2 };
        if (prOrder[a.priority] !== prOrder[b.priority]) return prOrder[a.priority] - prOrder[b.priority];
        if (a.deadline && b.deadline) return new Date(a.deadline) - new Date(b.deadline);
        if (a.deadline && !b.deadline) return -1;
        if (!a.deadline && b.deadline) return 1;
        return new Date(a.createdAt) - new Date(b.createdAt);
      });

    filtered.forEach(t => {
      const el = createTaskElement(t, !t.popped);
      tasksList.appendChild(el);
      const idx = tasks.findIndex(x=>x.id===t.id);
      if (idx >= 0) { tasks[idx].popped = true; }
    });

    save();
    announce(`${filtered.length} tasks visible`);
  }

  function renderStats() {
    const total = tasks.length;
    const doneCount = tasks.filter(t=>t.done).length;
    const dueCount = tasks.filter(t=>isDueTask(t)).length;
    statsEl.textContent = `${total} tasks — ${doneCount} done — ${dueCount} due`;
  }

  function announce(text) {
    const liveAnn = document.createElement("div");
    liveAnn.setAttribute("aria-hidden","true");
    liveAnn.style.position="absolute";
    liveAnn.style.left="-9999px";
    liveAnn.style.height="1px";
    liveAnn.textContent = text;
    document.body.appendChild(liveAnn);
    setTimeout(()=> document.body.removeChild(liveAnn), 900);
  }

  /* -------------------------
     Actions
  ---------------------------*/

  function addTask({ title, deadline = null, priority = "medium" }) {
    const t = normalizeTask({
      id: uid(6),
      title,
      deadline: deadline ? new Date(deadline).toISOString() : null,
      priority,
      createdAt: nowISO(),
      done: false,
      popped: false,
      dueNotified: false
    });
    tasks.push(t);
    save();
    render();
    showToast("Task added");
    announce("Task added: " + t.title);
    if (audioAllowed) {
      audioEngine.playOsc({ type: "sine", freq: 720, duration: 0.12 });
    }
  }

  function removeTask(id) {
    const idx = tasks.findIndex(t => t.id === id);
    if (idx === -1) return;
    const removed = tasks.splice(idx,1)[0];
    save();
    render();
    showToast("Task removed");
    announce("Task removed: " + removed.title);
  }

  function toggleDone(id) {
    const t = tasks.find(x => x.id === id);
    if (!t) return;
    t.done = !t.done;
    if (!t.done) t.dueNotified = false;
    save();
    render();
    showToast(t.done ? "Task completed" : "Marked as not done");
    announce(t.done ? "Completed: " + t.title : "Marked not done: " + t.title);
    if (t.done) {
      if (audioAllowed) {
        audioEngine.playOsc({ type: "triangle", freq: 880, duration: 0.12 });
      }
    }
  }

  function cyclePriority(id) {
    const t = tasks.find(x => x.id === id);
    if (!t) return;
    const order = ["high","medium","low"];
    const i = order.indexOf(t.priority);
    t.priority = order[(i+1)%order.length];
    save(); render();
    showToast("Priority updated");
  }

  /* -------------------------
     Deadline checking loop
  ---------------------------*/
  function startTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      tasks.forEach(t => {
        const el = document.querySelector(`[data-countdown-for="${t.id}"]`);
        if (el) el.textContent = t.deadline ? formatCountdown(t.deadline) : "";
        if (t.deadline && !t.done && !t.dueNotified) {
          const target = new Date(t.deadline).getTime();
          if (Date.now() >= target) {
            t.dueNotified = true;
            const node = document.querySelector(`li.task[data-id="${t.id}"]`);
            if (node) node.classList.add("due");
            showToast(`Task due: ${t.title}`);
            announce(`Task due: ${t.title}`);
            audioEngine && audioAllowed ? audioEngine.playExpiry() : audioEngine && audioEngine.playExpiry();
            try { navigator.vibrate && navigator.vibrate([150,70,150]); } catch(e){}
            screenFlash.classList.add("active");
            setTimeout(()=> screenFlash.classList.remove("active"), 600);
            save();
          }
        }
      });
    }, 1000);
  }

  /* -------------------------
     Form handlers & UI wiring
  ---------------------------*/
  function wireUI() {
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const title = titleInput.value.trim();
      if (!title) {
        showToast("Title is required");
        titleInput.focus();
        return;
      }
      const deadline = deadlineInput.value || null;
      const priority = prioritySelect.value;
      addTask({ title, deadline, priority });
      form.reset();
      prioritySelect.value = "medium";
      titleInput.focus();
    });

    document.getElementById("clear-btn").addEventListener("click", (e) => {
      form.reset();
      prioritySelect.value = "medium";
      titleInput.focus();
    });

    soundToggle.addEventListener("click", async (e) => {
      const wasEnabled = !!localStorage.getItem("livelylist-sound-enabled");
      if (wasEnabled) {
        localStorage.removeItem("livelylist-sound-enabled");
        audioAllowed = false;
        soundToggle.textContent = "🔊 Enable sound";
        soundToggle.setAttribute("aria-pressed","false");
        showToast("Sound disabled");
      } else {
        const ok = await enableAudio();
        if (ok) {
          localStorage.setItem("livelylist-sound-enabled", "1");
          audioAllowed = true;
          soundToggle.textContent = "🔊 Sound on";
          soundToggle.setAttribute("aria-pressed","true");
          showToast("Sound enabled");
        } else {
          showToast("Could not enable audio");
        }
      }
    });

    segButtons.forEach(b => b.addEventListener("click",(ev)=>{
      segButtons.forEach(x=>{
        x.classList.toggle("active", x===b);
        x.setAttribute("aria-selected", x===b ? "true":"false");
      });
      filterMode = b.dataset.filter;
      render();
    }));

    const firstGesture = () => {
      if (audioEngine && !audioAllowed) {
        audioEngine.ensureStartedByUser().then(r => {
          if (r) {
            audioAllowed = true;
            localStorage.setItem("livelylist-sound-enabled", "1");
            soundToggle.textContent = "🔊 Sound on";
            soundToggle.setAttribute("aria-pressed","true");
          }
        }).catch(()=>{});
      }
      window.removeEventListener("pointerdown", firstGesture);
      window.removeEventListener("keydown", firstGesture);
    };
    window.addEventListener("pointerdown", firstGesture, { once: true });
    window.addEventListener("keydown", firstGesture, { once: true });
  }

  async function enableAudio() {
    if (!audioEngine) audioEngine = new AudioEngine();
    if (audioEngine.ctx) {
      const ok = await audioEngine.ensureStartedByUser();
      if (!ok) {
        const fb = await audioEngine._fallbackRenderAndPlay({ type: "sine", freq: 660, duration: 0.08 });
        if (fb) return true;
        return false;
      }
      return ok;
    } else {
      const fb = await audioEngine._fallbackRenderAndPlay({ type: "sine", freq: 660, duration: 0.08 });
      return !!fb;
    }
  }

  /* -------------------------
     Start up
  ---------------------------*/
  function init() {
    load();
    audioEngine = new AudioEngine();
    if (localStorage.getItem("livelylist-sound-enabled")) {
      audioEngine.ensureStartedByUser().then(ok => {
        audioAllowed = !!ok;
        soundToggle.textContent = audioAllowed ? "🔊 Sound on" : "🔊 Enable sound";
        soundToggle.setAttribute("aria-pressed", String(audioAllowed));
      }).catch(()=>{});
    } else {
      soundToggle.textContent = "🔊 Enable sound";
      soundToggle.setAttribute("aria-pressed","false");
    }

    render();
    renderStats();
    startTimer();
    wireUI();

    if (audioAllowed) {
      audioEngine.playOsc({ type: "sine", freq: 520, duration: 0.06 });
    }

    showToast("Welcome to LivelyList — add your first task!");
  }

  window.addEventListener("beforeunload", () => {
    if (timer) clearInterval(timer);
    save();
  });

  init();

})();
