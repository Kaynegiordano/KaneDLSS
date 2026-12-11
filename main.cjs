'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

const { ComfyEngine, COMFY_HOST, COMFY_PORT, DEFAULT_OUTPUT_DIR } = require('./comfy-engine.cjs');
const {
  probeVideo,
  probeImage,
  prepareFillAndCropImage,
  computeRoiPlan,
  prepareInputVideo,
  buildComfyPrompt,
  buildFl2vaGeneratePrompt,
  finalizeVideo,
  findRifeModel,
  interpolateWithRife,
  detectRoiInVideo,
  segmentZonesInVideo,
  scaleBaseVideo,
  resolveTargetDims,
  compositeWithMask,
  remuxWithAudio,
  makeTempWorkDir,
} = require('./video-pipeline.cjs');

let win = null;
let activeJob = null;
let comfy = null;
let pendingBridgeMedia = null;

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

function parseBridgeArgv(argv) {
  const args = Array.isArray(argv) ? argv.slice(app.isPackaged ? 1 : 2) : [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--video' && args[i + 1] && fs.existsSync(args[i + 1])) {
      return { kind: 'video', path: path.resolve(args[i + 1]) };
    }
    if ((a === '--start' || a === '--image') && args[i + 1] && fs.existsSync(args[i + 1])) {
      return { kind: 'image', path: path.resolve(args[i + 1]) };
    }
    if (a && !a.startsWith('-') && fs.existsSync(a)) {
      const ext = path.extname(a).toLowerCase();
      if (VIDEO_EXTS.has(ext)) return { kind: 'video', path: path.resolve(a) };
      if (IMAGE_EXTS.has(ext)) return { kind: 'image', path: path.resolve(a) };
    }
  }
  return null;
}

function findKaneAppExe() {
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(local, 'Programs', 'KaneApp', 'KaneApp.exe'),
    path.join(local, 'Programs', 'kaneapp', 'KaneApp.exe'),
    path.join(local, 'Programs', 'Kanevas', 'Kanevas.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return { exe: c, args: [] };
  }
  const devElectron = 'C:\\KaneOS\\KaneApp\\node_modules\\electron\\dist\\electron.exe';
  if (fs.existsSync(devElectron)) return { exe: devElectron, args: ['C:\\KaneOS\\KaneApp'] };
  return null;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return `~${s} s restant`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `~${m} min ${String(rem).padStart(2, '0')} s restant`;
}

function makeEtaTracker() {
  let startMs = 0;
  let lastMax = 0;
  return (value, max) => {
    const now = Date.now();
    if (!startMs || max !== lastMax || value <= 1) {
      startMs = now;
      lastMax = max;
      return '';
    }
    const elapsedSec = (now - startMs) / 1000;
    const doneSteps = value - 1;
    if (doneSteps <= 0 || elapsedSec < 0.2) return '';
    const secPerStep = elapsedSec / doneSteps;
    const remaining = Math.max(0, (max - value) * secPerStep);
    return formatEta(remaining);
  };
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

function queryGpuStats() {
  return new Promise(resolve => {
    execFile('nvidia-smi', [
      '--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu',
      '--format=csv,noheader,nounits',
    ], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const line = stdout.trim().split(/\r?\n/)[0];
      if (!line) return resolve(null);
      const [name, used, total, util, temp] = line.split(',').map(s => s.trim());
      resolve({
        name,
        vramUsedMb: Number(used) || 0,
        vramTotalMb: Number(total) || 0,
        gpuUtil: Number(util) || 0,
        tempC: Number(temp) || 0,
      });
    });
  });
}

function waitForComfyPrompt(promptId, clientId, onEvent, abortSignal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let ws = null;

    const cleanup = () => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (ws) {
        try { ws.close(); } catch {}
        ws = null;
      }
    };

    const done = (err, historyEntry) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(historyEntry);
    };

    if (abortSignal) {
      abortSignal.addEventListener('abort', () => done(new Error('Conversion annulée.')), { once: true });
    }

    const checkHistory = async () => {
      try {
        const entry = await comfy.getHistory(promptId);
        if (!entry) return;
        const statusStr = entry.status?.status_str;
        if (statusStr === 'error') {
          const msgs = entry.status?.messages || [];
          const errMsg = msgs.find(m => m[0] === 'execution_error')?.[1];
          const detail = errMsg
            ? `${errMsg.node_type || 'Nœud'}: ${errMsg.exception_message || 'Erreur inconnue'}`
            : 'Erreur lors de l’exécution ComfyUI.';
          return done(new Error(detail));
        }
        if (entry.status?.completed || (entry.outputs && Object.keys(entry.outputs).length > 0)) {
          return done(null, entry);
        }
      } catch {}
    };

    try {
      const WS = globalThis.WebSocket;
      if (WS) {
        ws = new WS(`ws://${COMFY_HOST}:${COMFY_PORT}/ws?clientId=${encodeURIComponent(clientId)}`);
        ws.binaryType = 'arraybuffer';
        ws.onmessage = ev => {
          if (typeof ev.data !== 'string') {
            try {
              const buf = Buffer.isBuffer(ev.data) ? ev.data : Buffer.from(ev.data);
              if (buf.length > 8) {
                const evType = buf.readUInt32BE(0);
                if (evType === 1) {
                  const imgType = buf.readUInt32BE(4);
                  const mime = imgType === 2 ? 'image/png' : 'image/jpeg';
                  const b64 = buf.subarray(8).toString('base64');
                  onEvent?.({ type: 'preview', dataUrl: `data:${mime};base64,${b64}` });
                }
              }
            } catch {}
            return;
          }
          let msg;
          try { msg = JSON.parse(ev.data); } catch { return; }
          const data = msg.data || {};
          if (data.prompt_id && data.prompt_id !== promptId) return;

          if (msg.type === 'executing') {
            if (data.node === null) {
              checkHistory();
            } else {
              onEvent?.({ type: 'node', node: data.node });
            }
          } else if (msg.type === 'progress') {
            onEvent?.({ type: 'progress', value: data.value, max: data.max, node: data.node });
          } else if (msg.type === 'kj_preview_override') {
            if (data.image && data.mime) {
              onEvent?.({
                type: 'preview',
                mime: data.mime,
                dataUrl: `data:${data.mime};base64,${data.image}`,
              });
            }
          } else if (msg.type === 'dasiwa_h3_regenerate_stage') {
            onEvent?.({ type: 'stage', stage: data });
          } else if (msg.type === 'execution_error') {
            done(new Error(`${data.node_type || 'ComfyUI'}: ${data.exception_message || 'Erreur d’exécution'}`));
          } else if (msg.type === 'execution_interrupted') {
            done(new Error('Conversion interrompue.'));
          }
        };
      }
    } catch {}

    pollTimer = setInterval(checkHistory, 2000);
  });
}

