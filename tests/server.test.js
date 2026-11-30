import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server/app.js';
import { suggestSentence } from '../server/claude.js';

const input = { category: 'sin-agua', scope: 'comunidad', consent: true };
const env = { AI_ENABLED: 'true', ANTHROPIC_API_KEY: 'test-only-placeholder', CLAUDE_MODEL: 'test-model' };
const sentence = 'Solicito que se verifique la interrupción del servicio y se informe la atención que corresponda.';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function instance(t, options = {}) {
  const server = createApp({ env: {}, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (body, headers = {}) => fetch(`${url}/api/assist`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { server, url, post };
}

const providerByteLimit = 32 * 1024;
function providerJsonBytes(size) {
  const payload = { stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }], padding: '' };
  const remaining = size - Buffer.byteLength(JSON.stringify(payload));
  payload.padding = 'á'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  assert.equal(bytes.byteLength, size);
  return bytes;
}
function providerJsonWithInvalidUtf8(invalid, inMetadata = false) {
  const marker = 'TEST_ONLY_UTF8_MARKER';
  const payload = {
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: inMetadata ? sentence : `Solicito revisar el servicio en la zona ficticia ${marker}.` }],
    padding: inMetadata ? marker : env.ANTHROPIC_API_KEY,
  };
  const bytes = Buffer.from(JSON.stringify(payload));
  const offset = bytes.indexOf(marker);
  assert.ok(offset >= 0);
  // Corrupt only string contents, keeping all JSON delimiters intact.
  return Buffer.concat([bytes.subarray(0, offset), Buffer.from(invalid), bytes.subarray(offset + marker.length)]);
}
function providerStream(chunks, headers = {}, status = 200) {
  const state = { pulls: 0, cancelled: false };
  const body = new ReadableStream({
    pull(controller) {
      const chunk = chunks[state.pulls++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { response: new Response(body, { headers: { 'content-type': 'application/json', ...headers }, status }), state };
}

test('sirve la aplicación con cabeceras restrictivas', async t => {
  const { url } = await instance(t);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /lang="es-PE"/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('permissions-policy'), /microphone=\(\)/);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});
test('no expone archivos del servidor, entorno o repositorio', async t => {
  const { url } = await instance(t);
  for (const path of ['/.env', '/server/claude.js', '/package.json', '/.git/config', '/%2e%2e/server/app.js', '/robots.txt']) assert.equal((await fetch(url + path)).status, 404);
});
test('configuración pública no contiene secretos y Claude queda apagado por defecto', async t => {
  const { url, post } = await instance(t);
  assert.deepEqual(await (await fetch(url + '/api/config')).json(), { aiAvailable: false });
  assert.equal((await post(input)).status, 503);
});
test('bloquea origen ajeno, ausente y sec-fetch-site cruzado', async t => {
  const { post } = await instance(t);
  for (const headers of [{ Origin: 'https://example.invalid' }, { Origin: '' }, { 'Sec-Fetch-Site': 'cross-site' }]) assert.equal((await post(input, headers)).status, 403);
});
test('bloquea hosts ajenos para evitar DNS rebinding', async t => {
  const { url } = await instance(t);
  const status = await new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { host: 'example.invalid:3000' } }, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject);
  });
  assert.equal(status, 403);
});
test('valida tamaño, tipo de contenido y sintaxis', async t => {
  const { post } = await instance(t);
  assert.equal((await post('x'.repeat(5000))).status, 413);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post(input, { 'Content-Type': 'text/plain' })).status, 415);
});

