'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

function unpackedPath(fileName) {
  return path.join(__dirname.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked'), fileName);
}

function findBinary(name) {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', `${name}.exe`),
    `C:\\KaneOS\\KaneApp\\resources\\bin\\${name}.exe`,
    `C:\\KaneOS\\KaneAppData\\runtimes\\ComfyUI\\venv\\Scripts\\${name}.exe`,
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return name;
}

function execFileAsync(bin, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        err.stdout = stdout;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function alignH3FrameCount(n) {
  let k = Math.max(5, Math.round(n));
  while (k % 17 !== 5) k++;
  return k;
}

function computeDraftCanvas(srcW, srcH) {
  // MiniMax H3 768p short edge with 1344x768 max area cap, multiples of 32
  const BASE_SHORT = 768;
  const MAX_PIXELS = 1344 * 768;
  const ratio = srcW / srcH;
  let nomW = ratio >= 1 ? BASE_SHORT * ratio : BASE_SHORT;
  let nomH = ratio >= 1 ? BASE_SHORT : BASE_SHORT / ratio;
  if (nomW * nomH > MAX_PIXELS) {
    const s = Math.sqrt(MAX_PIXELS / (nomW * nomH));
    nomW *= s;
    nomH *= s;
  }
  const w = Math.max(32, Math.round(nomW / 32) * 32);
  const h = Math.max(32, Math.round(nomH / 32) * 32);
  return { width: w, height: h };
}

async function probeVideo(filePath) {
  if (!fs.existsSync(filePath)) throw new Error('Fichier vidéo introuvable.');
  const ffprobe = findBinary('ffprobe');
  const { stdout } = await execFileAsync(ffprobe, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ], 20000);
  const data = JSON.parse(stdout);
  const vStream = (data.streams || []).find(s => s.codec_type === 'video');
  const aStream = (data.streams || []).find(s => s.codec_type === 'audio');
  if (!vStream) throw new Error('Aucune piste vidéo détectée dans ce fichier.');

  let fps = 24;
  const rateStr = vStream.avg_frame_rate && vStream.avg_frame_rate !== '0/0'
    ? vStream.avg_frame_rate
    : vStream.r_frame_rate;
  if (rateStr && rateStr.includes('/')) {
    const [num, den] = rateStr.split('/').map(Number);
    if (num > 0 && den > 0) fps = num / den;
  } else if (Number(rateStr) > 0) {
    fps = Number(rateStr);
  }

  const duration = Number(vStream.duration || data.format?.duration || 0);
  let nbFrames = Number(vStream.nb_frames || 0);
  if (!nbFrames && duration > 0) nbFrames = Math.max(1, Math.round(duration * fps));
  const width = Number(vStream.width);
  const height = Number(vStream.height);
  const draft = computeDraftCanvas(width, height);
  const alignedFrames = alignH3FrameCount(nbFrames);

  return {
    path: filePath,
    name: path.basename(filePath),
    sizeBytes: Number(data.format?.size || fs.statSync(filePath).size),
    width,
    height,
    fps: Number(fps.toFixed(3)),
    duration: Number(duration.toFixed(3)),
    nbFrames,
    hasAudio: Boolean(aStream),
    draftWidth: draft.width,
    draftHeight: draft.height,
    alignedFrames,
  };
}

function computeRoiPlan(info, roiNorm, featherPct = 28) {
  if (!roiNorm || !(roiNorm.w > 0.01) || !(roiNorm.h > 0.01)) return null;
  const W = info.width;
  const H = info.height;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const rx = clamp(Math.round(roiNorm.x * W), 0, W - 16);
  const ry = clamp(Math.round(roiNorm.y * H), 0, H - 16);
  const rw = clamp(Math.round(roiNorm.w * W), 16, W - rx);
  const rh = clamp(Math.round(roiNorm.h * H), 16, H - ry);

  // Context box around the eyes/face so NVlabs preserves lighting, skin tone & framing
  const cx = rx + rw / 2;
  const cy = ry + rh / 2;
  let ctxW = Math.min(W, Math.max(Math.round(rw * 2.4), Math.min(W, 384)));
  let ctxH = Math.min(H, Math.max(Math.round(rh * 2.4), Math.min(H, 384)));
  ctxW = Math.max(32, ctxW & ~1);
  ctxH = Math.max(32, ctxH & ~1);

  let ctxX = Math.round(cx - ctxW / 2);
  let ctxY = Math.round(cy - ctxH / 2);
  ctxX = clamp(ctxX, 0, W - ctxW) & ~1;
  ctxY = clamp(ctxY, 0, H - ctxH) & ~1;

  const localX = clamp(rx - ctxX, 0, ctxW - 8);
  const localY = clamp(ry - ctxY, 0, ctxH - 8);
  const localW = clamp(rw, 8, ctxW - localX);
  const localH = clamp(rh, 8, ctxH - localY);

  const minSide = Math.min(localW, localH);
  const sigma = Math.max(2, Math.min(Math.round(minSide * 0.45), Math.round(minSide * (Number(featherPct) / 100))));
  const draft = computeDraftCanvas(ctxW, ctxH);

  return {
    rx, ry, rw, rh,
    ctxX, ctxY, ctxW, ctxH,
    localX, localY, localW, localH,
    sigma,
    draftWidth: draft.width,
    draftHeight: draft.height,
  };
}

async function prepareInputVideo(info, workDir, lockEndpoints, roiPlan = null) {
  fs.mkdirSync(workDir, { recursive: true });
  const ffmpeg = findBinary('ffmpeg');
  const preparedPath = path.join(workDir, 'input_prepared.mp4');
  const padFrames = Math.max(0, info.alignedFrames - info.nbFrames);
  const outW = roiPlan ? roiPlan.draftWidth : info.draftWidth;
  const outH = roiPlan ? roiPlan.draftHeight : info.draftHeight;

  const vfParts = [];
  if (roiPlan) {
    vfParts.push(`crop=${roiPlan.ctxW}:${roiPlan.ctxH}:${roiPlan.ctxX}:${roiPlan.ctxY}`);
  }
  vfParts.push(`scale=${outW}:${outH}:flags=lanczos`, 'setsar=1');
  if (padFrames > 0) {
    vfParts.push(`tpad=stop_mode=clone:stop=${padFrames}`);
  }

  await execFileAsync(ffmpeg, [
    '-y',
    '-i', info.path,
    '-vf', vfParts.join(','),
    '-frames:v', String(info.alignedFrames),
    '-an',
    '-c:v', 'libx264',
    '-crf', '12',
    '-preset', 'fast',
    '-pix_fmt', 'yuv420p',
    preparedPath,
  ], 180000);

  let firstFramePath = null;
  let lastFramePath = null;
  if (lockEndpoints) {
    firstFramePath = path.join(workDir, 'first_frame.png');
    lastFramePath = path.join(workDir, 'last_frame.png');
    const cropPrefix = roiPlan ? `crop=${roiPlan.ctxW}:${roiPlan.ctxH}:${roiPlan.ctxX}:${roiPlan.ctxY},` : '';
    await execFileAsync(ffmpeg, [
      '-y', '-i', info.path,
      '-vf', `${cropPrefix}select=eq(n\\,0)`,
      '-frames:v', '1',
      firstFramePath,
    ], 30000);
    await execFileAsync(ffmpeg, [
      '-y', '-sseof', '-1', '-i', info.path,
      '-vf', roiPlan ? `crop=${roiPlan.ctxW}:${roiPlan.ctxH}:${roiPlan.ctxX}:${roiPlan.ctxY}` : 'null',
      '-update', '1',
      '-frames:v', '1',
      lastFramePath,
    ], 30000);
  }

  return { preparedPath, firstFramePath, lastFramePath };
}

function buildComfyPrompt({
  preparedVideoPath,
  firstFrameName,
  lastFrameName,
  info,
  options,
}) {
  const {
    unetName,
    loraName,
    upscaleModel,
    target = '2K',
    strength = 1.0,
    denoise = 0.2,
    prompt = '',
    seed = 0,
    spatialTiling = true,
    temporalChunking = true,
    temporalJoin = 'prefix',
    lockEndpoints = false,
    outputPrefix = 'kane-dlss/tmp_render',
  } = options;

  const graph = {
    '1': {
      class_type: 'UNETLoader',
      inputs: {
        unet_name: unetName,
        weight_dtype: 'default',
      },
    },
    '2': {
      class_type: 'ModelAttentionBackend',
      inputs: {
        model: ['1', 0],
        attention: 'comfy kitchen attention',
      },
    },
    '3': {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
        type: 'minimax',
        device: 'default',
      },
    },
    '4': {
      class_type: 'VAELoader',
      inputs: {
        vae_name: 'MiniMaxH3\\minimax_h3_video_vae_fp16.safetensors',
      },
    },
    '5': {
      class_type: 'VHS_LoadVideoPath',
      inputs: {
        video: preparedVideoPath,
        force_rate: 0,
        custom_width: 0,
        custom_height: 0,
        frame_load_cap: info.alignedFrames,
        skip_first_frames: 0,
        select_every_nth: 1,
      },
    },
    '6': {
      class_type: 'VAEEncode',
      inputs: {
        pixels: ['5', 0],
        vae: ['4', 0],
      },
    },
    '7': {
      class_type: 'MiniMaxH3ImageToVideo',
      inputs: {
        clip: ['3', 0],
        vae: ['4', 0],
        prompt: (prompt || '').trim() || 'High resolution crisp video, preserve original scene, motion, lighting and details faithfully.',
        width: info.draftWidth,
        height: info.draftHeight,
        length: info.alignedFrames,
      },
    },
    '8': {
      class_type: 'LTXVSeparateAVLatent',
      inputs: {
        av_latent: ['7', 1],
      },
    },
    '9': {
      class_type: 'LTXVConcatAVLatent',
      inputs: {
        video_latent: ['6', 0],
        audio_latent: ['8', 1],
      },
    },
    '10': {
      class_type: 'DaSiWaH3HiResRegenerate',
      inputs: {
        model: ['2', 0],
        conditioning: ['7', 0],
        latent: ['9', 0],
        lora_name: loraName,
        strength: Number(strength),
        upscale_model: upscaleModel,
        target,
        seed: Number(seed) || Math.floor(Math.random() * 1e12),
        vae: ['4', 0],
        spatial_tiling: Boolean(spatialTiling),
        temporal_chunking: Boolean(temporalChunking),
        denoise: Number(denoise),
        upscale_sharpness: 1,
        temporal_join: temporalJoin,
        tile_references: 'full',
        tile_memory_estimate: true,
        weight_residency: 'auto',
        max_resident_gb: 0.0,
      },
    },
    '11': {
      class_type: 'VAEDecode',
      inputs: {
        samples: ['10', 0],
        vae: ['4', 0],
      },
    },
    '12': {
      class_type: 'VHS_VideoCombine',
      inputs: {
        images: ['11', 0],
        frame_rate: info.fps,
        loop_count: 0,
        filename_prefix: outputPrefix,
        format: 'video/h264-mp4',
        pix_fmt: 'yuv420p',
        crf: 15,
        save_metadata: false,
        trim_to_audio: false,
        pingpong: false,
        save_output: true,
      },
    },
  };

  if (lockEndpoints && firstFrameName && lastFrameName) {
    graph['20'] = {
      class_type: 'LoadImage',
      inputs: { image: firstFrameName },
    };
    graph['21'] = {
      class_type: 'LoadImage',
      inputs: { image: lastFrameName },
    };
    graph['7'].inputs.first_frame = ['20', 0];
    graph['7'].inputs.last_frame = ['21', 0];
    graph['10'].inputs.start_image = ['20', 0];
  }

  return graph;
}