function resolveRenderedOutputPath(historyEntry, comfyDir) {
  const outputs = historyEntry?.outputs || {};
  const comfyOutDir = 'C:\\KaneOS\\output\\comfyui';
  const fallbackOutDir = path.join(comfyDir, 'output');

  for (const nodeOut of Object.values(outputs)) {
    const list = nodeOut.gifs || nodeOut.videos || nodeOut.files || [];
    for (const item of list) {
      if (!item || !item.filename) continue;
      if (item.fullpath && fs.existsSync(item.fullpath)) return item.fullpath;
      const sub = item.subfolder || '';
      const c1 = path.join(comfyOutDir, sub, item.filename);
      if (fs.existsSync(c1)) return c1;
      const c2 = path.join(fallbackOutDir, sub, item.filename);
      if (fs.existsSync(c2)) return c2;
    }
  }
  return null;
}

function buildOutputPath(sourcePath, outputDir, target) {
  const baseDir = outputDir && outputDir.trim() ? outputDir.trim() : path.dirname(sourcePath);
  const parsed = path.parse(sourcePath);
  const tag = `KaneDLSS_${target}`;
  let candidate = path.join(baseDir, `${parsed.name}_${tag}.mp4`);
  let idx = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(baseDir, `${parsed.name}_${tag}_${idx}.mp4`);
    idx++;
  }
  return candidate;
}

const THEME_CHROME = {
  dark: { color: '#13161d', symbolColor: '#c3cad6' },
  graphite: { color: '#282b30', symbolColor: '#d0d5df' },
  light: { color: '#f6f8fc', symbolColor: '#253142' },
};

function createWindow() {
  const iconPath = path.join(__dirname, 'app', 'icon.png');
  win = new BrowserWindow({
    width: 1260,
    height: 840,
    minWidth: 980,
    minHeight: 680,
    title: 'Kane DLSS',
    backgroundColor: '#0e1015',
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...THEME_CHROME.dark, height: 42 },
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  win.loadFile(path.join(__dirname, 'app', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    if (pendingBridgeMedia) {
      send('bridge-media', pendingBridgeMedia);
      pendingBridgeMedia = null;
    }
  });
}

ipcMain.handle('set-theme', (_ev, theme) => {
  const c = THEME_CHROME[theme] || THEME_CHROME.dark;
  if (win && !win.isDestroyed() && typeof win.setTitleBarOverlay === 'function') {
    try { win.setTitleBarOverlay({ ...c, height: 42 }); } catch {}
  }
  return true;
});

pendingBridgeMedia = parseBridgeArgv(process.argv);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_ev, argv) => {
    const incoming = parseBridgeArgv(argv);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      if (incoming) send('bridge-media', incoming);
    } else if (incoming) {
      pendingBridgeMedia = incoming;
    }
  });

  app.whenReady().then(() => {
    comfy = new ComfyEngine(line => send('engine-log', line));
    createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('will-quit', () => {
    if (comfy) comfy.shutdown();
  });
}

ipcMain.handle('init', async () => {
  const [ping, gpu] = await Promise.all([comfy.ping(), queryGpuStats()]);
  const models = comfy.scanModels();
  const rifeModel = findRifeModel();
  return {
    version: app.getVersion(),
    comfyOnline: ping.online,
    comfyDir: comfy.getComfyDir(),
    defaultOutputDir: DEFAULT_OUTPUT_DIR,
    models,
    rifeModel: rifeModel ? path.basename(rifeModel) : null,
    gpu,
  };
});

ipcMain.handle('gpu-stats', async () => {
  const [ping, gpu] = await Promise.all([comfy.ping(), queryGpuStats()]);
  return { comfyOnline: ping.online, gpu };
});

ipcMain.handle('pick-video', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choisir une vidéo à convertir avec Kane DLSS',
    properties: ['openFile'],
    filters: [
      { name: 'Vidéos', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v'] },
      { name: 'Tous les fichiers', extensions: ['*'] },
    ],
  });
  if (res.canceled || !res.filePaths[0]) return null;
  return probeVideo(res.filePaths[0]);
});

ipcMain.handle('pick-output-dir', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choisir le dossier de sortie',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths[0]) return null;
  return res.filePaths[0];
});

ipcMain.handle('probe-video', async (_ev, filePath) => {
  return probeVideo(filePath);
});

ipcMain.handle('pick-image', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choisir une image (début ou fin)',
    properties: ['openFile'],
    filters: [
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] },
      { name: 'Tous les fichiers', extensions: ['*'] },
    ],
  });
  if (res.canceled || !res.filePaths[0]) return null;
  return probeImage(res.filePaths[0]);
});

ipcMain.handle('probe-image', async (_ev, filePath) => {
  return probeImage(filePath);
});

ipcMain.handle('detect-roi', async (_ev, { videoPath, mode }) => {
  return detectRoiInVideo(videoPath, mode);
});

