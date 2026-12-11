// OBS Studio 28以降に内蔵の obs-websocket (v5) への最小クライアント。
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const sha256b64 = s => createHash('sha256').update(s).digest('base64');
export const obsAuth = (password, salt, challenge) => sha256b64(sha256b64(password + salt) + challenge);

export class ObsClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.state = 'disconnected'; // disconnected | connecting | connected | error
    this.error = '';
    this.pending = new Map();
    this.config = { url: 'ws://127.0.0.1:4455', password: '', autoReconnect: true };
    this.retryTimer = null;
    this.wanted = false;
  }

  status() { return { state: this.state, error: this.error, url: this.config.url }; }

  #setState(state, error = '') { this.state = state; this.error = error; this.emit('status', this.status()); }

  connect(config = {}) {
    Object.assign(this.config, config);
    this.wanted = true;
    clearTimeout(this.retryTimer);
    this.#open();
  }

  disconnect() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch {}
    this.#rejectAll('DISCONNECTED');
    this.#setState('disconnected');
  }

  #open() {
    try { this.ws?.terminate(); } catch {}
    let ws;
    try { ws = new WebSocket(this.config.url, 'obswebsocket.json', { handshakeTimeout: 5000 }); }
    catch { this.#setState('error', 'URLが正しくありません'); return; }
    this.ws = ws;
    let identified = false;
    this.#setState('connecting');
    ws.on('message', raw => {
      let m; try { m = JSON.parse(String(raw)); } catch { return; }
      if (ws !== this.ws) return;
      if (m.op === 0) { // Hello
        const d = { rpcVersion: 1, eventSubscriptions: 0 };
        const auth = m.d?.authentication;
        if (auth) {
          if (!this.config.password) { this.#setState('error', 'OBS側でパスワードが設定されています。設定にパスワードを入れてください'); this.wanted = false; ws.close(); return; }
          d.authentication = obsAuth(this.config.password, auth.salt, auth.challenge);
        }
        ws.send(JSON.stringify({ op: 1, d }));
      } else if (m.op === 2) { // Identified
        identified = true;
        this.#setState('connected');
      } else if (m.op === 7) { // RequestResponse
        const p = this.pending.get(m.d?.requestId);
        if (!p) return;
        this.pending.delete(m.d.requestId); clearTimeout(p.timer);
        if (m.d.requestStatus?.result) p.resolve(m.d.responseData ?? {});
        else p.reject(Object.assign(new Error(m.d.requestStatus?.comment || `OBSエラー ${m.d.requestStatus?.code}`), { code: m.d.requestStatus?.code }));
      }
    });
    ws.on('close', code => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.#rejectAll('DISCONNECTED');
      if (code === 4009) { this.wanted = false; this.#setState('error', 'OBSのパスワードが違います'); return; }
      if (this.state !== 'error') this.#setState(this.wanted ? 'error' : 'disconnected', !this.wanted ? '' : identified ? 'OBSとの接続が切れました。5秒ごとに再接続を試みます' : 'OBSに接続できません（OBSが起動しているか、WebSocketサーバーが有効か、アドレスが合っているか確認してください）');
      this.#scheduleRetry();
    });
    ws.on('error', () => {});
  }

  #scheduleRetry() {
    clearTimeout(this.retryTimer);
    if (this.wanted && this.config.autoReconnect) this.retryTimer = setTimeout(() => this.#open(), 5000);
  }

  #rejectAll(reason) {
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    this.pending.clear();
  }

  request(requestType, requestData = {}) {
    if (this.state !== 'connected' || !this.ws) return Promise.reject(new Error('OBSに接続していません'));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('OBSの応答がありません')); }, 5000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  // ---- 便利関数 ----
  async scenes() {
    const r = await this.request('GetSceneList');
    return (r.scenes ?? []).map(s => s.sceneName).reverse();
  }
  async sceneItems(sceneName) {
    const r = await this.request('GetSceneItemList', { sceneName });
    return (r.sceneItems ?? []).map(i => ({ id: i.sceneItemId, source: i.sourceName, kind: i.inputKind ?? null, enabled: i.sceneItemEnabled }));
  }
  async inputs() {
    const r = await this.request('GetInputList');
    return (r.inputs ?? []).map(i => ({ name: i.inputName, kind: i.inputKind }));
  }
  async setItemEnabled(sceneName, sourceName, enabled) {
    const { sceneItemId } = await this.request('GetSceneItemId', { sceneName, sourceName });
    await this.request('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: enabled });
  }
  async restartMedia(inputName) {
    await this.request('TriggerMediaInputAction', { inputName, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' });
  }
  async mediaDurationMs(inputName) {
    try { const r = await this.request('GetMediaInputStatus', { inputName }); return Number(r.mediaDuration) > 0 ? Number(r.mediaDuration) : null; }
    catch { return null; }
  }
  async currentScene() { const r = await this.request('GetCurrentProgramScene'); return r.currentProgramSceneName ?? r.sceneName; }
  async switchScene(sceneName) { await this.request('SetCurrentProgramScene', { sceneName }); }
}