test('HTTP JSON admite mayúsculas y parámetros con una sola llamada y revisión humana', async t => {
  let calls = 0;
  const { post } = await instance(t, { env, fetchImpl: async (_url, options) => {
    calls += 1;
    const body = JSON.parse(options.body);
    assert.deepEqual(JSON.parse(body.messages[0].content), {
      tipo: 'Falta o interrupción de agua', alcance: 'Varias viviendas o una comunidad',
    });
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  const types = ['application/json', 'application/json; charset=utf-8', 'Application/JSON', 'APPLICATION/JSON; Charset=UTF-8', 'Application/Json \t; charset=utf-8'];
  for (const [index, type] of types.entries()) {
    const response = await post(input, { 'Content-Type': type });
    assert.equal(response.status, 200, type);
    assert.deepEqual(await response.json(), { sentence, reviewRequired: true });
    assert.equal(calls, index + 1, 'una llamada por petición aceptada, sin reintentos');
  }
});

test('HTTP JSON conserva rechazos de tipo, origen y datos antes de llamar al proveedor', async t => {
  let calls = 0;
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  for (const type of ['', 'text/plain', 'application/jsonp', 'application/problem+json', 'application/octet-stream', 'application/json, text/plain', 'Application/JSON, text/plain']) {
    const response = await post(input, { 'Content-Type': type });
    assert.equal(response.status, 415, type);
    assert.deepEqual(await response.json(), { error: 'Usa JSON.' });
  }
  const absentType = new Request(url + '/api/assist', {
    method: 'POST', headers: { Origin: url }, body: Buffer.from(JSON.stringify(input)),
  });
  assert.equal(absentType.headers.get('content-type'), null);
  const rejectedType = await fetch(absentType);
  assert.equal(rejectedType.status, 415);
  assert.deepEqual(await rejectedType.json(), { error: 'Usa JSON.' });
  for (const headers of [{ Origin: 'https://example.invalid' }, { Origin: '' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const response = await post(input, { 'Content-Type': 'APPLICATION/JSON', ...headers });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
  }
  for (const body of ['{', { ...input, consent: false }, { ...input, scope: ['comunidad'] }, { ...input, description: 'EJEMPLO FICTICIO. Texto excluido del proveedor.' }]) {
    const response = await post(body, { 'Content-Type': 'APPLICATION/JSON; charset=utf-8' });
    assert.equal(response.status, 400);
    await response.arrayBuffer();
  }
  assert.equal(calls, 0);
  const accepted = await post(input, { 'Content-Type': 'APPLICATION/JSON; charset=utf-8' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 1);
});

test('limita cuerpo aunque se envíe por fragmentos sin content-length', async t => {
  const { url } = await instance(t);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(url + '/api/assist', { method: 'POST', headers: { origin: url, 'content-type': 'application/json' } }, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject);
    req.write('x'.repeat(4100)); req.end();
  });
  assert.equal(status, 413);
});
test('rechaza datos adicionales y ausencia de consentimiento antes del proveedor', async t => {
  let calls = 0;
  const { post } = await instance(t, { env, fetchImpl: async () => { calls += 1; } });
  for (const body of [{ ...input, description: 'privado' }, { ...input, locality: 'privado' }, { ...input, consent: false }, { ...input, category: '__proto__' }, null]) assert.equal((await post(body)).status, 400);
  assert.equal(calls, 0);
});
test('API solo acepta opciones como cadenas primitivas sin llamar al proveedor', async t => {
  let calls = 0;
  const { post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  for (const field of ['category', 'scope']) {
    const valid = input[field];
    for (const bad of [[valid], [[valid]], {}, { toString: valid }, null, 1, true]) {
      const response = await post({ ...input, [field]: bad });
      assert.equal(response.status, 400, `${field}: rechaza ${JSON.stringify(bad)}`);
    }
  }
  assert.equal(calls, 0);
});
test('adaptador llama solo al destino fijo con opciones mínimas y secreto en cabecera', async () => {
  const result = await suggestSentence(input, { env, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-api-key'], env.ANTHROPIC_API_KEY);
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'test-model');
    assert.deepEqual(JSON.parse(body.messages[0].content), { tipo: 'Falta o interrupción de agua', alcance: 'Varias viviendas o una comunidad' });
    assert.ok(!options.body.includes(env.ANTHROPIC_API_KEY));
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  assert.equal(result, sentence);
});
test('rechaza finalizaciones incompletas o no admitidas del proveedor', async () => {
  for (const reason of ['max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', null, undefined, 'unknown-test-reason']) {
    await assert.rejects(suggestSentence(input, {
      env, fetchImpl: async () => Response.json({ stop_reason: reason, content: [{ type: 'text', text: sentence }] }),
    }), { message: 'AI_UNSAFE_OUTPUT' }, `finalización: ${String(reason)}`);
  }
});
test('acepta varios bloques de texto y rechaza contenido malformado o no textual', async () => {
  const parts = ['Solicito que se verifique el problema descrito', 'y se informe la atención que corresponda.'];
  assert.equal(await suggestSentence(input, {
    env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: parts.map(text => ({ type: 'text', text })) }),
  }), parts.join(' '));
  const malformed = [
    [{ type: 'text', text: {} }], [{ type: 'text', text: [sentence] }],
    null, undefined, {}, 'texto', [], [null], ['texto'],
    [{ type: 'text', text: null }], [{ type: 'text', text: true }], [{ type: 'text', text: 42 }], [{ type: 'text' }],
    [{ type: 'text', text: sentence }, { type: 'tool_use', id: 'test-only-tool', name: 'test_only_tool', input: {} }],
    [{ type: 'thinking', thinking: 'EJEMPLO FICTICIO' }, { type: 'text', text: sentence }],
  ];
  for (const content of malformed) {
    await assert.rejects(suggestSentence(input, {
      env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content }),
    }), { message: 'AI_UNSAFE_OUTPUT' });
  }
});
test('API descarta una respuesta truncada sin reintentar y admite la siguiente válida', async t => {
  let calls = 0;
  const partial = 'EJEMPLO FICTICIO. Solicito que se verifique el problema y que se';
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return Response.json({ stop_reason: calls === 1 ? 'max_tokens' : 'end_turn', content: [{ type: 'text', text: calls === 1 ? partial : sentence }] });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(calls, 1);
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});
test('MIME ajeno o ausente cancela el cuerpo sin leer y conserva el rechazo aunque falle la limpieza', async () => {
  for (const type of [null, '', 'text/plain', 'text/html; charset=utf-8', 'application/octet-stream', 'application/problem+json', 'application/jsonp', 'application/json, text/plain']) {
    const { response, state } = providerStream([providerJsonBytes(512)]);
    if (type === null) response.headers.delete('content-type');
    else response.headers.set('content-type', type);
    await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => response }),
      { message: 'AI_UNSAFE_OUTPUT' }, `tipo: ${JSON.stringify(type)}`);
    assert.equal(state.pulls, 0);
    assert.equal(state.cancelled, true);
  }
  let pulls = 0;
  let cancellations = 0;
  const body = new ReadableStream({
    pull() { pulls += 1; throw new Error('No debe leerse el cuerpo con tipo ajeno.'); },
    cancel() { cancellations += 1; throw new Error(env.ANTHROPIC_API_KEY); },
  }, { highWaterMark: 0 });
  await assert.rejects(suggestSentence(input, {
    env, fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
  }), { message: 'AI_UNSAFE_OUTPUT' });
  assert.equal(pulls, 0);
  assert.equal(cancellations, 1);
});