ipcMain.handle('preview-zones', async (_ev, { videoPath, feather }) => {
  const wd = makeTempWorkDir();
  try {
    const seg = await segmentZonesInVideo(videoPath, wd, feather || 14);
    const pngBytes = fs.readFileSync(seg.masks.preview);
    return {
      width: seg.width,
      height: seg.height,
      hasBody: seg.hasBody,
      hasHead: seg.hasHead,
      hasEyes: seg.hasEyes,
      models: seg.models,
      previewDataUrl: 'data:image/png;base64,' + pngBytes.toString('base64'),
    };
  } finally {
    try { fs.rmSync(wd, { recursive: true, force: true }); } catch {}
  }
});

ipcMain.handle('free-vram', async () => {
  await comfy.freeMemory();
  return true;
});

ipcMain.handle('show-in-folder', (_ev, filePath) => {
  if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
});

ipcMain.handle('open-file', (_ev, filePath) => {
  if (filePath && fs.existsSync(filePath)) shell.openPath(filePath);
});

ipcMain.handle('open-in-kaneapp', (_ev, filePath) => {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('Fichier vidéo introuvable.');
  const target = findKaneAppExe();
  if (!target) throw new Error('KaneApp est introuvable sur ce PC.');
  const child = spawn(target.exe, [...target.args, filePath], { detached: true, stdio: 'ignore' });
  child.unref();
  return { ok: true };
});

ipcMain.handle('cancel-convert', async () => {
  if (activeJob) {
    activeJob.abort.abort();
    await comfy.interrupt();
  }
  return true;
});

const NODE_LABELS = {
  '1': 'Chargement du modèle MiniMax H3…',
  '2': 'Activation de ComfyKitchen Attention (RTX)…',
  '3': 'Chargement de l’encodeur texte Qwen3-VL…',
  '4': 'Chargement du VAE vidéo H3…',
  '5': 'Lecture des images vidéo…',
  '6': 'Encodage vidéo dans l’espace latent H3…',
  '7': 'Préparation du conditionnement…',
  '8': 'Préparation de la piste latente…',
  '9': 'Assemblage du latent AV H3…',
  '10': 'NVlabs Hi-Res Regenerate (Upscale 3D + LoRA)…',
  '11': 'Décodage VAE haute résolution…',
  '12': 'Encodage du flux vidéo intermédiaire…',
  '20': 'Chargement de l’ancre 1re image…',
  '21': 'Chargement de l’ancre dernière image…',
};

