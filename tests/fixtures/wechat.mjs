import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createDecipheriv, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const owner = 'fixture-owner';
export function incoming(id, who, text) {
  return { message_id: id, from_user_id: who, to_user_id: 'fixture-bot', message_type: 1,
    context_token: 'fixture-context', create_time_ms: Date.now(), item_list: [{ type: 1, text_item: { text } }] };
}
export async function until(predicate) {
  for (let n = 0; n < 200; n++) {
    if (await predicate()) return;
    await delay(75);
  }
  assert.fail('The expected bridge event did not arrive.');
}

export async function loopbackWeChat(hooks = {}) {
  const received = [], pending = [];
  const uploads = new Map(), uploadHashes = [];
  let polls = 0;
  const server = http.createServer(async (request, response) => {
    const endpoint = new URL(request.url, 'http://localhost').pathname.split('/').pop();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (endpoint === 'upload') {
      const key = new URL(request.url, 'http://localhost').searchParams.get('filekey');
      const meta = uploads.get(key);
      if (!meta || meta.filesize !== bytes.length) { response.writeHead(400); return response.end(); }
      const cipher = createDecipheriv('aes-128-ecb', Buffer.from(meta.aeskey, 'hex'), null);
      uploadHashes.push(createHash('sha256').update(cipher.update(bytes)).update(cipher.final()).digest('hex'));
      await hooks.uploaded?.();
      response.writeHead(200, { 'x-encrypted-param': 'fixture-' + key });
      return response.end();
    }
    const body = JSON.parse(bytes.toString() || '{}');
    let result = { ret: 0 };
    if (endpoint === 'get_bot_qrcode') result = { qrcode: 'demo', qrcode_img_content: 'https://example.org/pair/demo' };
    if (endpoint === 'get_qrcode_status') result = { status: 'confirmed', bot_token: 'fixture', ilink_bot_id: 'fixture-bot', ilink_user_id: owner, baseurl: base };
    if (endpoint === 'getupdates') {
      await delay(60);
      result = { ret: 0, msgs: pending.splice(0), get_updates_buf: String(++polls), longpolling_timeout_ms: 1000 };
    }
    if (endpoint === 'getuploadurl') {
      uploads.set(body.filekey, body);
      result = { upload_param: 'fixture-upload' };
    }
    if (endpoint === 'sendmessage') {
      received.push(body.msg);
      await hooks.received?.(body.msg);
      result = { ret: 0, message_id: String(received.length) };
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function close() {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
  return { base, received, pending, uploadHashes, close };
}