test('MIME JSON admite capitalización y parámetros sin alterar el texto válido', async () => {
  for (const type of ['application/json', 'Application/JSON', 'APPLICATION/JSON; Charset=UTF-8', 'application/json ; charset=utf-8']) {
    const { response, state } = providerStream([providerJsonBytes(512)], { 'content-type': type });
    assert.equal(await suggestSentence(input, { env, fetchImpl: async () => response }), sentence, type);
    assert.equal(state.pulls, 2);
    assert.equal(state.cancelled, false);
  }
});

test('MIME inválido devuelve error API genérico y permite otro intento sin reintentar', async t => {
  let calls = 0;
  const payload = Buffer.from(JSON.stringify({
    stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }], padding: env.ANTHROPIC_API_KEY,
  }));
  const { response, state } = providerStream([payload], { 'content-type': 'text/html' });
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return calls === 1 ? response : Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(state.pulls, 0);
  assert.equal(state.cancelled, true);
  assert.equal(calls, 1);
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});

test('limita bytes del proveedor por cabecera o lectura y cancela antes del resto', async () => {
  const oversized = providerJsonBytes(providerByteLimit + 1);
  const chunks = [oversized.slice(0, providerByteLimit), oversized.slice(providerByteLimit), new Uint8Array([32])];
  for (const [headers, expectedPulls] of [
    [{ 'content-length': String(providerByteLimit + 1) }, 0],
    [{}, 2],
    [{ 'content-length': '10' }, 2],
  ]) {
    const { response, state } = providerStream(chunks, headers);
    await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => response }), { message: 'AI_UNSAFE_OUTPUT' });
    assert.equal(state.pulls, expectedPulls);
    assert.equal(state.cancelled, true);
  }
});
test('conserva BOM, español con UTF-8 partido y un U+FFFD bien codificado', async () => {
  const spanish = 'EJEMPLO FICTICIO. Solicito revisar mañana la presión y la atención de agua.';
  const payload = { stop_reason: 'end_turn', content: [{ type: 'text', text: spanish }] };
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(payload))]);
  const split = bytes.indexOf(Buffer.from('ñ')) + 1;
  assert.ok(split > 0);
  const { response } = providerStream([bytes.subarray(0, 1), bytes.subarray(1, split), bytes.subarray(split)]);
  assert.equal(await suggestSentence(input, { env, fetchImpl: async () => response }), spanish);
  const literalReplacement = `${spanish} \ufffd`;
  assert.equal(await suggestSentence(input, {
    env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: literalReplacement }] }),
  }), literalReplacement);
});
test('acepta exactamente treinta y dos KiB con UTF-8 partido y rechaza un byte adicional', async () => {
  const exact = providerJsonBytes(providerByteLimit);
  const split = exact.indexOf(0xc3) + 1;
  assert.ok(split > 0);
  const valid = providerStream([exact.slice(0, split), exact.slice(split)]);
  assert.equal(await suggestSentence(input, { env, fetchImpl: async () => valid.response }), sentence);
  const oversized = new Uint8Array(providerByteLimit + 1);
  oversized.set(exact);
  oversized[providerByteLimit] = 32;
  assert.ok(new TextDecoder().decode(oversized).length < providerByteLimit);
  const invalid = providerStream([oversized.slice(0, split), oversized.slice(split)]);
  await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => invalid.response }), { message: 'AI_UNSAFE_OUTPUT' });
  assert.equal(invalid.state.cancelled, true);
});
test('rechaza UTF-8 inválido en una frase sin repararlo silenciosamente', async () => {
  const invalidSequences = [
    [0x80], // Isolated continuation.
    [0xc3, 0x61], // Lead byte followed by ASCII.
    [0xc0, 0xaf], // Overlong encoding.
    [0xed, 0xa0, 0x80], // Encoded surrogate.
  ];
  for (const invalid of invalidSequences) {
    const bytes = providerJsonWithInvalidUtf8(invalid);
    const { response } = providerStream([bytes]);
    await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => response }),
      `rechaza bytes ${JSON.stringify(invalid)}`);
  }
});
test('rechaza UTF-8 inválido en metadatos y secuencias incompletas al final del cuerpo', async () => {
  const metadata = providerJsonWithInvalidUtf8([0xe2, 0x82], true);
  const { response } = providerStream([metadata]);
  await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => response }));
  const incompleteAtEnd = Buffer.concat([providerJsonBytes(512), Buffer.from([0xc3])]);
  const trailing = providerStream([incompleteAtEnd.subarray(0, -1), incompleteAtEnd.subarray(-1)]);
  await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => trailing.response }));
});
test('API descarta UTF-8 inválido sin filtrar el cuerpo y recupera la siguiente petición', async t => {
  let calls = 0;
  const corrupt = providerJsonWithInvalidUtf8([0xc3, 0x61]);
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return calls === 1 ? providerStream([corrupt]).response : Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(calls, 1);
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});
test('API descarta respuesta excesiva sin reintento y conserva recuperación y página local', async t => {
  let calls = 0;
  const oversized = providerJsonBytes(providerByteLimit + 1);
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return calls === 1 ? providerStream([oversized]).response : Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(calls, 1);
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});
test('fallos y errores del proveedor no filtran datos ni secretos al cliente', async t => {
  const { post } = await instance(t, { env, fetchImpl: async () => { throw new Error(env.ANTHROPIC_API_KEY); } });
  const response = await post(input);
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes(env.ANTHROPIC_API_KEY));
});
test('rechaza respuestas con enlaces, números, HTML, vacías o excesivas', async () => {
  for (const output of ['', 'x'.repeat(651), 'Contactar https://example.invalid para atención.', 'Contactar al número 123 para atención.', '<b>Solicito atención del problema descrito.</b>']) {
    await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: output }] }) }));
  }
});
test('adaptador rechaza correos Unicode sin bloquear una frase española sin contacto', async () => {
  const emails = [
    'prueb\u00e1@ejemplo.invalid', 'prueba@dom\u00ednio.invalid',
    '\u8bd5@ejemplo.invalid', 'prueb\u0301@ejemplo.invalid', '\u{10400}@ejemplo.invalid',
  ];
  for (const email of new Set(emails.flatMap(value => [value.normalize('NFC'), value.normalize('NFD')]))) {
    await assert.rejects(suggestSentence(input, {
      env, fetchImpl: async () => Response.json({
        stop_reason: 'end_turn', content: [{ type: 'text', text: `Solicito revisar el servicio y contactar ${email}.` }],
      }),
    }), { message: 'AI_UNSAFE_OUTPUT' }, JSON.stringify(email));
  }
  const spanish = 'Solicito revisar ma\u00f1ana la presi\u00f3n y la atenci\u00f3n de agua en la zona ficticia.';
  assert.equal(await suggestSentence(input, {
    env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: spanish }] }),
  }), spanish);
});