ipcMain.handle('start-convert', async (_ev, req) => {
  if (activeJob) throw new Error('Une conversion est déjà en cours.');

  const abort = new AbortController();
  const workDir = makeTempWorkDir();
  const tempComfyInputs = [];
  activeJob = { abort, workDir };

  let usedComfy = false;
  try {
    const info = await probeVideo(req.videoPath);
    const rifeFps = Number(req.rifeFps) || 0;
    const rifeOnly = Boolean(req.rifeOnly);
    const noAudio = Boolean(req.noAudio);

    if (rifeOnly) {
      if (!(rifeFps > 0)) {
        throw new Error('Choisissez 30 i/s ou 60 i/s pour utiliser le mode RIFE seul.');
      }
      const dims = resolveTargetDims(info, req.target);
      const needScale = dims.width !== info.width || dims.height !== info.height;
      let rifeInputPath = info.path;
      if (needScale) {
        send('convert-status', { phase: 'prepare', percent: 3, text: `Agrandissement ${dims.width}×${dims.height} avant RIFE IA…` });
        const scaledPath = path.join(workDir, 'rife_scaled.mp4');
        await scaleBaseVideo(info, dims.width, dims.height, scaledPath);
        rifeInputPath = noAudio ? scaledPath : path.join(workDir, 'rife_scaled_av.mp4');
        if (!noAudio) {
          await remuxWithAudio(scaledPath, info, rifeInputPath, false);
        }
      }
      const tagRife = needScale ? `${req.target}_RIFE_${rifeFps}fps` : `RIFE_${rifeFps}fps`;
      const finalOutputPath = buildOutputPath(
        info.path,
        req.sameFolder ? path.dirname(info.path) : (req.outputDir || DEFAULT_OUTPUT_DIR),
        tagRife,
      );
      send('convert-status', { phase: 'rife', percent: 8, text: `Démarrage de RIFE IA (${info.fps} → ${rifeFps} i/s)…` });
      const rifeEta = makeEtaTracker();
      const outInfo = await interpolateWithRife({
        inputPath: rifeInputPath,
        outputPath: finalOutputPath,
        targetFps: rifeFps,
        comfyDir: comfy.getComfyDir(),
        noAudio,
        onProgress: (frame, total) => {
          const pct = Math.min(99, Math.max(8, Math.round((frame / Math.max(1, total)) * 92)));
          const eta = rifeEta(frame, total);
          send('convert-status', { phase: 'rife', percent: pct, text: `RIFE IA (${rifeFps} i/s) : image ${frame} / ${total}${eta ? ` · ${eta}` : ''}` });
        },
        onLog: line => send('engine-log', line),
        abortSignal: abort.signal,
      });
      send('convert-status', { phase: 'done', percent: 100, text: `RIFE terminé (${rifeFps} i/s) !` });
      return { outputPath: finalOutputPath, info: outInfo };
    }

    if (req.multiZoneEnabled) {
      const z = req.zones || {};
      const bgCfg = z.bg || { enabled: false, denoise: 1.0, strength: 1.0 };
      const bodyCfg = z.body || { enabled: false, denoise: 0.5, strength: 0.85 };
      const headCfg = z.head || { enabled: false, denoise: 0.2, strength: 0.65 };
      const eyesCfg = z.eyes || { enabled: false, denoise: 0.2, strength: 0.90 };

      if (!bgCfg.enabled && !bodyCfg.enabled && !headCfg.enabled && !eyesCfg.enabled) {
        throw new Error('Activez au moins une zone (Décor, Corps, Tête ou Yeux).');
      }

      send('convert-status', { phase: 'segment', percent: 4, text: 'Segmentation automatique des 4 zones (Décor / Corps / Tête / Yeux)…' });
      const seg = await segmentZonesInVideo(info.path, path.join(workDir, 'seg'), req.multiZoneFeather || 14);
      send('engine-log', `[Multi-Zones] Masques détectés : Corps=${seg.hasBody}, Tête=${seg.hasHead}, Yeux=${seg.hasEyes}`);

      if (abort.signal.aborted) throw new Error('Conversion annulée.');

      send('convert-status', { phase: 'engine', percent: 8, text: 'Vérification du moteur ComfyUI…' });
      await comfy.ensureRunning(text => send('convert-status', { phase: 'engine', percent: 10, text }));
      usedComfy = true;

      const runZonePass = async ({ passName, label, roiPlan, target, denoise, strength, prompt, pctStart, pctEnd }) => {
        if (abort.signal.aborted) throw new Error('Conversion annulée.');
        const subDir = path.join(workDir, `pass_${passName}`);
        send('convert-status', { phase: 'prepare', percent: pctStart, text: `${label} : préparation…` });
        const prep = await prepareInputVideo(info, subDir, Boolean(req.lockEndpoints), roiPlan);

        let firstFrameName = null;
        let lastFrameName = null;
        if (req.lockEndpoints && prep.firstFramePath && prep.lastFramePath) {
          const comfyInputDir = path.join(comfy.getComfyDir(), 'input');
          fs.mkdirSync(comfyInputDir, { recursive: true });
          const stamp = `${Date.now()}_${passName}`;
          firstFrameName = `kanedlss_first_${stamp}.png`;
          lastFrameName = `kanedlss_last_${stamp}.png`;
          const p1 = path.join(comfyInputDir, firstFrameName);
          const p2 = path.join(comfyInputDir, lastFrameName);
          fs.copyFileSync(prep.firstFramePath, p1);
          fs.copyFileSync(prep.lastFramePath, p2);
          tempComfyInputs.push(p1, p2);
        }

        const clientId = crypto.randomUUID();
        const outPrefix = `kane-dlss/mz_${passName}_${Date.now()}`;
        const effInfo = roiPlan ? { ...info, draftWidth: roiPlan.draftWidth, draftHeight: roiPlan.draftHeight } : info;
        const graph = buildComfyPrompt({
          preparedVideoPath: prep.preparedPath,
          firstFrameName,
          lastFrameName,
          info: effInfo,
          options: {
            unetName: req.unetName,
            loraName: req.loraName,
            upscaleModel: req.upscaleModel,
            target,
            strength,
            denoise,
            prompt,
            seed: req.seed,
            spatialTiling: req.spatialTiling,
            temporalChunking: req.temporalChunking,
            temporalJoin: req.temporalJoin || 'prefix',
            lockEndpoints: Boolean(req.lockEndpoints),
            outputPrefix: outPrefix,
          },
        });

        const promptId = await comfy.queuePrompt(graph, clientId);
        send('engine-log', `[Multi-Zones] ${label} lancé (denoise=${denoise}, LoRA=${strength}) : ${promptId}`);
        const passEta = makeEtaTracker();
        const hist = await waitForComfyPrompt(promptId, clientId, ev => {
          if (ev.type === 'preview') {
            send('live-preview', { dataUrl: ev.dataUrl, mime: ev.mime || 'image/jpeg' });
          } else if (ev.type === 'progress' && ev.max > 0) {
            const pct = Math.round(pctStart + (ev.value / ev.max) * (pctEnd - pctStart));
            const eta = passEta(ev.value, ev.max);
            send('convert-status', { phase: 'refine', percent: pct, text: `${label} : étape ${ev.value}/${ev.max}${eta ? ` · ${eta}` : ''}` });
          } else if (ev.type === 'node') {
            send('convert-status', { phase: 'comfy', percent: Math.round((pctStart + pctEnd) / 2), text: `${label} : ${NODE_LABELS[String(ev.node)] || 'traitement…'}` });
          }
        }, abort.signal);

        const rendered = resolveRenderedOutputPath(hist, comfy.getComfyDir());
        if (!rendered) throw new Error(`Sortie ComfyUI introuvable pour ${label}.`);
        return rendered;
      };

      const sameBgBody = bgCfg.enabled && bodyCfg.enabled
        && Math.abs(bgCfg.denoise - bodyCfg.denoise) < 1e-4
        && Math.abs(bgCfg.strength - bodyCfg.strength) < 1e-4;

      const plannedPasses = [];
      if (sameBgBody) plannedPasses.push('bg_body');
      else {
        if (bgCfg.enabled) plannedPasses.push('bg');
        if (bodyCfg.enabled && seg.hasBody) plannedPasses.push('body');
      }
      if (headCfg.enabled && seg.hasHead && seg.headBox) plannedPasses.push('head');
      if (eyesCfg.enabled && seg.hasEyes && seg.eyesBox) plannedPasses.push('eyes');

      const totalPasses = Math.max(1, plannedPasses.length);
      let passIdx = 0;
      const nextRange = () => {
        const start = 12 + Math.round((passIdx / totalPasses) * 72);
        passIdx++;
        const end = 12 + Math.round((passIdx / totalPasses) * 72);
        return [start, end];
      };

      let bgLayerPath = null;
      let bodyLayerPath = null;
      const initDims = resolveTargetDims(info, req.target);
      let targetW = initDims.width;
      let targetH = initDims.height;

      if (sameBgBody) {
        const [s, e] = nextRange();
        const raw = await runZonePass({
          passName: 'bgbody',
          label: `Passe ${passIdx}/${totalPasses} (Décor + Corps)`,
          roiPlan: null,
          target: req.target,
          denoise: bgCfg.denoise,
          strength: bgCfg.strength,
          prompt: (req.prompt || '').trim(),
          pctStart: s, pctEnd: e,
        });
        bgLayerPath = path.join(workDir, 'layer_bgbody.mp4');
        const outI = await finalizeVideo({ renderedPath: raw, sourceInfo: info, target: req.target, outputPath: bgLayerPath });
        try { fs.unlinkSync(raw); } catch {}
        targetW = outI.width;
        targetH = outI.height;
        bodyLayerPath = bgLayerPath;
      } else {
        if (bgCfg.enabled) {
          const [s, e] = nextRange();
          const raw = await runZonePass({
            passName: 'bg',
            label: `Passe ${passIdx}/${totalPasses} (Décor)`,
            roiPlan: null,
            target: req.target,
            denoise: bgCfg.denoise,
            strength: bgCfg.strength,
            prompt: (req.prompt || '').trim(),
            pctStart: s, pctEnd: e,
          });
          bgLayerPath = path.join(workDir, 'layer_bg.mp4');
          const outI = await finalizeVideo({ renderedPath: raw, sourceInfo: info, target: req.target, outputPath: bgLayerPath });
          try { fs.unlinkSync(raw); } catch {}
          targetW = outI.width;
          targetH = outI.height;
        }
        if (bodyCfg.enabled && seg.hasBody) {
          const [s, e] = nextRange();
          const raw = await runZonePass({
            passName: 'body',
            label: `Passe ${passIdx}/${totalPasses} (Corps)`,
            roiPlan: null,
            target: req.target,
            denoise: bodyCfg.denoise,
            strength: bodyCfg.strength,
            prompt: (req.prompt || '').trim(),
            pctStart: s, pctEnd: e,
          });
          bodyLayerPath = path.join(workDir, 'layer_body.mp4');
          const outI = await finalizeVideo({ renderedPath: raw, sourceInfo: info, target: req.target, outputPath: bodyLayerPath });
          try { fs.unlinkSync(raw); } catch {}
          targetW = outI.width;
          targetH = outI.height;
        }
      }

      // Compute fallback original base canvas if either bg or body was disabled
      let currentCanvas;
      if (!bgLayerPath && !bodyLayerPath) {
        currentCanvas = path.join(workDir, 'base_orig.mp4');
        await scaleBaseVideo(info, targetW, targetH, currentCanvas);
      } else if (bgLayerPath && bodyLayerPath && bgLayerPath === bodyLayerPath) {
        currentCanvas = bgLayerPath;
      } else {
        const origScaled = path.join(workDir, 'base_orig.mp4');
        if (!bgLayerPath || !bodyLayerPath) {
          await scaleBaseVideo(info, targetW, targetH, origScaled);
        }
        const base = bgLayerPath || origScaled;
        const ov = bodyLayerPath || origScaled;
        currentCanvas = path.join(workDir, 'comp_bg_body.mp4');
        send('convert-status', { phase: 'finalize', percent: 85, text: 'Assemblage Décor + Corps (masque segmentation)…' });
        await compositeWithMask({
          basePath: base,
          overlayPath: ov,
          maskPath: seg.masks.body,
          outputPath: currentCanvas,
          targetW,
          targetH,
          nbFrames: info.nbFrames,
          fps: info.fps,
        });
      }

      // Head pass (dedicated high-res crop + face/head segmentation mask)
      if (headCfg.enabled && seg.hasHead && seg.headBox) {
        const [s, e] = nextRange();
        const headRoiSrc = computeRoiPlan(info, seg.headBox, 20);
        const headRoiDst = computeRoiPlan({ width: targetW, height: targetH }, seg.headBox, 20);
        const raw = await runZonePass({
          passName: 'head',
          label: `Passe ${passIdx}/${totalPasses} (Tête / Visage)`,
          roiPlan: headRoiSrc,
          target: 'Original',
          denoise: headCfg.denoise,
          strength: headCfg.strength,
          prompt: (req.prompt || '').trim() || 'Close-up portrait face and hair, preserve exact identity, painterly brushwork, skin tone and lighting.',
          pctStart: s, pctEnd: e,
        });
        const nextCanvas = path.join(workDir, 'comp_head.mp4');
        send('convert-status', { phase: 'finalize', percent: 87, text: 'Incrustation de la zone Tête / Visage…' });
        await compositeWithMask({
          basePath: currentCanvas,
          overlayPath: raw,
          maskPath: seg.masks.head,
          outputPath: nextCanvas,
          targetW,
          targetH,
          nbFrames: info.nbFrames,
          fps: info.fps,
          cropBox: headRoiDst,
        });
        try { fs.unlinkSync(raw); } catch {}
        currentCanvas = nextCanvas;
      }

      // Eyes pass (dedicated ultra-crisp crop + HD eye segmentation mask)
      if (eyesCfg.enabled && seg.hasEyes && seg.eyesBox) {
        const [s, e] = nextRange();
        const eyesRoiSrc = computeRoiPlan(info, seg.eyesBox, 20);
        const eyesRoiDst = computeRoiPlan({ width: targetW, height: targetH }, seg.eyesBox, 20);
        const raw = await runZonePass({
          passName: 'eyes',
          label: `Passe ${passIdx}/${totalPasses} (Yeux)`,
          roiPlan: eyesRoiSrc,
          target: 'Original',
          denoise: eyesCfg.denoise,
          strength: eyesCfg.strength,
          prompt: (req.prompt || '').trim() || 'Close-up portrait eyes, ultra-sharp crisp irises, natural eyelids and lashes, exact original colors and lighting.',
          pctStart: s, pctEnd: e,
        });
        const nextCanvas = path.join(workDir, 'comp_eyes.mp4');
        send('convert-status', { phase: 'finalize', percent: 89, text: 'Incrustation de la zone Yeux…' });
        await compositeWithMask({
          basePath: currentCanvas,
          overlayPath: raw,
          maskPath: seg.masks.eyes,
          outputPath: nextCanvas,
          targetW,
          targetH,
          nbFrames: info.nbFrames,
          fps: info.fps,
          cropBox: eyesRoiDst,
        });
        try { fs.unlinkSync(raw); } catch {}
        currentCanvas = nextCanvas;
      }

      const tagBaseMz = req.target && req.target !== 'Original' ? `MultiZones_${req.target}` : 'MultiZones';
      const tagFull = rifeFps > 0 ? `${tagBaseMz}_${rifeFps}fps` : tagBaseMz;
      const finalOutputPath = buildOutputPath(
        info.path,
        req.sameFolder ? path.dirname(info.path) : (req.outputDir || DEFAULT_OUTPUT_DIR),
        tagFull,
      );

      let outInfo;
      if (rifeFps > 0) {
        const preRife = path.join(workDir, 'mz_pre_rife.mp4');
        await remuxWithAudio(currentCanvas, info, preRife, noAudio);
        send('convert-status', { phase: 'rife', percent: 91, text: 'Libération VRAM ComfyUI avant RIFE IA…' });
        try { await comfy.freeMemory(); } catch {}
        outInfo = await interpolateWithRife({
          inputPath: preRife,
          outputPath: finalOutputPath,
          targetFps: rifeFps,
          comfyDir: comfy.getComfyDir(),
          noAudio,
          onProgress: (frame, total) => {
            const pct = Math.min(99, 91 + Math.round((frame / Math.max(1, total)) * 8));
            send('convert-status', { phase: 'rife', percent: pct, text: `RIFE IA (${rifeFps} i/s) : image ${frame} / ${total}…` });
          },
          onLog: line => send('engine-log', line),
          abortSignal: abort.signal,
        });
      } else {
        send('convert-status', { phase: 'finalize', percent: 96, text: noAudio ? 'Finalisation MP4 sans son…' : 'Assemblage audio d’origine…' });
        outInfo = await remuxWithAudio(currentCanvas, info, finalOutputPath, noAudio);
      }

      send('convert-status', { phase: 'done', percent: 100, text: 'Conversion Multi-Zones terminée !' });
      return { outputPath: finalOutputPath, info: outInfo };
    }

    const roiPlan = req.roiEnabled ? computeRoiPlan(info, req.roi, req.roiFeather) : null;
    if (req.roiEnabled && !roiPlan) {
      throw new Error('Veuillez tracer une zone valide sur l’aperçu vidéo avant de lancer.');
    }

    send('convert-status', { phase: 'engine', percent: 3, text: 'Vérification du moteur ComfyUI…' });
    await comfy.ensureRunning(text => send('convert-status', { phase: 'engine', percent: 6, text }));
    usedComfy = true;

    if (abort.signal.aborted) throw new Error('Conversion annulée.');

    const workW = roiPlan ? roiPlan.draftWidth : info.draftWidth;
    const workH = roiPlan ? roiPlan.draftHeight : info.draftHeight;
    send('convert-status', {
      phase: 'prepare',
      percent: 12,
      text: roiPlan
        ? `Découpe de la zone (${roiPlan.rw}×${roiPlan.rh} px, contexte ${roiPlan.ctxW}×${roiPlan.ctxH} → ${workW}×${workH})…`
        : `Préparation vidéo (${workW}×${workH}, ${info.alignedFrames} images alignées H3)…`,
    });
    const prep = await prepareInputVideo(info, workDir, Boolean(req.lockEndpoints), roiPlan);

    let firstFrameName = null;
    let lastFrameName = null;
    if (req.lockEndpoints && prep.firstFramePath && prep.lastFramePath) {
      const comfyInputDir = path.join(comfy.getComfyDir(), 'input');
      fs.mkdirSync(comfyInputDir, { recursive: true });
      const stamp = Date.now();
      firstFrameName = `kanedlss_first_${stamp}.png`;
      lastFrameName = `kanedlss_last_${stamp}.png`;
      const p1 = path.join(comfyInputDir, firstFrameName);
      const p2 = path.join(comfyInputDir, lastFrameName);
      fs.copyFileSync(prep.firstFramePath, p1);
      fs.copyFileSync(prep.lastFramePath, p2);
      tempComfyInputs.push(p1, p2);
    }

    if (abort.signal.aborted) throw new Error('Conversion annulée.');

    const clientId = crypto.randomUUID();
    const outPrefix = `kane-dlss/tmp_${Date.now()}`;
    const effectiveInfo = roiPlan ? { ...info, draftWidth: roiPlan.draftWidth, draftHeight: roiPlan.draftHeight } : info;
    const effectiveTarget = roiPlan ? (req.roiTarget || 'Original') : req.target;
    const defaultRoiPrompt = 'Close-up portrait eyes and upper face, ultra-sharp crisp irises, natural eyelids and lashes, preserve exact original colors, brushwork and lighting.';
    const graph = buildComfyPrompt({
      preparedVideoPath: prep.preparedPath,
      firstFrameName,
      lastFrameName,
      info: effectiveInfo,
      options: {
        unetName: req.unetName,
        loraName: req.loraName,
        upscaleModel: req.upscaleModel,
        target: effectiveTarget,
        strength: req.strength,
        denoise: req.denoise,
        prompt: (req.prompt || '').trim() || (roiPlan ? defaultRoiPrompt : ''),
        seed: req.seed,
        spatialTiling: req.spatialTiling,
        temporalChunking: req.temporalChunking,
        temporalJoin: req.temporalJoin || 'prefix',
        lockEndpoints: Boolean(req.lockEndpoints),
        outputPrefix: outPrefix,
      },
    });

    send('convert-status', { phase: 'queue', percent: 18, text: 'Envoi du pipeline NVlabs à ComfyUI…' });
    const promptId = await comfy.queuePrompt(graph, clientId);
    send('engine-log', `[Kane DLSS] Job ComfyUI lancé : ${promptId}`);

    const convEta = makeEtaTracker();
    const historyEntry = await waitForComfyPrompt(promptId, clientId, ev => {
      if (ev.type === 'preview') {
        send('live-preview', { dataUrl: ev.dataUrl, mime: ev.mime || 'image/jpeg' });
      } else if (ev.type === 'node') {
        const label = NODE_LABELS[String(ev.node)] || `Traitement (nœud ${ev.node})…`;
        const basePct = { '1': 22, '2': 25, '3': 28, '4': 30, '5': 33, '6': 38, '7': 42, '8': 44, '9': 46, '10': 50, '11': 84, '12': 90 }[String(ev.node)] || 55;
        send('convert-status', { phase: 'comfy', percent: basePct, text: label });
      } else if (ev.type === 'progress') {
        const ratio = ev.max > 0 ? ev.value / ev.max : 0;
        const pct = Math.min(82, Math.round(50 + ratio * 32));
        const eta = convEta(ev.value, ev.max);
        send('convert-status', {
          phase: 'refine',
          percent: pct,
          text: `NVlabs Hi-Res Regenerate : étape ${ev.value} / ${ev.max}${eta ? ` · ${eta}` : ''}`,
        });
      } else if (ev.type === 'stage' && ev.stage) {
        const st = ev.stage;
        const phaseName = st.phase || st.stage || 'refine';
        const chunkTxt = st.chunks > 1 ? ` (fenêtre ${st.chunk}/${st.chunks})` : '';
        send('engine-log', `[NVlabs] ${phaseName}${chunkTxt} ${st.status || ''}`);
      }
    }, abort.signal);

    if (abort.signal.aborted) throw new Error('Conversion annulée.');

    const renderedPath = resolveRenderedOutputPath(historyEntry, comfy.getComfyDir());
    if (!renderedPath) {
      throw new Error('Vidéo de sortie ComfyUI introuvable après le rendu.');
    }

    send('convert-status', {
      phase: 'finalize',
      percent: 94,
      text: roiPlan
        ? 'Incrustation douce de la zone sur la vidéo d’origine…'
        : 'Finalisation MP4 (recadrage exact + piste audio d’origine)…',
    });

    const tagBase = roiPlan
      ? (req.target && req.target !== 'Original' ? `Yeux_${req.target}` : 'Yeux')
      : req.target;
    const tagFull = rifeFps > 0 ? `${tagBase}_${rifeFps}fps` : tagBase;
    const finalOutputPath = buildOutputPath(
      info.path,
      req.sameFolder ? path.dirname(info.path) : (req.outputDir || DEFAULT_OUTPUT_DIR),
      tagFull,
    );

    let outInfo;
    if (rifeFps > 0) {
      const preRifePath = path.join(workDir, 'pre_rife.mp4');
      await finalizeVideo({
        renderedPath,
        sourceInfo: info,
        target: req.target,
        outputPath: preRifePath,
        roiPlan,
        noAudio,
      });
      try { fs.unlinkSync(renderedPath); } catch {}

      // Free ComfyUI VRAM before launching RIFE on GPU
      send('convert-status', { phase: 'rife', percent: 90, text: 'Libération VRAM ComfyUI avant RIFE IA…' });
      try {
        await comfy.freeMemory();
        send('engine-log', '[Kane DLSS] VRAM ComfyUI libérée avant RIFE.');
      } catch {}

      outInfo = await interpolateWithRife({
        inputPath: preRifePath,
        outputPath: finalOutputPath,
        targetFps: rifeFps,
        comfyDir: comfy.getComfyDir(),
        noAudio,
        onProgress: (frame, total) => {
          const pct = Math.min(99, 90 + Math.round((frame / Math.max(1, total)) * 9));
          send('convert-status', { phase: 'rife', percent: pct, text: `RIFE IA (${rifeFps} i/s) : image ${frame} / ${total}…` });
        },
        onLog: line => send('engine-log', line),
        abortSignal: abort.signal,
      });
    } else {
      outInfo = await finalizeVideo({
        renderedPath,
        sourceInfo: info,
        target: req.target,
        outputPath: finalOutputPath,
        roiPlan,
        noAudio,
      });
      try { fs.unlinkSync(renderedPath); } catch {}
    }

    send('convert-status', { phase: 'done', percent: 100, text: 'Conversion terminée !' });
    return { outputPath: finalOutputPath, info: outInfo };
  } finally {
    activeJob = null;
    for (const f of tempComfyInputs) {
      try { fs.unlinkSync(f); } catch {}
    }
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    if (usedComfy && req.autoFreeVram !== false) {
      try {
        await comfy.freeMemory();
        send('engine-log', '[Kane DLSS] VRAM libérée automatiquement.');
      } catch {}
    }
  }
});

