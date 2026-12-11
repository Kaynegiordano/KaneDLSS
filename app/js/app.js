'use strict';

const PRESETS = {
  faithful: { denoise: 0.20, strength: 0.85, lockEndpoints: true },
  balanced: { denoise: 0.50, strength: 1.00, lockEndpoints: true },
  max: { denoise: 1.00, strength: 1.00, lockEndpoints: false },
};

const GEN_PRESETS = {
  turbo: { steps: 8, sampler: 'euler', shiftV: 8, shiftA: 4, preferTurbo: true },
  standard: { steps: 22, sampler: 'res_multistep', shiftV: 11, shiftA: 3, preferTurbo: false },
  hq: { steps: 28, sampler: 'res_multistep', shiftV: 12, shiftA: 3, preferTurbo: false },
};

const state = {
  appMode: 'generate',
  video: null,
  outputPath: null,
  target: '2K',
  busy: false,
  view: 'before',
  defaultOutputDir: 'C:\\KaneOS\\output\\kane-dlss',
  startTime: 0,
  timerHandle: null,
  roiEnabled: false,
  roi: { x: 0.40, y: 0.22, w: 0.20, h: 0.12 },
  multiZoneEnabled: false,
  zonesPreviewUrl: null,
  rifeFps: 0,
  rifeOnly: false,
  genFirstImg: null,
  genLastImg: null,
  genDuration: 8,
  genQuality: 'standard',
  genDlssLevel: 'off',
  models: null,
};

const $ = id => document.getElementById(id);