function resolveTargetDims(sourceInfo, target) {
  const sw = Math.max(2, Number(sourceInfo?.width) || 1280);
  const sh = Math.max(2, Number(sourceInfo?.height) || 720);
  const longMap = { '1080P': 1920, '2K': 2560, '4K': 3840 };
  const targetLong = longMap[String(target || '').toUpperCase()];
  if (!targetLong) return { width: sw, height: sh };
  const landscape = sw >= sh;
  const ratio = landscape ? (sh / sw) : (sw / sh);
  const even = v => Math.max(2, Math.round(v / 2) * 2);
  if (landscape) {
    return { width: even(targetLong), height: even(targetLong * ratio) };
  }
  return { width: even(targetLong * ratio), height: even(targetLong) };
}

async function finalizeVideo({ renderedPath, sourceInfo, target, outputPath, roiPlan = null, noAudio = false }) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const ffmpeg = findBinary('ffmpeg');
  const keepAudio = Boolean(sourceInfo.hasAudio && !noAudio);

  if (roiPlan) {
    // Upscale base canvas to target (1080P / 2K / 4K / Original) and composite soft-feathered ROI patch
    const dims = resolveTargetDims(sourceInfo, target);
    const outW = dims.width;
    const outH = dims.height;
    const sx = outW / sourceInfo.width;
    const sy = outH / sourceInfo.height;
    const even = v => Math.max(2, Math.round(v / 2) * 2);

    const ctxX = Math.max(0, Math.min(outW - 2, Math.round(roiPlan.ctxX * sx)));
    const ctxY = Math.max(0, Math.min(outH - 2, Math.round(roiPlan.ctxY * sy)));
    const ctxW = Math.min(outW - ctxX, even(roiPlan.ctxW * sx));
    const ctxH = Math.min(outH - ctxY, even(roiPlan.ctxH * sy));
    const localX = Math.max(0, Math.min(ctxW - 2, Math.round(roiPlan.localX * sx)));
    const localY = Math.max(0, Math.min(ctxH - 2, Math.round(roiPlan.localY * sy)));
    const localW = Math.min(ctxW - localX, Math.max(2, Math.round(roiPlan.localW * sx)));
    const localH = Math.min(ctxH - localY, Math.max(2, Math.round(roiPlan.localH * sy)));
    const sigma = Math.max(2, Math.round((roiPlan.sigma || 8) * Math.max(sx, sy)));

    const bgChain = (outW !== sourceInfo.width || outH !== sourceInfo.height)
      ? `[0:v]scale=${outW}:${outH}:flags=lanczos,setsar=1,setpts=PTS-STARTPTS[bg]`
      : `[0:v]setpts=PTS-STARTPTS[bg]`;

    const filter = [
      `color=c=black:s=${ctxW}x${ctxH}:r=${sourceInfo.fps}:d=0.1,` +
        `format=gray,` +
        `drawbox=x=${localX}:y=${localY}:w=${localW}:h=${localH}:color=white:t=fill,` +
        `gblur=sigma=${sigma}:steps=2,` +
        `loop=loop=-1:size=1:start=0[mask]`,
      `[1:v]scale=${ctxW}:${ctxH}:flags=lanczos,setsar=1,trim=end_frame=${sourceInfo.nbFrames},setpts=PTS-STARTPTS,format=rgba[fg]`,
      `[fg][mask]alphamerge=shortest=1[patch]`,
      bgChain,
      `[bg][patch]overlay=x=${ctxX}:y=${ctxY}:shortest=1:format=auto[outv]`,
    ].join(';');

    const args = [
      '-y',
      '-i', sourceInfo.path,
      '-i', renderedPath,
      '-filter_complex', filter,
      '-map', '[outv]',
    ];
    if (keepAudio) {
      args.push('-map', '0:a:0?', '-c:a', 'copy');
    } else {
      args.push('-an');
    }
    args.push(
      '-frames:v', String(sourceInfo.nbFrames),
      '-c:v', 'libx264',
      '-crf', '15',
      '-preset', 'medium',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outputPath,
    );
    await execFileAsync(ffmpeg, args, 180000);
    return probeVideo(outputPath);
  }

  const renderedInfo = await probeVideo(renderedPath);

  // Center-crop 1088 -> 1080 or 2176 -> 2160 like NVlabs reference recipe
  const vfParts = [];
  if (target === '1080P' && renderedInfo.height === 1088 && renderedInfo.width === 1920) {
    vfParts.push('crop=1920:1080:0:4');
  } else if (target === '1080P' && renderedInfo.width === 1088 && renderedInfo.height === 1920) {
    vfParts.push('crop=1080:1920:4:0');
  } else if (target === '4K' && renderedInfo.height === 2176 && renderedInfo.width === 3840) {
    vfParts.push('crop=3840:2160:0:8');
  } else if (target === '4K' && renderedInfo.width === 2176 && renderedInfo.height === 3840) {
    vfParts.push('crop=2160:3840:8:0');
  }

  const args = ['-y', '-i', renderedPath];
  if (keepAudio) {
    args.push('-i', sourceInfo.path);
  }
  args.push('-map', '0:v:0');
  if (keepAudio) {
    args.push('-map', '1:a:0?');
  }

  const needReencode = vfParts.length > 0 || renderedInfo.nbFrames > sourceInfo.nbFrames;
  if (needReencode) {
    if (vfParts.length > 0) args.push('-vf', vfParts.join(','));
    args.push(
      '-frames:v', String(sourceInfo.nbFrames),
      '-c:v', 'libx264',
      '-crf', '16',
      '-preset', 'medium',
      '-pix_fmt', 'yuv420p',
    );
  } else {
    args.push('-c:v', 'copy');
  }

  if (keepAudio) {
    args.push('-c:a', 'copy', '-shortest');
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', outputPath);

  await execFileAsync(ffmpeg, args, 180000);
  return probeVideo(outputPath);
}

