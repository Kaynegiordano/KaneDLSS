'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('kaneDlss', {
  init: () => ipcRenderer.invoke('init'),
  gpuStats: () => ipcRenderer.invoke('gpu-stats'),
  pickVideo: () => ipcRenderer.invoke('pick-video'),
  pickOutputDir: () => ipcRenderer.invoke('pick-output-dir'),
  probeVideo: filePath => ipcRenderer.invoke('probe-video', filePath),
  pickImage: () => ipcRenderer.invoke('pick-image'),
  probeImage: filePath => ipcRenderer.invoke('probe-image', filePath),
  detectRoi: (videoPath, mode) => ipcRenderer.invoke('detect-roi', { videoPath, mode }),
  previewZones: (videoPath, feather) => ipcRenderer.invoke('preview-zones', { videoPath, feather }),
  startConvert: req => ipcRenderer.invoke('start-convert', req),
  startGenerate: req => ipcRenderer.invoke('start-generate', req),
  cancelConvert: () => ipcRenderer.invoke('cancel-convert'),
  freeVram: () => ipcRenderer.invoke('free-vram'),
  showInFolder: filePath => ipcRenderer.invoke('show-in-folder', filePath),
  openFile: filePath => ipcRenderer.invoke('open-file', filePath),
  openInKaneApp: filePath => ipcRenderer.invoke('open-in-kaneapp', filePath),
  setTheme: theme => ipcRenderer.invoke('set-theme', theme),
  getPathForFile: file => webUtils.getPathForFile(file),
  onBridgeMedia: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('bridge-media', handler);
    return () => ipcRenderer.removeListener('bridge-media', handler);
  },
  onStatus: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('convert-status', handler);
    return () => ipcRenderer.removeListener('convert-status', handler);
  },
  onLog: cb => {
    const handler = (_ev, line) => cb(line);
    ipcRenderer.on('engine-log', handler);
    return () => ipcRenderer.removeListener('engine-log', handler);
  },
  onPreview: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('live-preview', handler);
    return () => ipcRenderer.removeListener('live-preview', handler);
  },
});