test('API rechaza el correo Unicode sin eco y recupera el siguiente intento sin reintentar', async t => {
  let calls = 0;
  const unsafe = 'EJEMPLO FICTICIO. Solicito contactar a prueba@dom\u00ednio.invalid.';
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return Response.json({
      stop_reason: 'end_turn', content: [{ type: 'text', text: calls === 1 ? unsafe : sentence }],
      padding: env.ANTHROPIC_API_KEY,
    });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(calls, 1);
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});

test('rechaza dígitos decimales Unicode aislados en la sugerencia', async () => {
  for (const zero of ['\uff10', '\u0660', '\u06f0', '\u0966', '\u{1d7ce}']) {
    const output = `Solicito revisar el servicio en la zona ficticia ${zero}.`;
    await assert.rejects(suggestSentence(input, {
      env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: output }] }),
    }), { message: 'AI_UNSAFE_OUTPUT' });
  }
});
test('API rechaza la sugerencia con decimal Unicode y recupera el flujo sin reintentar', async t => {
  let calls = 0;
  const unsafe = 'Solicito revisar el servicio en la zona ficticia \uff10.';
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: calls === 1 ? unsafe : sentence }] });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(calls, 1);
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});

test('rechaza sustitutos UTF-16 aislados en la frase aunque el JSON tenga UTF-8 válido', async () => {
  const texts = [
    [`\ud800${sentence}`], [`${sentence}\udc00`],
    ['Solicito revisar \ud800 el servicio de agua.'],
    ['Solicito revisar \udc00 el servicio de agua.'],
    ['Solicito revisar \udc00\ud800 el servicio de agua.'],
    ['Solicito revisar el servicio \ud83d', '\udca7 en la zona ficticia.'],
  ];
  for (const parts of texts) {
    // JSON serialization escapes isolated code units; this is not invalid UTF-8.
    const bytes = Buffer.from(JSON.stringify({
      stop_reason: 'end_turn', content: parts.map(text => ({ type: 'text', text })),
    }));
    assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    await assert.rejects(suggestSentence(input, {
      env, fetchImpl: async () => providerStream([bytes]).response,
    }), { message: 'AI_UNSAFE_OUTPUT' }, JSON.stringify(parts));
  }
});