function toFileUrl(p) {
  return 'file:///' + p.replace(/\\/g, '/').replace(/#/g, '%23').replace(/\?/g, '%3F');
}

function formatSize(bytes) {
  if (!bytes) return '0 Mo';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} Go` : `${mb.toFixed(1)} Mo`;
}

function denoiseLabel(val) {
  const v = Number(val);
  if (v <= 0.05) return `${v.toFixed(2)} (upscale seul)`;
  if (v <= 0.35) return `${v.toFixed(2)} (1 step)`;
  if (v <= 0.75) return `${v.toFixed(2)} (2 steps)`;
  return `${v.toFixed(2)} (3 steps)`;
}

function appendLog(line) {
  const pre = $('engine-log');
  pre.textContent += (pre.textContent ? '\n' : '') + line;
  if (pre.textContent.length > 24000) {
    pre.textContent = pre.textContent.slice(-18000);
  }
  pre.scrollTop = pre.scrollHeight;
}

function updateGpuUi(comfyOnline, gpu) {
  const dot = $('comfy-dot');
  const label = $('comfy-label');
  dot.className = 'dot ' + (comfyOnline ? 'online' : 'standby');
  label.textContent = comfyOnline ? 'ComfyUI : connecté' : 'ComfyUI : démarrage auto';

  if (gpu) {
    const usedGb = (gpu.vramUsedMb / 1024).toFixed(1);
    const totalGb = (gpu.vramTotalMb / 1024).toFixed(1);
    const pct = gpu.vramTotalMb > 0 ? Math.min(100, Math.round((gpu.vramUsedMb / gpu.vramTotalMb) * 100)) : 0;
    $('gpu-name').textContent = gpu.name.replace(/^NVIDIA GeForce\s+/i, '');
    $('gpu-vram').textContent = `${usedGb} / ${totalGb} Go · ${gpu.tempC}°C`;
    const fill = $('gpu-fill');
    fill.style.width = `${pct}%`;
    fill.classList.toggle('warn', pct >= 75 && pct < 90);
    fill.classList.toggle('danger', pct >= 90);
  }
}

const THEMES = ['dark', 'graphite', 'light'];
function applyTheme(name) {
  const t = THEMES.includes(name) ? name : 'dark';
  document.body.classList.remove('theme-dark', 'theme-graphite', 'theme-light');
  document.body.classList.add('theme-' + t);
  try { localStorage.setItem('kanedlss.theme', t); } catch {}
  window.kaneDlss?.setTheme?.(t);
}
applyTheme((() => { try { return localStorage.getItem('kanedlss.theme') || 'dark'; } catch { return 'dark'; } })());
$('btn-theme')?.addEventListener('click', () => {
  const cur = THEMES.find(t => document.body.classList.contains('theme-' + t)) || 'dark';
  applyTheme(THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length]);
});

function setView(view) {
  state.view = view;
  $('stage').dataset.view = view;
  document.querySelectorAll('#view-tabs .tab-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.view === view);
  });

  const hasBefore = Boolean(state.video);
  const hasAfter = Boolean(state.outputPath);
  $('empty-stage').classList.toggle('hidden', hasBefore);
  $('before-slot').classList.toggle('hidden', !hasBefore || (view === 'after' && hasAfter));
  $('after-slot').classList.toggle('hidden', !hasAfter || view === 'before');
  requestAnimationFrame(syncRoiOverlay);
}

function syncRoiOverlay() {
  const overlay = $('roi-overlay');
  const zImg = $('zones-preview-img');
  const vid = $('vid-before');
  const visibleBefore = state.video && !$('before-slot').classList.contains('hidden');
  if (!visibleBefore) {
    overlay.classList.add('hidden');
    zImg.classList.add('hidden');
    return;
  }
  const vw = vid.videoWidth || state.video.width;
  const vh = vid.videoHeight || state.video.height;
  const cw = vid.clientWidth;
  const ch = vid.clientHeight;
  if (!vw || !vh || !cw || !ch) return;

  const videoRatio = vw / vh;
  const boxRatio = cw / ch;
  let dispW, dispH, offX, offY;
  if (boxRatio > videoRatio) {
    dispH = ch;
    dispW = ch * videoRatio;
    offX = (cw - dispW) / 2;
    offY = 0;
  } else {
    dispW = cw;
    dispH = cw / videoRatio;
    offX = 0;
    offY = (ch - dispH) / 2;
  }

  if (state.zonesPreviewUrl && state.multiZoneEnabled) {
    zImg.src = state.zonesPreviewUrl;
    zImg.style.left = `${vid.offsetLeft + offX}px`;
    zImg.style.top = `${vid.offsetTop + offY}px`;
    zImg.style.width = `${dispW}px`;
    zImg.style.height = `${dispH}px`;
    zImg.classList.remove('hidden');
  } else {
    zImg.classList.add('hidden');
  }

  if (!state.roiEnabled) {
    overlay.classList.add('hidden');
    return;
  }

  // Leave bottom 36px uncovered so native video play/seek bar stays clickable
  const usableH = Math.max(20, dispH - 36);
  overlay.style.left = `${vid.offsetLeft + offX}px`;
  overlay.style.top = `${vid.offsetTop + offY}px`;
  overlay.style.width = `${dispW}px`;
  overlay.style.height = `${usableH}px`;
  overlay.dataset.fullH = String(dispH);
  overlay.classList.remove('hidden');

  const box = $('roi-box');
  box.style.left = `${state.roi.x * dispW}px`;
  box.style.top = `${state.roi.y * dispH}px`;
  box.style.width = `${state.roi.w * dispW}px`;
  box.style.height = `${state.roi.h * dispH}px`;

  const pxW = Math.round(state.roi.w * state.video.width);
  const pxH = Math.round(state.roi.h * state.video.height);
  const pxX = Math.round(state.roi.x * state.video.width);
  const pxY = Math.round(state.roi.y * state.video.height);
  $('roi-coords').textContent = `Zone : ${pxW}×${pxH} px (${pxX}, ${pxY})`;
}

function loadVideoInfo(info) {
  state.video = info;
  state.outputPath = null;
  state.zonesPreviewUrl = null;
  $('btn-hide-zones').classList.add('hidden');

  $('dropzone-title').textContent = info.name;
  $('dropzone-sub').textContent = 'Cliquez ou glissez une autre vidéo pour remplacer';

  $('meta-name').textContent = info.path;
  $('meta-tags').innerHTML = [
    `${info.width}×${info.height}`,
    `${info.fps} fps`,
    `${info.duration.toFixed(1)} s (${info.nbFrames} img)`,
    formatSize(info.sizeBytes),
    info.hasAudio ? 'Audio conservé' : 'Sans audio',
  ].map(t => `<span class="meta-tag">${t}</span>`).join('');
  $('video-meta').classList.remove('hidden');

  const vidBefore = $('vid-before');
  vidBefore.src = toFileUrl(info.path);
  vidBefore.load();

  $('vid-after').removeAttribute('src');
  $('tab-after').disabled = true;
  $('tab-split').disabled = true;
  $('btn-open-montage')?.classList.add('hidden');
  $('btn-open-output').classList.add('hidden');
  $('btn-show-folder').classList.add('hidden');
  $('result-banner').classList.add('hidden');
  $('btn-convert').disabled = state.busy;

  setView('before');
  $('status-text').textContent = state.roiEnabled
    ? `Prêt à traiter uniquement la zone choisie sur ${info.width}×${info.height}`
    : `Prêt à convertir (${info.width}×${info.height} → ${state.target})`;
  $('status-pct').textContent = '0 %';
  $('progress-fill').style.width = '0%';
}

function applyPreset(name) {
  const p = PRESETS[name];
  if (!p) return;
  document.querySelectorAll('#preset-group .preset-card').forEach(c => {
    c.classList.toggle('active', c.dataset.preset === name);
  });
  $('rng-denoise').value = String(p.denoise);
  $('val-denoise').textContent = denoiseLabel(p.denoise);
  $('rng-strength').value = String(p.strength);
  $('val-strength').textContent = p.strength.toFixed(2);
  $('chk-lock-endpoints').checked = p.lockEndpoints;
  paintRanges();
}

function setBusy(busy) {
  state.busy = busy;
  $('btn-convert').disabled = busy || !state.video;
  $('btn-cancel').classList.toggle('hidden', !busy);
  $('btn-generate').disabled = busy;
  $('btn-gen-cancel').classList.toggle('hidden', !busy);
  if (busy) {
    state.startTime = Date.now();
    if (state.timerHandle) clearInterval(state.timerHandle);
    state.timerHandle = setInterval(() => {
      const sec = Math.floor((Date.now() - state.startTime) / 1000);
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      $('btn-convert').textContent = `Conversion en cours… (${mm}:${ss})`;
      $('btn-generate').textContent = `Génération en cours… (${mm}:${ss})`;
    }, 1000);
  } else {
    $('live-preview-slot').classList.add('hidden');
    if (state.timerHandle) {
      clearInterval(state.timerHandle);
      state.timerHandle = null;
    }
    $('btn-convert').textContent = 'Convertir avec Kane DLSS';
    $('btn-generate').textContent = state.genDlssLevel !== 'off'
      ? `Générer + Kane DLSS (${state.target})`
      : 'Générer la vidéo (FL2VA)';
  }
}

async function init() {
  const data = await window.kaneDlss.init();
  state.defaultOutputDir = data.defaultOutputDir;
  $('input-output-dir').value = data.defaultOutputDir;
  updateGpuUi(data.comfyOnline, data.gpu);

  const fillSelect = (id, list, preferRegex) => {
    const sel = $(id);
    sel.innerHTML = '';
    for (const item of list) {
      const opt = document.createElement('option');
      opt.value = item;
      opt.textContent = item;
      sel.appendChild(opt);
    }
    if (preferRegex) {
      const match = list.find(x => preferRegex.test(x));
      if (match) sel.value = match;
    }
  };

  fillSelect('sel-unet', data.models.unets, /v5xs_pruned_graviton_int8/i);
  fillSelect('sel-gen-unet', data.models.unets, /v5xs_pruned_graviton_int8/i);
  fillSelect('sel-lora', data.models.loras, /open_h3_regenerate_2k/i);
  fillSelect('sel-upscaler', data.models.upscalers, /3d_conv/i);
  state.models = data.models;

  if (!data.models.loras.length) {
    appendLog('[Attention] Aucune LoRA Open-H3-Regenerate détectée dans C:\\KaneOS\\models\\Lora\\.');
  }
  if (data.rifeModel) {
    $('rife-model-tag').textContent = `(${data.rifeModel.replace(/\.[^.]+$/, '')})`;
  } else {
    $('rife-model-tag').textContent = '(modèle introuvable)';
  }

  window.kaneDlss.onStatus(st => {
    $('status-text').textContent = st.text || '';
    const pct = Math.max(0, Math.min(100, Number(st.percent || 0)));
    $('status-pct').textContent = `${pct} %`;
    $('progress-fill').style.width = `${pct}%`;
  });

  window.kaneDlss.onLog(line => appendLog(line));

  window.kaneDlss.onPreview(data => {
    if (!state.busy || !data?.dataUrl) return;
    const slot = $('live-preview-slot');
    const img = $('live-preview-img');
    const vid = $('live-preview-vid');
    if (data.mime && data.mime.startsWith('video/')) {
      img.classList.add('hidden');
      vid.classList.remove('hidden');
      vid.src = data.dataUrl;
      vid.play().catch(() => {});
    } else {
      vid.classList.add('hidden');
      vid.pause();
      img.classList.remove('hidden');
      img.src = data.dataUrl;
    }
    slot.classList.remove('hidden');
  });

  setInterval(async () => {
    try {
      const st = await window.kaneDlss.gpuStats();
      updateGpuUi(st.comfyOnline, st.gpu);
    } catch {}
  }, 3000);
}

// Drag & drop + file picker
const dz = $('dropzone');
dz.addEventListener('click', async ev => {
  if (ev.target.id === 'btn-pick-video') return;
  const info = await window.kaneDlss.pickVideo();
  if (info) loadVideoInfo(info);
});
$('btn-pick-video').addEventListener('click', async () => {
  const info = await window.kaneDlss.pickVideo();
  if (info) loadVideoInfo(info);
});
dz.addEventListener('dragover', ev => {
  ev.preventDefault();
  dz.classList.add('dragover');
});
dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
dz.addEventListener('drop', async ev => {
  ev.preventDefault();
  dz.classList.remove('dragover');
  const file = ev.dataTransfer?.files?.[0];
  if (!file) return;
  try {
    const filePath = window.kaneDlss.getPathForFile(file);
    if (!filePath) return;
    const info = await window.kaneDlss.probeVideo(filePath);
    loadVideoInfo(info);
  } catch (err) {
    appendLog(`[Erreur] ${err.message}`);
  }
});

// Target selection
document.querySelectorAll('#target-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.target = btn.dataset.target;
    document.querySelectorAll('#target-group .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    if (state.video && !state.busy) {
      $('status-text').textContent = `Prêt à convertir (${state.video.width}×${state.video.height} → ${state.target})`;
    }
  });
});

// RIFE FPS selection
document.querySelectorAll('#rife-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.rifeFps = Number(btn.dataset.fps) || 0;
    document.querySelectorAll('#rife-group .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    $('rife-only-wrap').classList.toggle('hidden', state.rifeFps === 0);
    if (state.rifeFps === 0) {
      state.rifeOnly = false;
      $('chk-rife-only').checked = false;
    }
  });
});
$('chk-rife-only').addEventListener('change', ev => {
  state.rifeOnly = ev.target.checked;
});

// Presets
document.querySelectorAll('#preset-group .preset-card').forEach(card => {
  card.addEventListener('click', () => applyPreset(card.dataset.preset));
});

// Sliders
$('rng-denoise').addEventListener('input', ev => {
  $('val-denoise').textContent = denoiseLabel(ev.target.value);
});
$('rng-strength').addEventListener('input', ev => {
  $('val-strength').textContent = Number(ev.target.value).toFixed(2);
});
$('rng-roi-feather').addEventListener('input', ev => {
  $('val-roi-feather').textContent = `${ev.target.value} %`;
});

// ROI controls & interactive rectangle
$('chk-roi').addEventListener('change', ev => {
  state.roiEnabled = ev.target.checked;
  if (state.roiEnabled && state.multiZoneEnabled) {
    state.multiZoneEnabled = false;
    $('chk-multizone').checked = false;
    $('multizone-body').classList.add('hidden');
  }
  $('roi-options').classList.toggle('hidden', !state.roiEnabled);
  if (state.roiEnabled && state.view === 'after') setView('before');
  syncRoiOverlay();
});

// Multi-Zone controls (Décor / Corps / Tête / Yeux)
$('chk-multizone').addEventListener('change', ev => {
  state.multiZoneEnabled = ev.target.checked;
  if (state.multiZoneEnabled && state.roiEnabled) {
    state.roiEnabled = false;
    $('chk-roi').checked = false;
    $('roi-options').classList.add('hidden');
  }
  $('multizone-body').classList.toggle('hidden', !state.multiZoneEnabled);
  syncRoiOverlay();
});

for (const zk of ['bg', 'body', 'head', 'eyes']) {
  const upd = () => {
    const d = Number($(`z-${zk}-denoise`).value).toFixed(2);
    const l = Number($(`z-${zk}-lora`).value).toFixed(2);
    $(`z-${zk}-vals`).textContent = `denoise ${d} · LoRA ${l}`;
  };
  $(`z-${zk}-denoise`).addEventListener('input', upd);
  $(`z-${zk}-lora`).addEventListener('input', upd);
}
$('rng-mz-feather').addEventListener('input', ev => {
  $('val-mz-feather').textContent = `${ev.target.value} px`;
});

$('btn-preview-zones').addEventListener('click', async () => {
  if (!state.video) {
    appendLog('[Multi-Zones] Importez d’abord une vidéo.');
    return;
  }
  const btn = $('btn-preview-zones');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Analyse…';
  try {
    const res = await window.kaneDlss.previewZones(state.video.path, Number($('rng-mz-feather').value));
    state.zonesPreviewUrl = res.previewDataUrl;
    $('btn-hide-zones').classList.remove('hidden');
    if (state.view === 'after') setView('before');
    syncRoiOverlay();
    appendLog(`[Multi-Zones] Aperçu prêt (Corps=${res.hasBody ? 'OK' : 'non'}, Tête=${res.hasHead ? 'OK' : 'non'}, Yeux=${res.hasEyes ? 'OK' : 'non'}).`);
  } catch (err) {
    appendLog(`[Multi-Zones] ${err?.message || err}`);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
});

$('btn-hide-zones').addEventListener('click', () => {
  state.zonesPreviewUrl = null;
  $('btn-hide-zones').classList.add('hidden');
  syncRoiOverlay();
});
$('btn-roi-reset').addEventListener('click', () => {
  state.roi = { x: 0.40, y: 0.22, w: 0.20, h: 0.12 };
  syncRoiOverlay();
});

async function runAutoDetect(mode, btn) {
  if (!state.video) {
    appendLog('[Kane Detailer] Importez d’abord une vidéo.');
    return;
  }
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Détection…';
  try {
    const res = await window.kaneDlss.detectRoi(state.video.path, mode);
    state.roi = { x: res.x, y: res.y, w: res.w, h: res.h };
    state.roiEnabled = true;
    $('chk-roi').checked = true;
    $('roi-options').classList.remove('hidden');
    if (state.view === 'after') setView('before');
    syncRoiOverlay();
    appendLog(`[Kane Detailer] ${mode === 'eyes' ? 'Yeux' : 'Visage'} détecté (${res.model}, conf ${(res.conf * 100).toFixed(0)} %).`);
  } catch (err) {
    appendLog(`[Kane Detailer] ${err?.message || err}`);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

$('btn-detect-eyes').addEventListener('click', () => runAutoDetect('eyes', $('btn-detect-eyes')));
$('btn-detect-face').addEventListener('click', () => runAutoDetect('face', $('btn-detect-face')));
$('vid-before').addEventListener('loadedmetadata', () => syncRoiOverlay());
window.addEventListener('resize', () => syncRoiOverlay());

(() => {
  const overlay = $('roi-overlay');
  let drag = null;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  overlay.addEventListener('mousedown', ev => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const rect = overlay.getBoundingClientRect();
    const fullH = Number(overlay.dataset.fullH) || rect.height;
    const nx = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
    const ny = clamp((ev.clientY - rect.top) / fullH, 0, 1);
    const handle = ev.target.dataset?.handle;
    if (handle) {
      drag = { mode: handle, startX: nx, startY: ny, orig: { ...state.roi }, rect, fullH };
    } else if (ev.target === $('roi-box')) {
      drag = { mode: 'move', startX: nx, startY: ny, orig: { ...state.roi }, rect, fullH };
    } else {
      drag = { mode: 'draw', startX: nx, startY: ny, orig: { x: nx, y: ny, w: 0.02, h: 0.02 }, rect, fullH };
    }
  });

  window.addEventListener('mousemove', ev => {
    if (!drag) return;
    const nx = clamp((ev.clientX - drag.rect.left) / drag.rect.width, 0, 1);
    const ny = clamp((ev.clientY - drag.rect.top) / drag.fullH, 0, 1);
    const dx = nx - drag.startX;
    const dy = ny - drag.startY;
    const o = drag.orig;

    if (drag.mode === 'move') {
      state.roi.x = clamp(o.x + dx, 0, 1 - o.w);
      state.roi.y = clamp(o.y + dy, 0, 1 - o.h);
    } else if (drag.mode === 'draw') {
      const x1 = Math.min(drag.startX, nx);
      const y1 = Math.min(drag.startY, ny);
      state.roi = {
        x: x1,
        y: y1,
        w: Math.max(0.03, Math.abs(nx - drag.startX)),
        h: Math.max(0.03, Math.abs(ny - drag.startY)),
      };
    } else {
      let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
      if (drag.mode.includes('w')) x1 = clamp(o.x + dx, 0, x2 - 0.03);
      if (drag.mode.includes('e')) x2 = clamp(o.x + o.w + dx, x1 + 0.03, 1);
      if (drag.mode.includes('n')) y1 = clamp(o.y + dy, 0, y2 - 0.03);
      if (drag.mode.includes('s')) y2 = clamp(o.y + o.h + dy, y1 + 0.03, 1);
      state.roi = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }
    syncRoiOverlay();
  });

  window.addEventListener('mouseup', () => { drag = null; });
})();

// Output directory toggle
$('chk-same-folder').addEventListener('change', ev => {
  $('output-dir-row').classList.toggle('hidden', ev.target.checked);
});
$('btn-pick-out').addEventListener('click', async () => {
  const dir = await window.kaneDlss.pickOutputDir();
  if (dir) $('input-output-dir').value = dir;
});

// View tabs + sync play
document.querySelectorAll('#view-tabs .tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!btn.disabled) setView(btn.dataset.view);
  });
});
$('vid-before').addEventListener('play', () => {
  if (state.view === 'split' && state.outputPath) {
    const v2 = $('vid-after');
    v2.currentTime = $('vid-before').currentTime;
    v2.play().catch(() => {});
  }
});
$('vid-before').addEventListener('pause', () => {
  if (state.view === 'split' && state.outputPath) $('vid-after').pause();
});
$('vid-before').addEventListener('seeked', () => {
  if (state.view === 'split' && state.outputPath) $('vid-after').currentTime = $('vid-before').currentTime;
});
$('vid-before').addEventListener('ratechange', () => {
  if (state.view === 'split' && state.outputPath) $('vid-after').playbackRate = $('vid-before').playbackRate;
});

$('btn-stage-pick-img')?.addEventListener('click', async () => {
  document.querySelector('#mode-tabs .mode-tab[data-mode="generate"]')?.click();
  const info = await window.kaneDlss.pickImage();
  if (info) updateGenImageSlot('first', info);
});
$('btn-stage-pick-vid')?.addEventListener('click', () => {
  document.querySelector('#mode-tabs .mode-tab[data-mode="enhance"]')?.click();
  $('btn-pick-video')?.click();
});

// Free VRAM
$('btn-free-vram').addEventListener('click', async () => {
  await window.kaneDlss.freeVram();
  appendLog('[Kane DLSS] Demande de libération VRAM envoyée à ComfyUI.');
});

// Open / Show output
$('btn-open-montage')?.addEventListener('click', async () => {
  if (!state.outputPath) return;
  try {
    await window.kaneDlss.openInKaneApp(state.outputPath);
    appendLog(`[Kane DLSS] Envoyé vers Montage (KaneApp) : ${state.outputPath}`);
  } catch (err) {
    appendLog(`[Erreur] ${err?.message || err}`);
  }
});
$('btn-open-output').addEventListener('click', () => {
  if (state.outputPath) window.kaneDlss.openFile(state.outputPath);
});
$('btn-show-folder').addEventListener('click', () => {
  if (state.outputPath) window.kaneDlss.showInFolder(state.outputPath);
});

// Passerelle entrante (ex. depuis KaneApp : --video ou --start)
window.kaneDlss.onBridgeMedia?.(async payload => {
  if (!payload?.path) return;
  try {
    if (payload.kind === 'video') {
      const tab = document.querySelector('#mode-tabs .mode-tab[data-mode="enhance"]');
      tab?.click();
      const info = await window.kaneDlss.probeVideo(payload.path);
      if (info) loadVideoInfo(info);
    } else if (payload.kind === 'image') {
      const tab = document.querySelector('#mode-tabs .mode-tab[data-mode="generate"]');
      tab?.click();
      const info = await window.kaneDlss.probeImage(payload.path);
      if (info) updateGenImageSlot('first', info);
    }
  } catch (err) {
    appendLog(`[Passerelle] Impossible de charger ${payload.path} : ${err?.message || err}`);
  }
});

// Cancel
$('btn-cancel').addEventListener('click', async () => {
  await window.kaneDlss.cancelConvert();
});
$('btn-gen-cancel').addEventListener('click', async () => {
  await window.kaneDlss.cancelConvert();
});

// Top-level Mode Tabs (Enhance vs Generate FL2VA)
document.querySelectorAll('#mode-tabs .mode-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    state.appMode = btn.dataset.mode;
    document.querySelectorAll('#mode-tabs .mode-tab').forEach(b => b.classList.toggle('active', b === btn));
    $('pane-enhance').classList.toggle('hidden', state.appMode !== 'enhance');
    $('pane-generate').classList.toggle('hidden', state.appMode !== 'generate');
    $('action-bar-enhance')?.classList.toggle('hidden', state.appMode !== 'enhance');
    $('action-bar-generate')?.classList.toggle('hidden', state.appMode !== 'generate');
    syncRoiOverlay();
  });
});

function updateGenImageSlot(slot, info) {
  if (slot === 'first') state.genFirstImg = info;
  else state.genLastImg = info;

  const thumb = $(slot === 'first' ? 'thumb-first' : 'thumb-last');
  const ph = $(slot === 'first' ? 'ph-first' : 'ph-last');
  const clr = $(slot === 'first' ? 'clr-first' : 'clr-last');

  if (info) {
    thumb.src = toFileUrl(info.path);
    thumb.classList.remove('hidden');
    ph.classList.add('hidden');
    clr.classList.remove('hidden');
  } else {
    thumb.removeAttribute('src');
    thumb.classList.add('hidden');
    ph.classList.remove('hidden');
    clr.classList.add('hidden');
  }

  const ref = state.genFirstImg || state.genLastImg;
  const meta = $('gen-img-meta');
  if (ref) {
    meta.innerHTML = [
      `Source : ${ref.width}×${ref.height}`,
      `Brouillon H3 : ${ref.draftWidth}×${ref.draftHeight}`,
      state.genFirstImg && state.genLastImg && state.genFirstImg.path === state.genLastImg.path ? 'Boucle FL2VA' : 'FL2VA',
    ].map(t => `<span class="meta-tag">${t}</span>`).join('');
    meta.classList.remove('hidden');
  } else {
    meta.classList.add('hidden');
  }
}

function wireImageDrop(slot, dropId, clearId) {
  const box = $(dropId);
  box.addEventListener('click', async ev => {
    if (ev.target.id === clearId) return;
    const info = await window.kaneDlss.pickImage();
    if (info) updateGenImageSlot(slot, info);
  });
  box.addEventListener('dragover', ev => { ev.preventDefault(); box.classList.add('dragover'); });
  box.addEventListener('dragleave', () => box.classList.remove('dragover'));
  box.addEventListener('drop', async ev => {
    ev.preventDefault();
    box.classList.remove('dragover');
    const file = ev.dataTransfer?.files?.[0];
    if (!file) return;
    try {
      const fp = window.kaneDlss.getPathForFile(file);
      if (!fp) return;
      const info = await window.kaneDlss.probeImage(fp);
      updateGenImageSlot(slot, info);
    } catch (err) {
      appendLog(`[Image] ${err?.message || err}`);
    }
  });
  $(clearId).addEventListener('click', ev => {
    ev.stopPropagation();
    updateGenImageSlot(slot, null);
  });
}

wireImageDrop('first', 'drop-first', 'clr-first');
wireImageDrop('last', 'drop-last', 'clr-last');

$('btn-gen-loop').addEventListener('click', () => {
  if (state.genFirstImg) {
    updateGenImageSlot('last', { ...state.genFirstImg });
  }
});

document.querySelectorAll('#gen-dur-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.genDuration = Number(btn.dataset.dur) || 8;
    document.querySelectorAll('#gen-dur-group .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
  });
});

document.querySelectorAll('#gen-qual-group .preset-card').forEach(card => {
  card.addEventListener('click', () => {
    const q = card.dataset.qual;
    const p = GEN_PRESETS[q];
    if (!p) return;
    state.genQuality = q;
    document.querySelectorAll('#gen-qual-group .preset-card').forEach(c => c.classList.toggle('active', c === card));
    $('inp-gen-steps').value = String(p.steps);
    $('sel-gen-sampler').value = p.sampler;
    $('inp-gen-shift-v').value = String(p.shiftV);
    $('inp-gen-shift-a').value = String(p.shiftA);
    if (state.models?.unets?.length) {
      const match = p.preferTurbo
        ? state.models.unets.find(u => /turbo/i.test(u))
        : state.models.unets.find(u => !/turbo/i.test(u));
      if (match) $('sel-gen-unet').value = match;
    }
  });
});

function updateGenDlssButton() {
  if (state.busy) return;
  if (state.genDlssLevel === 'off') {
    $('btn-generate').textContent = 'Générer la vidéo (FL2VA)';
  } else {
    const rifeTxt = state.rifeFps > 0 ? ` + ${state.rifeFps} i/s` : '';
    const lvlTxt = state.genDlssLevel === 'multizone' ? '4 Zones' : state.target;
    $('btn-generate').textContent = `Générer + Kane DLSS (${lvlTxt}${rifeTxt})`;
  }
}

document.querySelectorAll('#gen-dlss-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const lvl = btn.dataset.dlss;
    state.genDlssLevel = lvl;
    document.querySelectorAll('#gen-dlss-group .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    $('gen-dlss-sub').classList.toggle('hidden', lvl === 'off');
    if (lvl === 'faithful' || lvl === 'balanced' || lvl === 'max') {
      applyPreset(lvl);
      state.multiZoneEnabled = false;
      $('chk-multizone').checked = false;
      $('multizone-body').classList.add('hidden');
    } else if (lvl === 'multizone') {
      state.multiZoneEnabled = true;
      $('chk-multizone').checked = true;
      $('multizone-body').classList.remove('hidden');
    }
    updateGenDlssButton();
  });
});

document.querySelectorAll('#gen-dlss-target-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.target = btn.dataset.target;
    document.querySelectorAll('#gen-dlss-target-group .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('#target-group .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.target === state.target));
    updateGenDlssButton();
  });
});

document.querySelectorAll('#gen-rife-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.rifeFps = Number(btn.dataset.fps) || 0;
    document.querySelectorAll('#gen-rife-group .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('#rife-group .seg-btn').forEach(b => b.classList.toggle('active', Number(b.dataset.fps) === state.rifeFps));
    $('rife-only-wrap').classList.toggle('hidden', state.rifeFps === 0);
    updateGenDlssButton();
  });
});

// Generate FL2VA (+ optional automatic chain into Enhance)
$('btn-generate').addEventListener('click', async () => {
  if (state.busy) return;
  setBusy(true);
  const banner = $('result-banner');
  banner.classList.add('hidden');
  banner.classList.remove('error');

  const chainEnhance = state.genDlssLevel !== 'off';
  try {
    const genRes = await window.kaneDlss.startGenerate({
      firstImagePath: state.genFirstImg?.path || null,
      lastImagePath: state.genLastImg?.path || null,
      prompt: $('txt-gen-prompt').value,
      durationSec: state.genDuration,
      unetName: $('sel-gen-unet').value,
      steps: Number($('inp-gen-steps').value) || 22,
      samplerName: $('sel-gen-sampler').value,
      shiftVideo: Number($('inp-gen-shift-v').value) || 11,
      shiftAudio: Number($('inp-gen-shift-a').value) || 3,
      seed: Number($('inp-gen-seed').value) || 0,
      sameFolder: $('chk-same-folder').checked,
      outputDir: $('input-output-dir').value,
      autoFreeVram: $('chk-auto-free-vram').checked,
      keepVramForChain: chainEnhance,
    });

    // Load generated video as the active video (Avant) so it's immediately playable & ready to enhance
    loadVideoInfo(genRes.info);

    if (chainEnhance) {
      appendLog(`[FL2VA] Brouillon généré (seed=${genRes.seed}), enchaînement automatique Kane DLSS…`);
      const enhRes = await window.kaneDlss.startConvert({
        videoPath: genRes.outputPath,
        target: state.target,
        unetName: $('sel-unet').value,
        loraName: $('sel-lora').value,
        upscaleModel: $('sel-upscaler').value,
        strength: Number($('rng-strength').value),
        denoise: Number($('rng-denoise').value),
        prompt: $('txt-prompt').value || $('txt-gen-prompt').value,
        spatialTiling: $('chk-spatial-tiling').checked,
        temporalChunking: $('chk-temporal-chunking').checked,
        temporalJoin: 'prefix',
        lockEndpoints: $('chk-lock-endpoints').checked,
        autoFreeVram: $('chk-auto-free-vram').checked,
        roiEnabled: state.roiEnabled,
        roi: state.roi,
        roiFeather: Number($('rng-roi-feather').value),
        roiTarget: $('sel-roi-target').value,
        multiZoneEnabled: state.multiZoneEnabled,
        multiZoneFeather: Number($('rng-mz-feather').value),
        zones: {
          bg: { enabled: $('z-bg-on').checked, denoise: Number($('z-bg-denoise').value), strength: Number($('z-bg-lora').value) },
          body: { enabled: $('z-body-on').checked, denoise: Number($('z-body-denoise').value), strength: Number($('z-body-lora').value) },
          head: { enabled: $('z-head-on').checked, denoise: Number($('z-head-denoise').value), strength: Number($('z-head-lora').value) },
          eyes: { enabled: $('z-eyes-on').checked, denoise: Number($('z-eyes-denoise').value), strength: Number($('z-eyes-lora').value) },
        },
        rifeFps: state.rifeFps,
        rifeOnly: false,
        noAudio: true,
        sameFolder: $('chk-same-folder').checked,
        outputDir: $('input-output-dir').value,
      });

      state.outputPath = enhRes.outputPath;
      const vidAfter = $('vid-after');
      vidAfter.src = toFileUrl(enhRes.outputPath) + `?t=${Date.now()}`;
      vidAfter.load();
      $('tab-after').disabled = false;
      $('tab-split').disabled = false;
      $('btn-open-montage')?.classList.remove('hidden');
      $('btn-open-output').classList.remove('hidden');
      $('btn-show-folder').classList.remove('hidden');
      banner.textContent = `Terminé (FL2VA + Kane DLSS) : ${enhRes.info.width}×${enhRes.info.height} · ${enhRes.info.fps} i/s → ${enhRes.outputPath}`;
      banner.classList.remove('hidden');
      setView('after');
    } else {
      state.outputPath = genRes.outputPath;
      $('btn-open-montage')?.classList.remove('hidden');
      $('btn-open-output').classList.remove('hidden');
      $('btn-show-folder').classList.remove('hidden');
      banner.textContent = `Généré (seed ${genRes.seed}) : ${genRes.info.width}×${genRes.info.height} · ${genRes.info.fps} i/s → ${genRes.outputPath}`;
      banner.classList.remove('hidden');
      setView('before');
    }
  } catch (err) {
    const msg = err?.message || String(err);
    banner.textContent = `Échec : ${msg}`;
    banner.classList.add('error');
    banner.classList.remove('hidden');
    appendLog(`[FL2VA Erreur] ${msg}`);
    $('status-text').textContent = 'Erreur pendant la génération';
  } finally {
    setBusy(false);
  }
});

// Convert
$('btn-convert').addEventListener('click', async () => {
  if (!state.video || state.busy) return;
  setBusy(true);
  const banner = $('result-banner');
  banner.classList.add('hidden');
  banner.classList.remove('error');

  try {
    const res = await window.kaneDlss.startConvert({
      videoPath: state.video.path,
      target: state.target,
      unetName: $('sel-unet').value,
      loraName: $('sel-lora').value,
      upscaleModel: $('sel-upscaler').value,
      strength: Number($('rng-strength').value),
      denoise: Number($('rng-denoise').value),
      prompt: $('txt-prompt').value,
      spatialTiling: $('chk-spatial-tiling').checked,
      temporalChunking: $('chk-temporal-chunking').checked,
      temporalJoin: 'prefix',
      lockEndpoints: $('chk-lock-endpoints').checked,
      autoFreeVram: $('chk-auto-free-vram').checked,
      roiEnabled: state.roiEnabled,
      roi: state.roi,
      roiFeather: Number($('rng-roi-feather').value),
      roiTarget: $('sel-roi-target').value,
      multiZoneEnabled: state.multiZoneEnabled,
      multiZoneFeather: Number($('rng-mz-feather').value),
      zones: {
        bg: { enabled: $('z-bg-on').checked, denoise: Number($('z-bg-denoise').value), strength: Number($('z-bg-lora').value) },
        body: { enabled: $('z-body-on').checked, denoise: Number($('z-body-denoise').value), strength: Number($('z-body-lora').value) },
        head: { enabled: $('z-head-on').checked, denoise: Number($('z-head-denoise').value), strength: Number($('z-head-lora').value) },
        eyes: { enabled: $('z-eyes-on').checked, denoise: Number($('z-eyes-denoise').value), strength: Number($('z-eyes-lora').value) },
      },
      rifeFps: state.rifeFps,
      rifeOnly: state.rifeOnly,
      noAudio: Boolean($('chk-no-audio')?.checked),
      sameFolder: $('chk-same-folder').checked,
      outputDir: $('input-output-dir').value,
    });

    state.outputPath = res.outputPath;
    const vidAfter = $('vid-after');
    vidAfter.src = toFileUrl(res.outputPath) + `?t=${Date.now()}`;
    vidAfter.load();

    $('tab-after').disabled = false;
    $('tab-split').disabled = false;
    $('btn-open-montage')?.classList.remove('hidden');
    $('btn-open-output').classList.remove('hidden');
    $('btn-show-folder').classList.remove('hidden');

    banner.textContent = `Terminé : ${res.info.width}×${res.info.height} · ${res.info.fps} i/s · ${formatSize(res.info.sizeBytes)} → ${res.outputPath}`;
    banner.classList.remove('hidden');
    setView('after');
  } catch (err) {
    const msg = err?.message || String(err);
    banner.textContent = `Échec : ${msg}`;
    banner.classList.add('error');
    banner.classList.remove('hidden');
    appendLog(`[Erreur] ${msg}`);
    $('status-text').textContent = 'Erreur pendant la conversion';
  } finally {
    setBusy(false);
  }
});

function paintRange(el) {
  const min = Number(el.min) || 0;
  const max = Number(el.max) || 100;
  const val = Number(el.value);
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  el.style.setProperty('--p', `${Math.max(0, Math.min(100, pct))}%`);
}

function paintRanges() {
  document.querySelectorAll('input[type=range]').forEach(paintRange);
}

document.addEventListener('input', ev => {
  if (ev.target instanceof HTMLInputElement && ev.target.type === 'range') paintRange(ev.target);
});

applyPreset('faithful');
paintRanges();
init();
