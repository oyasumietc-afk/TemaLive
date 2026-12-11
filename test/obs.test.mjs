import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { ObsClient, obsAuth } from '../src/obs.mjs';

// obs-websocket v5 の手順（Hello → Identify → Identified → Request/Response）を再現する模擬サーバー
function fakeObs({ password }) {
  const wss = new WebSocketServer({ port: 0 });
  const seen = [];
  const salt = 'c2FsdA==', challenge = 'Y2hhbGxlbmdl';
  const items = { Main: [{ sceneItemId: 7, sourceName: 'ドラム', inputKind: 'ffmpeg_source', sceneItemEnabled: false }] };
  let scene = 'Main';
  wss.on('connection', ws => {
    assert.equal(ws.protocol, 'obswebsocket.json');
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1, authentication: { salt, challenge } } }));
    ws.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.op === 1) {
        if (m.d.authentication !== obsAuth(password, salt, challenge)) return ws.close(4009, 'auth');
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
      }
      if (m.op === 6) {
        seen.push([m.d.requestType, m.d.requestData]);
        const ok = data => ws.send(JSON.stringify({ op: 7, d: { requestType: m.d.requestType, requestId: m.d.requestId, requestStatus: { result: true, code: 100 }, responseData: data } }));
        const ng = (code, comment) => ws.send(JSON.stringify({ op: 7, d: { requestType: m.d.requestType, requestId: m.d.requestId, requestStatus: { result: false, code, comment } } }));
        switch (m.d.requestType) {
          case 'GetSceneList': return ok({ scenes: [{ sceneName: 'Sub' }, { sceneName: 'Main' }] });
          case 'GetSceneItemList': return ok({ sceneItems: items[m.d.requestData.sceneName] ?? [] });
          case 'GetSceneItemId': { const it = (items[m.d.requestData.sceneName] ?? []).find(i => i.sourceName === m.d.requestData.sourceName); return it ? ok({ sceneItemId: it.sceneItemId }) : ng(600, 'No scene items were found'); }
          case 'GetCurrentProgramScene': return ok({ currentProgramSceneName: scene, sceneName: scene });
          case 'SetCurrentProgramScene': scene = m.d.requestData.sceneName; return ok({});
          default: return ok({});
        }
      }
    });
  });
  return new Promise(r => wss.on('listening', () => r({ url: `ws://127.0.0.1:${wss.address().port}`, seen, close: () => wss.close() })));
}
const waitFor = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)); } };

test('OBSへ認証して、シーン一覧・ソース表示・シーン切替ができる', async () => {
  const srv = await fakeObs({ password: 'pass123' });
  const obs = new ObsClient();
  try {
    obs.connect({ url: srv.url, password: 'pass123', autoReconnect: false });
    await waitFor(() => obs.state === 'connected');
    assert.deepEqual(await obs.scenes(), ['Main', 'Sub']);
    assert.equal((await obs.sceneItems('Main'))[0].source, 'ドラム');
    await obs.setItemEnabled('Main', 'ドラム', true);
    await obs.restartMedia('ドラム');
    await obs.switchScene('Sub');
    assert.equal(await obs.currentScene(), 'Sub');
    await assert.rejects(obs.setItemEnabled('Main', 'ない', true), /No scene items/);
    assert.deepEqual(srv.seen.find(s => s[0] === 'SetSceneItemEnabled'), ['SetSceneItemEnabled', { sceneName: 'Main', sceneItemId: 7, sceneItemEnabled: true }]);
    assert.deepEqual(srv.seen.find(s => s[0] === 'TriggerMediaInputAction')[1], { inputName: 'ドラム', mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' });
  } finally { obs.disconnect(); srv.close(); }
});

test('パスワード違いはエラーとして表示し、再接続を繰り返さない', async () => {
  const srv = await fakeObs({ password: 'right' });
  const obs = new ObsClient();
  try {
    obs.connect({ url: srv.url, password: 'wrong', autoReconnect: true });
    await waitFor(() => obs.state === 'error');
    assert.match(obs.error, /パスワードが違います/);
    assert.equal(obs.wanted, false);
  } finally { obs.disconnect(); srv.close(); }
});