test('conserva pares astrales, español, marcas combinantes y U+FFFD sin reparar la frase', async () => {
  const spanish = 'EJEMPLO FICTICIO. Solicito revisar ma\u00f1ana la presi\u00f3n y la atenci\u00f3n de agua.';
  for (const text of [`${spanish} \ud83d\udca7`, `${spanish.normalize('NFD')} \ud83c\udf31`, `${spanish} \ufffd`]) {
    const result = await suggestSentence(input, {
      env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] }),
    });
    assert.equal(result, text);
    assert.equal(result.isWellFormed(), true);
    assert.equal(await new Blob([result]).text(), text, 'la codificación del Blob local de prueba conserva el texto');
  }
  const escapedJson = '{"stop_reason":"end_turn","content":[{"type":"text","text":"Solicito revisar man\\u0303ana la presio\\u0301n del agua \\ud83d\\udca7."}]}';
  const expected = 'Solicito revisar man\u0303ana la presio\u0301n del agua \ud83d\udca7.';
  assert.equal(await suggestSentence(input, {
    env, fetchImpl: async () => new Response(escapedJson, { headers: { 'content-type': 'application/json' } }),
  }), expected);
});

test('API descarta sustitutos UTF-16 aislados sin eco y admite otro intento sin reintentar', async t => {
  let calls = 0;
  const unsafe = 'EJEMPLO FICTICIO. Solicito revisar \ud800 el servicio de agua.';
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return Response.json({
      stop_reason: 'end_turn', content: [{ type: 'text', text: calls === 1 ? unsafe : sentence }],
      padding: env.ANTHROPIC_API_KEY,
    });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(calls, 1);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});

