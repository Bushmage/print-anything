const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (fn) => { ipcRenderer.on(channel, (_e, value) => fn(value)); };

contextBridge.exposeInMainWorld('printanything', {
  async call(method, ...args) {
    const { value, error } = await ipcRenderer.invoke('call', method, args);
    // Errors lose their extra fields crossing this bridge, so hand back data instead.
    return error ? { error } : { value };
  },
  pathOf: (file) => webUtils.getPathForFile(file),
  onState: on('state'), onOpen: on('open'), onCommand: on('command'), onIdentify: on('identify'), onDocument: on('document'),
});
