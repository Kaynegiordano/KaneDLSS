'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const COMFY_HOST = '127.0.0.1';
const COMFY_PORT = 8188;
const COMFY_URL = `http://${COMFY_HOST}:${COMFY_PORT}`;

const DEFAULT_COMFY_DIR = 'C:\\KaneOS\\KaneAppData\\runtimes\\ComfyUI';
const DEFAULT_MODELS_DIR = 'C:\\KaneOS\\models';
const DEFAULT_OUTPUT_DIR = 'C:\\KaneOS\\output\\kane-dlss';

function httpRequest(method, urlPath, body = null, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: COMFY_HOST,
      port: COMFY_PORT,
      path: urlPath,
      method,
      timeout: timeoutMs,
      headers: payload ? {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      } : {},
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Délai dépassé vers ComfyUI')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

class ComfyEngine {
  constructor(onLog) {
    this.onLog = onLog || (() => {});
    this.proc = null;
    this.startedByUs = false;
    this.comfyDir = DEFAULT_COMFY_DIR;
  }

  getComfyDir() {
    if (fs.existsSync(path.join(this.comfyDir, 'main.py'))) return this.comfyDir;
    const alt = 'C:\\KaneOS\\ComfyUI';
    if (fs.existsSync(path.join(alt, 'main.py'))) return alt;
    return this.comfyDir;
  }

  async ping() {
    try {
      const res = await httpRequest('GET', '/system_stats', null, 2000);
      if (res.status === 200 && res.json) {
        return { online: true, stats: res.json };
      }
    } catch {}
    return { online: false, stats: null };
  }

  async ensureRunning(onStatus) {
    const first = await this.ping();
    if (first.online) {
      onStatus?.('ComfyUI local détecté (déjà démarré)');
      return true;
    }

    const dir = this.getComfyDir();
    const py = path.join(dir, 'venv', 'Scripts', 'python.exe');
    const mainPy = path.join(dir, 'main.py');
    if (!fs.existsSync(py) || !fs.existsSync(mainPy)) {
      throw new Error(`Moteur ComfyUI introuvable dans ${dir}`);
    }

    const comfyOutDir = 'C:\\KaneOS\\output\\comfyui';
    fs.mkdirSync(comfyOutDir, { recursive: true });
    onStatus?.('Démarrage du moteur ComfyUI local…');
    this.onLog(`[ComfyUI] Lancement : ${py} main.py`);

    const tailLines = [];
    const pushTail = text => {
      for (const l of text.split(/\r?\n/)) {
        const t = l.trim();
        if (!t) continue;
        tailLines.push(t);
        if (tailLines.length > 10) tailLines.shift();
        this.onLog(t);
      }
    };

    this.proc = spawn(py, [
      '-u',
      mainPy,
      '--port', String(COMFY_PORT),
      '--listen', COMFY_HOST,
      '--disable-auto-launch',
      '--preview-method', 'auto',
      '--output-directory', comfyOutDir,
    ], {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
      },
    });
    this.startedByUs = true;

    let exitCode = null;
    this.proc.stdout.on('data', d => pushTail(d.toString('utf8')));
    this.proc.stderr.on('data', d => pushTail(d.toString('utf8')));
    this.proc.on('exit', code => {
      exitCode = code;
      this.onLog(`[ComfyUI] Arrêté (code ${code})`);
      this.proc = null;
      this.startedByUs = false;
    });

    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const check = await this.ping();
      if (check.online) {
        onStatus?.('Moteur ComfyUI prêt');
        return true;
      }
      if (!this.proc) {
        // Re-check once in case another ComfyUI instance just finished binding 8188
        await new Promise(r => setTimeout(r, 800));
        const recheck = await this.ping();
        if (recheck.online) {
          onStatus?.('Moteur ComfyUI prêt');
          return true;
        }
        const detail = tailLines.slice(-4).join(' | ');
        throw new Error(`ComfyUI s’est fermé au démarrage (code ${exitCode}). ${detail}`);
      }
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('ComfyUI ne répond pas sur 127.0.0.1:8188 après 2 minutes.');
  }

  async queuePrompt(promptGraph, clientId) {
    const res = await httpRequest('POST', '/prompt', {
      prompt: promptGraph,
      client_id: clientId,
    }, 30000);
    if (res.status !== 200 || !res.json || !res.json.prompt_id) {
      const errDetail = res.json?.error?.message || res.json?.node_errors
        ? JSON.stringify(res.json.node_errors || res.json.error)
        : res.raw;
      throw new Error(`Erreur ComfyUI (${res.status}) : ${errDetail}`);
    }
    return res.json.prompt_id;
  }

  async getHistory(promptId) {
    const res = await httpRequest('GET', `/history/${encodeURIComponent(promptId)}`, null, 10000);
    if (res.status === 200 && res.json) return res.json[promptId] || null;
    return null;
  }

  async interrupt() {
    try {
      await httpRequest('POST', '/interrupt', {}, 5000);
    } catch {}
  }

  async freeMemory() {
    try {
      await httpRequest('POST', '/free', { unload_models: true, free_memory: true }, 10000);
    } catch {}
  }

  scanModels() {
    const models = {
      unets: [],
      loras: [],
      upscalers: [],
      hasClip: false,
      hasVideoVae: false,
    };

    const unetDir = path.join(DEFAULT_MODELS_DIR, 'diffusion_models');
    if (fs.existsSync(unetDir)) {
      models.unets = fs.readdirSync(unetDir)
        .filter(f => f.toLowerCase().endsWith('.safetensors') && /minimax|h3/i.test(f))
        .sort((a, b) => {
          // Prefer non-turbo checkpoints first
          const aTurbo = /turbo/i.test(a) ? 1 : 0;
          const bTurbo = /turbo/i.test(b) ? 1 : 0;
          if (aTurbo !== bTurbo) return aTurbo - bTurbo;
          return a.localeCompare(b);
        });
    }

    const loraDirs = [
      path.join(DEFAULT_MODELS_DIR, 'Lora'),
      path.join(this.getComfyDir(), 'models', 'loras'),
    ];
    const loraSet = new Set();
    for (const d of loraDirs) {
      if (!fs.existsSync(d)) continue;
      for (const f of fs.readdirSync(d)) {
        if (f.toLowerCase().endsWith('.safetensors') && /h3|regen|minimax/i.test(f)) {
          loraSet.add(f);
        }
      }
    }
    models.loras = Array.from(loraSet).sort();

    const upDir = path.join(this.getComfyDir(), 'models', 'latent_upscale_models');
    if (fs.existsSync(upDir)) {
      models.upscalers = fs.readdirSync(upDir)
        .filter(f => f.toLowerCase().endsWith('.safetensors'))
        .sort();
    }

    models.hasClip = fs.existsSync(path.join(DEFAULT_MODELS_DIR, 'text_encoder', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'));
    models.hasVideoVae = fs.existsSync(path.join(DEFAULT_MODELS_DIR, 'VAE', 'MiniMaxH3', 'minimax_h3_video_vae_fp16.safetensors'));
    return models;
  }

  shutdown() {
    if (this.proc && this.startedByUs) {
      try {
        this.proc.kill('SIGTERM');
      } catch {}
      this.proc = null;
      this.startedByUs = false;
    }
  }
}

module.exports = {
  ComfyEngine,
  COMFY_URL,
  COMFY_HOST,
  COMFY_PORT,
  DEFAULT_OUTPUT_DIR,
};