test('rechaza controles de presentación en cualquier posición de la sugerencia', async () => {
  const outputs = [
    `\u202a${sentence}`, `Solicito\u202b revisar el servicio de agua.`, `${sentence}\u202c`,
    `\u202d${sentence}`, `Solicito\u202e revisar el servicio de agua.`,
    `${sentence}\u2066`, `\u2067${sentence}`, `Solicito\u2068 revisar el servicio de agua.`,
    `${sentence}\u2069`, `Solicito\u007f revisar el servicio de agua.`,
  ];
  for (const output of outputs) {
    await assert.rejects(suggestSentence(input, {
      env, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: output }] }),
    }), { message: 'AI_UNSAFE_OUTPUT' });
  }
});
test('rechazo de salida insegura no filtra la frase ni bloquea la siguiente solicitud', async t => {
  let calls = 0;
  const unsafe = 'EJEMPLO FICTICIO. Solicito\u202e revisar la atención de agua.';
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: calls === 1 ? unsafe : sentence }] });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});
test('fallo HTTP del proveedor cancela su cuerpo abierto sin leerlo', async () => {
  for (const status of [429, 503]) {
    const { response, state } = providerStream([new TextEncoder().encode('EJEMPLO FICTICIO. Error del proveedor.')], {}, status);
    await assert.rejects(suggestSentence(input, { env, fetchImpl: async () => response }), { message: 'AI_UNAVAILABLE' });
    assert.equal(state.pulls, 0);
    assert.equal(state.cancelled, true, `HTTP ${status}: cancela el cuerpo rechazado`);
  }
});
test('fallo HTTP sin cuerpo o con cancelación fallida conserva el error genérico', async () => {
  await assert.rejects(suggestSentence(input, {
    env, fetchImpl: async () => new Response(null, { status: 503 }),
  }), { message: 'AI_UNAVAILABLE' });
  let cancellations = 0;
  let pulls = 0;
  const body = new ReadableStream({
    pull() { pulls += 1; throw new Error('No debe leerse el cuerpo de error.'); },
    cancel() { cancellations += 1; throw new Error(env.ANTHROPIC_API_KEY); },
  }, { highWaterMark: 0 });
  await assert.rejects(suggestSentence(input, {
    env, fetchImpl: async () => new Response(body, { status: 503 }),
  }), { message: 'AI_UNAVAILABLE' });
  assert.equal(cancellations, 1);
  assert.equal(pulls, 0);
});
test('API cancela el error HTTP del proveedor y conserva recuperación sin reintento', async t => {
  let calls = 0;
  const { response, state } = providerStream([new TextEncoder().encode(`EJEMPLO FICTICIO. ${env.ANTHROPIC_API_KEY}`)], {}, 429);
  const { url, post } = await instance(t, { env, fetchImpl: async () => {
    calls += 1;
    return calls === 1 ? response : Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  const rejected = await post(input);
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'No se pudo obtener una sugerencia segura. El borrador local sigue disponible.',
  });
  assert.equal(state.pulls, 0);
  assert.equal(state.cancelled, true);
  assert.equal(calls, 1);
  const localPage = await fetch(url);
  assert.equal(localPage.status, 200);
  assert.match(await localPage.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(calls, 2);
});
test('límite global de costo y recuperación después de la ventana', async t => {
  let time = 100000;
  const { post } = await instance(t, { env, now: () => time, fetchImpl: async () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] }) });
  for (let i = 0; i < 6; i += 1) {
    const response = await post(input);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).reviewRequired, true);
  }
  assert.equal((await post(input)).status, 429);
  time += 60001;
  assert.equal((await post(input)).status, 200);
});
test('adaptador admite señal externa, rechaza preaborto y conserva el plazo de espera', { timeout: 10000 }, async t => {
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    assert.equal(milliseconds, 12000);
    const controller = new AbortController();
    timeouts.push(controller);
    return controller.signal;
  });
  const response = () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  assert.equal(await suggestSentence(input, { env, fetchImpl: async (_url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    return response();
  } }), sentence);
  const cancelled = new AbortController();
  cancelled.abort();
  let unexpectedCalls = 0;
  await assert.rejects(suggestSentence(input, { env, signal: cancelled.signal, fetchImpl: async () => {
    unexpectedCalls += 1;
    return response();
  } }));
  assert.equal(unexpectedCalls, 0);
  for (const source of ['external', 'timeout']) {
    const external = new AbortController();
    const began = deferred();
    const release = deferred();
    let providerSignal;
    const pending = suggestSentence(input, { env, signal: external.signal, fetchImpl: async (_url, options) => {
      providerSignal = options.signal;
      began.resolve();
      await release.promise;
      providerSignal.throwIfAborted();
      return response();
    } });
    const rejected = assert.rejects(pending);
    await began.promise;
    (source === 'external' ? external : timeouts.at(-1)).abort();
    try { assert.equal(providerSignal.aborted, true, source); }
    finally { release.resolve(); await rejected; }
  }
});
test('desconectar cliente cancela el proveedor sin solapar trabajo ni reembolsar la cuota', { timeout: 10000 }, async t => {
  const began = deferred();
  const release = deferred();
  const settled = deferred();
  const disconnected = deferred();
  let providerSignal;
  let calls = 0;
  const { server, url, post } = await instance(t, { env, now: () => 100000, fetchImpl: async (_url, options) => {
    calls += 1;
    if (calls === 1) {
      providerSignal = options.signal;
      began.resolve();
      try {
        // Model a provider that observes cancellation only after releasing its work.
        await release.promise;
        providerSignal.throwIfAborted();
      } finally { settled.resolve(); }
    }
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  server.once('request', (_req, res) => res.once('close', disconnected.resolve));
  const request = http.request(url + '/api/assist', { method: 'POST', headers: { origin: url, 'content-type': 'application/json' } });
  request.on('error', () => {});
  request.end(JSON.stringify(input));
  await began.promise;
  request.destroy();
  await disconnected.promise;
  try {
    assert.equal(providerSignal.aborted, true);
    assert.equal(calls, 1);
    const blocked = await post(input);
    assert.equal(blocked.status, 429, 'no admite otro trabajo mientras el proveedor no termina');
    await blocked.arrayBuffer();
    assert.equal(calls, 1);
    release.resolve();
    await settled.promise;
    for (let i = 0; i < 5; i += 1) {
      const recovered = await post(input);
      assert.equal(recovered.status, 200);
      assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
    }
    const exhausted = await post(input);
    assert.equal(exhausted.status, 429, 'la petición cancelada conserva su intento consumido');
    await exhausted.arrayBuffer();
    assert.equal(calls, 6);
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="report-form"/);
  } finally {
    release.resolve();
    request.destroy();
    await settled.promise;
  }
});
test('terminar normalmente la petición y la respuesta no cancela al proveedor', { timeout: 10000 }, async t => {
  const began = deferred();
  const release = deferred();
  const requestCompleted = deferred();
  const responseCompleted = deferred();
  let providerSignal;
  const { server, post } = await instance(t, { env, fetchImpl: async (_url, options) => {
    providerSignal = options.signal;
    began.resolve();
    await release.promise;
    providerSignal.throwIfAborted();
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] });
  } });
  server.once('request', (req, res) => {
    req.once('close', requestCompleted.resolve);
    res.once('close', responseCompleted.resolve);
  });
  const pending = post(input);
  try {
    await began.promise;
    await requestCompleted.promise;
    assert.equal(providerSignal.aborted, false, 'consumir el cuerpo de entrada no cancela la respuesta pendiente');
    release.resolve();
    const response = await pending;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sentence, reviewRequired: true });
    await responseCompleted.promise;
    assert.equal(providerSignal.aborted, false, 'cerrar una respuesta completa no es una cancelación');
  } finally { release.resolve(); await pending; }
});
test('desconectar durante la lectura HTTP real cierra el proveedor y permite recuperarse', { timeout: 10000 }, async t => {
  const nativeFetch = fetch;
  const fragmentRead = deferred();
  const providerClosed = deferred();
  const clientClosed = deferred();
  let providerCalls = 0;
  let fetchCalls = 0;
  let providerSignal;
  let providerEnded;
  let clientResponse = '';
  const provider = http.createServer((req, res) => {
    req.resume();
    providerCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (providerCalls === 1) {
      res.once('close', () => { providerEnded = res.writableEnded; providerClosed.resolve(); });
      res.write(`{"stop_reason":"end_turn","padding":"${env.ANTHROPIC_API_KEY}","content":[{"type":"text","text":"EJEMPLO FICTICIO. Frase privada incompleta`);
    } else {
      res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] }));
    }
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { provider.closeAllConnections(); provider.close(resolve); }));
  const providerUrl = `http://127.0.0.1:${provider.address().port}`;
  const { url, post } = await instance(t, { env, fetchImpl: async (destination, options) => {
    assert.equal(destination, 'https://api.anthropic.com/v1/messages');
    assert.equal(options.headers['x-api-key'], env.ANTHROPIC_API_KEY);
    fetchCalls += 1;
    const response = await nativeFetch(providerUrl, options);
    if (fetchCalls === 1) {
      providerSignal = options.signal;
      const iterate = response.body[Symbol.asyncIterator].bind(response.body);
      // Observe actual body consumption without replacing native fetch or its cancellation.
      response.body[Symbol.asyncIterator] = async function* () {
        for await (const chunk of iterate()) {
          yield chunk;
          fragmentRead.resolve();
        }
      };
    }
    return response;
  } });
  const request = http.request(url + '/api/assist', { method: 'POST', headers: { origin: url, 'content-type': 'application/json' } }, response => {
    response.on('data', chunk => { clientResponse += chunk; });
  });
  request.on('error', () => {});
  request.once('close', clientClosed.resolve);
  t.after(() => request.destroy());
  request.end(JSON.stringify(input));
  await fragmentRead.promise;
  assert.equal(providerSignal.aborted, false, 'el cuerpo nativo ya se lee y aún está pendiente');
  assert.equal(providerCalls, 1);
  request.destroy();
  await Promise.all([clientClosed.promise, providerClosed.promise]);
  assert.equal(providerSignal.aborted, true);
  assert.equal(providerEnded, false, 'el proveedor pierde la conexión antes de completar su cuerpo');
  assert.equal(clientResponse, '', 'no devuelve el fragmento privado ni la clave ficticia');
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="report-form"/);
  const recovered = await post(input);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { sentence, reviewRequired: true });
  assert.equal(fetchCalls, 2);
  assert.equal(providerCalls, 2, 'una llamada por intento, sin reintentos');
});

test('solo permite una petición al proveedor a la vez', async t => {
  let release;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const { post } = await instance(t, { env, fetchImpl: async () => { started(); await new Promise(resolve => { release = resolve; }); return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: sentence }] }); } });
  const first = post(input);
  await began;
  assert.equal((await post(input)).status, 429);
  release();
  assert.equal((await first).status, 200);
});