const GEN_NODE_LABELS = {
  '1': 'Chargement du modèle MiniMax H3…',
  '2': 'Activation de ComfyKitchen Attention (RTX)…',
  '3': 'Configuration Shift vidéo / audio H3…',
  '4': 'Chargement de l’encodeur texte Qwen3-VL…',
  '5': 'Chargement du VAE vidéo H3…',
  '6': 'Chargement du VAE audio H3…',
  '7': 'Encodage prompt + images de début / fin (FL2VA)…',
  '12': 'Génération vidéo MiniMax H3…',
  '13': 'Décodage VAE vidéo…',
  '14': 'Décodage VAE audio…',
  '15': 'Encodage MP4…',
  '20': 'Chargement image de début…',
  '21': 'Chargement image de fin…',
};

ipcMain.handle('start-generate', async (_ev, req) => {
  if (activeJob) throw new Error('Une tâche est déjà en cours.');

  const abort = new AbortController();
  const workDir = makeTempWorkDir();
  const tempComfyInputs = [];
  activeJob = { abort, workDir };
  let usedComfy = false;

  try {
    if (!req.firstImagePath && !req.lastImagePath && !(req.prompt || '').trim()) {
      throw new Error('Ajoutez au moins une image de début/fin ou un prompt.');
    }

    const refImg = req.firstImagePath
      ? await probeImage(req.firstImagePath)
      : (req.lastImagePath ? await probeImage(req.lastImagePath) : null);

    const width = refImg ? refImg.draftWidth : 1344;
    const height = refImg ? refImg.draftHeight : 768;

    send('convert-status', { phase: 'engine', percent: 4, text: 'Vérification du moteur ComfyUI…' });
    await comfy.ensureRunning(text => send('convert-status', { phase: 'engine', percent: 8, text }));
    usedComfy = true;

    if (abort.signal.aborted) throw new Error('Génération annulée.');

    const comfyInputDir = path.join(comfy.getComfyDir(), 'input');
    fs.mkdirSync(comfyInputDir, { recursive: true });
    const stamp = Date.now();
    let firstFrameName = null;
    let lastFrameName = null;

    if (req.firstImagePath) {
      firstFrameName = `kanedlss_gen_first_${stamp}.png`;
      const dst = path.join(comfyInputDir, firstFrameName);
      await prepareFillAndCropImage(req.firstImagePath, dst, width, height);
      tempComfyInputs.push(dst);
    }
    if (req.lastImagePath) {
      if (req.lastImagePath === req.firstImagePath && firstFrameName) {
        lastFrameName = firstFrameName;
      } else {
        lastFrameName = `kanedlss_gen_last_${stamp}.png`;
        const dst = path.join(comfyInputDir, lastFrameName);
        await prepareFillAndCropImage(req.lastImagePath, dst, width, height);
        tempComfyInputs.push(dst);
      }
    }

    const clientId = crypto.randomUUID();
    const outPrefix = `kane-dlss/gen_${stamp}`;
    const { graph, length, noiseSeed } = buildFl2vaGeneratePrompt({
      firstFrameName,
      lastFrameName,
      width,
      height,
      durationSec: Number(req.durationSec) || 8,
      fps: 24,
      options: {
        unetName: req.unetName,
        prompt: req.prompt,
        steps: Number(req.steps) || 22,
        samplerName: req.samplerName || 'res_multistep',
        scheduler: 'simple',
        shiftVideo: Number(req.shiftVideo) || 11.0,
        shiftAudio: Number(req.shiftAudio) || 3.0,
        seed: Number(req.seed) || 0,
        outputPrefix: outPrefix,
      },
    });

    send('convert-status', {
      phase: 'queue',
      percent: 12,
      text: `Lancement génération FL2VA (${width}×${height}, ${length} img, ${req.steps} steps)…`,
    });
    const promptId = await comfy.queuePrompt(graph, clientId);
    send('engine-log', `[FL2VA] Job lancé (seed=${noiseSeed}, ${width}×${height}, ${length} img) : ${promptId}`);

    const genEta = makeEtaTracker();
    const historyEntry = await waitForComfyPrompt(promptId, clientId, ev => {
      if (ev.type === 'preview') {
        send('live-preview', { dataUrl: ev.dataUrl, mime: ev.mime || 'image/jpeg' });
      } else if (ev.type === 'node') {
        const label = GEN_NODE_LABELS[String(ev.node)] || `Traitement (nœud ${ev.node})…`;
        const basePct = { '1': 16, '4': 20, '5': 24, '7': 28, '12': 32, '13': 88, '15': 95 }[String(ev.node)] || 40;
        send('convert-status', { phase: 'comfy', percent: basePct, text: label });
      } else if (ev.type === 'progress' && ev.max > 0) {
        const pct = Math.min(86, Math.round(32 + (ev.value / ev.max) * 54));
        const eta = genEta(ev.value, ev.max);
        send('convert-status', { phase: 'refine', percent: pct, text: `Génération FL2VA : étape ${ev.value} / ${ev.max}${eta ? ` · ${eta}` : ''}` });
      }
    }, abort.signal);

    if (abort.signal.aborted) throw new Error('Génération annulée.');

    const renderedPath = resolveRenderedOutputPath(historyEntry, comfy.getComfyDir());
    if (!renderedPath) throw new Error('Vidéo générée introuvable après le rendu ComfyUI.');

    const baseSource = req.firstImagePath || req.lastImagePath || path.join(DEFAULT_OUTPUT_DIR, `MiniMaxH3_${stamp}.mp4`);
    const outDir = req.sameFolder && (req.firstImagePath || req.lastImagePath)
      ? path.dirname(baseSource)
      : (req.outputDir || DEFAULT_OUTPUT_DIR);
    const finalOutputPath = buildOutputPath(baseSource, outDir, `FL2VA_${width}x${height}`);
    fs.mkdirSync(path.dirname(finalOutputPath), { recursive: true });
    fs.copyFileSync(renderedPath, finalOutputPath);
    try { fs.unlinkSync(renderedPath); } catch {}

    const outInfo = await probeVideo(finalOutputPath);
    send('convert-status', { phase: 'done', percent: 100, text: 'Génération FL2VA terminée !' });
    return { outputPath: finalOutputPath, info: outInfo, seed: noiseSeed };
  } finally {
    activeJob = null;
    for (const f of tempComfyInputs) {
      try { fs.unlinkSync(f); } catch {}
    }
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    if (usedComfy && req.autoFreeVram !== false && !req.keepVramForChain) {
      try {
        await comfy.freeMemory();
        send('engine-log', '[Kane DLSS] VRAM libérée automatiquement.');
      } catch {}
    }
  }
});