function findRifeModel() {
  const dirs = [
    'C:\\KaneOS\\models\\frame_interpolation',
    'C:\\KaneOS\\KaneAppData\\runtimes\\ComfyUI\\models\\frame_interpolation',
  ];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    const files = fs.readdirSync(d).filter(f => /\.(safetensors|pth|pt|ckpt)$/i.test(f));
    const pref = files.find(f => /rife.*4\.26/i.test(f)) || files.find(f => /rife/i.test(f)) || files[0];
    if (pref) return path.join(d, pref);
  }
  return null;
}

function interpolateWithRife({
  inputPath,
  outputPath,
  targetFps,
  comfyDir,
  rifeModelPath,
  noAudio = false,
  onProgress,
  onLog,
  abortSignal,
}) {
  return new Promise(async (resolve, reject) => {
    try {
      const info = await probeVideo(inputPath);
      const keepAudio = Boolean(info.hasAudio && !noAudio);
      const fpsOut = Number(targetFps);
      if (!(fpsOut > info.fps * 1.001)) {
        // Already at or above target FPS: copy video (strip audio if requested)
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        if (noAudio && info.hasAudio) {
          const ffmpeg = findBinary('ffmpeg');
          await execFileAsync(ffmpeg, ['-y', '-v', 'error', '-i', inputPath, '-map', '0:v:0', '-c:v', 'copy', '-an', '-movflags', '+faststart', outputPath], 120000);
        } else {
          fs.copyFileSync(inputPath, outputPath);
        }
        return resolve(await probeVideo(outputPath));
      }

      const py = path.join(comfyDir, 'venv', 'Scripts', 'python.exe');
      const worker = unpackedPath('rife-worker.py');
      const modelPath = rifeModelPath || findRifeModel();
      if (!fs.existsSync(py)) throw new Error(`Python ComfyUI introuvable : ${py}`);
      if (!fs.existsSync(worker)) throw new Error(`Script RIFE introuvable : ${worker}`);
      if (!modelPath || !fs.existsSync(modelPath)) {
        throw new Error('Modèle RIFE introuvable dans C:\\KaneOS\\models\\frame_interpolation\\.');
      }

      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      const ffmpeg = findBinary('ffmpeg');
      const targetCount = Math.max(1, Math.round((info.nbFrames / info.fps) * fpsOut));
      const sizeStr = `${info.width}x${info.height}`;

      onLog?.(`[RIFE] ${info.width}×${info.height} : ${info.fps} fps (${info.nbFrames} img) → ${fpsOut} fps (${targetCount} img)`);

      const dec = spawn(ffmpeg, [
        '-v', 'error',
        '-i', inputPath,
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        '-',
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

      const rife = spawn(py, [
        '-u',
        worker,
        '--in-size', sizeStr,
        '--out-size', sizeStr,
        '--rife', modelPath,
        '--comfy', comfyDir,
        '--src-fps', String(info.fps),
        '--rate', String(fpsOut),
        '--count', String(targetCount),
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

      const encArgs = [
        '-y',
        '-v', 'error',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgb24',
        '-s', sizeStr,
        '-r', String(fpsOut),
        '-i', '-',
      ];
      if (keepAudio) {
        encArgs.push('-i', inputPath, '-map', '0:v:0', '-map', '1:a:0?', '-c:a', 'copy', '-shortest');
      } else {
        encArgs.push('-map', '0:v:0', '-an');
      }
      encArgs.push(
        '-c:v', 'libx264',
        '-crf', '15',
        '-preset', 'medium',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        outputPath,
      );

      const enc = spawn(ffmpeg, encArgs, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });

      dec.stdout.pipe(rife.stdin);
      rife.stdout.pipe(enc.stdin);

      let settled = false;
      let errBuf = '';
      let rifeErr = null;

      const killAll = () => {
        for (const p of [dec, rife, enc]) {
          try { p.kill('SIGTERM'); } catch {}
        }
      };

      const fail = err => {
        if (settled) return;
        settled = true;
        killAll();
        reject(err);
      };

      if (abortSignal) {
        abortSignal.addEventListener('abort', () => fail(new Error('Conversion annulée.')), { once: true });
      }

      dec.stderr.on('data', d => { errBuf += d.toString('utf8'); });
      enc.stderr.on('data', d => { errBuf += d.toString('utf8'); });
      dec.on('error', fail);
      rife.on('error', fail);
      enc.on('error', fail);
      dec.stdout.on('error', () => {});
      rife.stdin.on('error', () => {});
      rife.stdout.on('error', () => {});
      enc.stdin.on('error', () => {});

      let lineBuf = '';
      rife.stderr.on('data', chunk => {
        lineBuf += chunk.toString('utf8');
        let nl;
        while ((nl = lineBuf.indexOf('\n')) >= 0) {
          const line = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.error) {
              rifeErr = new Error(`RIFE : ${msg.error}`);
            } else if (typeof msg.frame === 'number') {
              onProgress?.(msg.frame, targetCount);
            } else if (msg.ready) {
              onLog?.('[RIFE] Modèle chargé sur GPU CUDA.');
            }
          } catch {
            onLog?.(`[RIFE] ${line}`);
          }
        }
      });

      let rifeCode = null;
      let encCode = null;
      const maybeFinish = async () => {
        if (settled || rifeCode === null || encCode === null) return;
        if (rifeErr) return fail(rifeErr);
        if (rifeCode !== 0 || encCode !== 0) {
          return fail(new Error(`Erreur RIFE (code ${rifeCode}/${encCode}) ${errBuf.trim()}`));
        }
        settled = true;
        try {
          resolve(await probeVideo(outputPath));
        } catch (e) {
          reject(e);
        }
      };

      rife.on('close', code => { rifeCode = code; maybeFinish(); });
      enc.on('close', code => { encCode = code; maybeFinish(); });
    } catch (e) {
      reject(e);
    }
  });
}

function findUltralyticsPython() {
  const candidates = [
    'C:\\KaneOS\\KaneAppData\\runtimes\\Animation\\venv\\Scripts\\python.exe',
    'C:\\KaneOS\\KaneAppData\\runtimes\\studio\\venv\\Scripts\\python.exe',
    'C:\\KaneOS\\KaneAppData\\runtimes\\ComfyUI\\venv\\Scripts\\python.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'python';
}

async function detectRoiInVideo(videoPath, mode = 'eyes') {
  const workDir = makeTempWorkDir();
  try {
    const ffmpeg = findBinary('ffmpeg');
    const framePath = path.join(workDir, 'frame0.png');
    await execFileAsync(ffmpeg, [
      '-y', '-v', 'error',
      '-i', videoPath,
      '-vf', 'select=eq(n\\,0)',
      '-frames:v', '1',
      framePath,
    ], 30000);

    const py = findUltralyticsPython();
    const script = unpackedPath('detect-roi.py');
    const { stdout } = await execFileAsync(py, [
      script,
      '--image', framePath,
      '--mode', mode === 'face' ? 'face' : 'eyes',
      '--models-dir', 'C:\\KaneOS\\models\\adetailer',
    ], 60000);

    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    const parsed = JSON.parse(lines[lines.length - 1]);
    if (parsed.error) throw new Error(parsed.error);
    return parsed;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

async function segmentZonesInVideo(videoPath, outDir, feather = 14) {
  fs.mkdirSync(outDir, { recursive: true });
  const ffmpeg = findBinary('ffmpeg');
  const framePath = path.join(outDir, 'frame0.png');
  await execFileAsync(ffmpeg, [
    '-y', '-v', 'error',
    '-i', videoPath,
    '-vf', 'select=eq(n\\,0)',
    '-frames:v', '1',
    framePath,
  ], 30000);

  const py = findUltralyticsPython();
  const script = unpackedPath('segment-zones.py');
  const { stdout } = await execFileAsync(py, [
    script,
    '--image', framePath,
    '--out-dir', outDir,
    '--models-dir', 'C:\\KaneOS\\models\\adetailer',
    '--feather', String(Number(feather) || 14),
  ], 90000);

  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  const parsed = JSON.parse(lines[lines.length - 1]);
  if (parsed.error) throw new Error(parsed.error);
  return parsed;
}

async function scaleBaseVideo(sourceInfo, targetW, targetH, outputPath) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const ffmpeg = findBinary('ffmpeg');
  await execFileAsync(ffmpeg, [
    '-y', '-v', 'error',
    '-i', sourceInfo.path,
    '-vf', `scale=${targetW}:${targetH}:flags=lanczos,setsar=1`,
    '-frames:v', String(sourceInfo.nbFrames),
    '-an',
    '-c:v', 'libx264',
    '-crf', '14',
    '-preset', 'fast',
    '-pix_fmt', 'yuv420p',
    outputPath,
  ], 180000);
  return probeVideo(outputPath);
}

async function compositeWithMask({
  basePath,
  overlayPath,
  maskPath,
  outputPath,
  targetW,
  targetH,
  nbFrames,
  fps,
  cropBox = null,
  audioSourcePath = null,
}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const ffmpeg = findBinary('ffmpeg');

  let filter;
  if (cropBox) {
    const { ctxX, ctxY, ctxW, ctxH } = cropBox;
    filter = [
      `[2:v]scale=${targetW}:${targetH}:flags=bilinear,crop=${ctxW}:${ctxH}:${ctxX}:${ctxY},format=gray,loop=loop=-1:size=1:start=0[mask]`,
      `[1:v]scale=${ctxW}:${ctxH}:flags=lanczos,setsar=1,trim=end_frame=${nbFrames},setpts=PTS-STARTPTS,format=rgba[fg]`,
      `[fg][mask]alphamerge=shortest=1[patch]`,
      `[0:v]scale=${targetW}:${targetH}:flags=lanczos,setsar=1,trim=end_frame=${nbFrames},setpts=PTS-STARTPTS[bg]`,
      `[bg][patch]overlay=x=${ctxX}:y=${ctxY}:shortest=1:format=auto[outv]`,
    ].join(';');
  } else {
    filter = [
      `[2:v]scale=${targetW}:${targetH}:flags=bilinear,format=gray,loop=loop=-1:size=1:start=0[mask]`,
      `[1:v]scale=${targetW}:${targetH}:flags=lanczos,setsar=1,trim=end_frame=${nbFrames},setpts=PTS-STARTPTS,format=rgba[fg]`,
      `[fg][mask]alphamerge=shortest=1[patch]`,
      `[0:v]scale=${targetW}:${targetH}:flags=lanczos,setsar=1,trim=end_frame=${nbFrames},setpts=PTS-STARTPTS[bg]`,
      `[bg][patch]overlay=x=0:y=0:shortest=1:format=auto[outv]`,
    ].join(';');
  }

  const args = [
    '-y', '-v', 'error',
    '-i', basePath,
    '-i', overlayPath,
    '-framerate', String(fps || 24),
    '-i', maskPath,
  ];
  if (audioSourcePath) {
    args.push('-i', audioSourcePath);
  }
  args.push('-filter_complex', filter, '-map', '[outv]');
  if (audioSourcePath) {
    args.push('-map', '3:a:0?', '-c:a', 'copy');
  }
  args.push(
    '-frames:v', String(nbFrames),
    '-c:v', 'libx264',
    '-crf', '15',
    '-preset', 'medium',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    outputPath,
  );
  await execFileAsync(ffmpeg, args, 180000);
  return probeVideo(outputPath);
}

async function remuxWithAudio(videoPath, sourceInfo, outputPath, noAudio = false) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const ffmpeg = findBinary('ffmpeg');
  const keepAudio = Boolean(sourceInfo.hasAudio && !noAudio);
  const args = ['-y', '-v', 'error', '-i', videoPath];
  if (keepAudio) {
    args.push('-i', sourceInfo.path, '-map', '0:v:0', '-map', '1:a:0?', '-c:v', 'copy', '-c:a', 'copy', '-shortest');
  } else {
    args.push('-map', '0:v:0', '-c:v', 'copy', '-an');
  }
  args.push('-movflags', '+faststart', outputPath);
  await execFileAsync(ffmpeg, args, 120000);
  return probeVideo(outputPath);
}

async function probeImage(filePath) {
  if (!fs.existsSync(filePath)) throw new Error('Fichier image introuvable.');
  const ffprobe = findBinary('ffprobe');
  const { stdout } = await execFileAsync(ffprobe, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_streams',
    filePath,
  ], 15000);
  const data = JSON.parse(stdout);
  const vStream = (data.streams || []).find(s => s.codec_type === 'video');
  if (!vStream) throw new Error('Image invalide ou non reconnue.');
  const width = Number(vStream.width);
  const height = Number(vStream.height);
  const draft = computeDraftCanvas(width, height);
  return {
    path: filePath,
    name: path.basename(filePath),
    width,
    height,
    draftWidth: draft.width,
    draftHeight: draft.height,
  };
}

async function prepareFillAndCropImage(srcPath, dstPath, width, height) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const ffmpeg = findBinary('ffmpeg');
  await execFileAsync(ffmpeg, [
    '-y', '-v', 'error',
    '-i', srcPath,
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},setsar=1`,
    '-frames:v', '1',
    dstPath,
  ], 30000);
  return dstPath;
}

function buildFl2vaGeneratePrompt({
  firstFrameName,
  lastFrameName,
  width,
  height,
  durationSec = 8,
  fps = 24,
  options,
}) {
  const {
    unetName,
    prompt = '',
    steps = 22,
    samplerName = 'res_multistep',
    scheduler = 'simple',
    shiftVideo = 11.0,
    shiftAudio = 3.0,
    seed = 0,
    outputPrefix = 'kane-dlss/gen_fl2va',
  } = options;

  const length = alignH3FrameCount(Math.round(Number(durationSec) * Number(fps)));
  const noiseSeed = Number(seed) > 0 ? Number(seed) : Math.floor(Math.random() * 1e14);

  const graph = {
    '1': {
      class_type: 'UNETLoader',
      inputs: {
        unet_name: unetName,
        weight_dtype: 'default',
      },
    },
    '2': {
      class_type: 'ModelAttentionBackend',
      inputs: {
        model: ['1', 0],
        attention: 'comfy kitchen attention',
      },
    },
    '3': {
      class_type: 'MiniMaxH3SigmaShift',
      inputs: {
        model: ['2', 0],
        shift_video: Number(shiftVideo),
        shift_audio: Number(shiftAudio),
      },
    },
    '4': {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
        type: 'minimax',
        device: 'default',
      },
    },
    '5': {
      class_type: 'VAELoader',
      inputs: {
        vae_name: 'MiniMaxH3\\minimax_h3_video_vae_fp16.safetensors',
      },
    },
    '7': {
      class_type: 'MiniMaxH3ImageToVideo',
      inputs: {
        clip: ['4', 0],
        vae: ['5', 0],
        prompt: (prompt || '').trim(),
        width: Number(width),
        height: Number(height),
        length,
      },
    },
    '19': {
      class_type: 'ModelPreviewOverrideKJ',
      inputs: {
        model: ['3', 0],
        max_resolution: 512,
        jpeg_quality: 80,
        suppress_default_preview: true,
        preview_frames: 60,
        preview_fps: 12,
        tiny_vae: 'taeh3.safetensors',
      },
    },
    '8': {
      class_type: 'BasicGuider',
      inputs: {
        model: ['19', 0],
        conditioning: ['7', 0],
      },
    },
    '9': {
      class_type: 'KSamplerSelect',
      inputs: {
        sampler_name: samplerName,
      },
    },
    '10': {
      class_type: 'BasicScheduler',
      inputs: {
        model: ['3', 0],
        scheduler,
        steps: Number(steps),
        denoise: 1.0,
      },
    },
    '11': {
      class_type: 'RandomNoise',
      inputs: {
        noise_seed: noiseSeed,
      },
    },
    '12': {
      class_type: 'SamplerCustomAdvanced',
      inputs: {
        noise: ['11', 0],
        guider: ['8', 0],
        sampler: ['9', 0],
        sigmas: ['10', 0],
        latent_image: ['7', 1],
      },
    },
    '13': {
      class_type: 'VAEDecode',
      inputs: {
        samples: ['12', 0],
        vae: ['5', 0],
      },
    },
    '15': {
      class_type: 'VHS_VideoCombine',
      inputs: {
        images: ['13', 0],
        frame_rate: Number(fps),
        loop_count: 0,
        filename_prefix: outputPrefix,
        format: 'video/h264-mp4',
        pix_fmt: 'yuv420p',
        crf: 15,
        save_metadata: false,
        trim_to_audio: false,
        pingpong: false,
        save_output: true,
      },
    },
  };

  if (firstFrameName) {
    graph['20'] = {
      class_type: 'LoadImage',
      inputs: { image: firstFrameName },
    };
    graph['7'].inputs.first_frame = ['20', 0];
  }
  if (lastFrameName) {
    graph['21'] = {
      class_type: 'LoadImage',
      inputs: { image: lastFrameName },
    };
    graph['7'].inputs.last_frame = ['21', 0];
  }

  return { graph, length, noiseSeed };
}

function makeTempWorkDir() {
  const dir = path.join(os.tmpdir(), `kane-dlss-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  VIDEO_EXTS,
  IMAGE_EXTS,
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
  alignH3FrameCount,
  computeDraftCanvas,
};
