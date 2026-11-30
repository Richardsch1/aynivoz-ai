import { Buffer } from 'node:buffer';
import { CATEGORIES, SCOPES, ValidationError, containsSensitivePattern } from '../public/domain.js';

const MAX_RESPONSE_BYTES = 32 * 1024;

async function readProviderJson(response) {
  if (!response.body) throw new Error('AI_UNSAFE_OUTPUT');
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    try { await response.body.cancel(); } catch { /* Reject even if cleanup fails. */ }
    throw new Error('AI_UNSAFE_OUTPUT');
  }
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body.cancel();
    throw new Error('AI_UNSAFE_OUTPUT');
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    // Exiting this loop early cancels the body. Never accumulate an oversized chunk.
    if (bytes > MAX_RESPONSE_BYTES) throw new Error('AI_UNSAFE_OUTPUT');
    chunks.push(chunk);
  }
  // Decode once: preserve split characters and BOM handling, reject invalid UTF-8.
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
}

export function validateAiRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).sort().join(',') !== 'category,consent,scope') throw new ValidationError('Solo se aceptan tipo, alcance y consentimiento.');
  if (raw.consent !== true || typeof raw.category !== 'string' || typeof raw.scope !== 'string' || !Object.hasOwn(CATEGORIES, raw.category) || !Object.hasOwn(SCOPES, raw.scope)) throw new ValidationError('Confirma el consentimiento y las opciones del reporte.');
  return { category: raw.category, scope: raw.scope };
}

export function claudeConfigured(env) {
  return env.AI_ENABLED === 'true' && Boolean(env.ANTHROPIC_API_KEY?.trim()) && Boolean(env.CLAUDE_MODEL?.trim());
}

export async function suggestSentence(input, { env = process.env, fetchImpl = fetch, signal } = {}) {
  const safe = validateAiRequest(input);
  if (!claudeConfigured(env)) throw new Error('AI_UNAVAILABLE');
  const timeout = AbortSignal.timeout(12000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  requestSignal.throwIfAborted();
  const response = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST', redirect: 'error', signal: requestSignal,
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: env.CLAUDE_MODEL, max_tokens: 200,
      system: 'Redacta una sola frase breve en español para solicitar verificación y atención de un problema de agua o saneamiento. Usa lenguaje respetuoso y condicional. No inventes hechos, fechas, cantidades, diagnósticos, leyes, plazos, autoridades, contactos, enlaces ni resultados. No des instrucciones de salud. Devuelve únicamente la frase, sin formato.',
      messages: [{ role: 'user', content: JSON.stringify({ tipo: CATEGORIES[safe.category], alcance: SCOPES[safe.scope] }) }],
    }),
  });
  // Never propagate provider errors: they may contain request data or credentials.
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* Keep cleanup errors private too. */ }
    throw new Error('AI_UNAVAILABLE');
  }
  const payload = await readProviderJson(response);
  const blocks = payload?.content;
  if (payload?.stop_reason !== 'end_turn' || !Array.isArray(blocks) || blocks.length === 0 ||
      blocks.some(block => block?.type !== 'text' || typeof block.text !== 'string')) throw new Error('AI_UNSAFE_OUTPUT');
  const sentence = blocks.map(block => block.text).join(' ').trim();
  if (typeof sentence !== 'string' || !sentence.isWellFormed() || sentence.length < 15 || sentence.length > 650 || /[<>\p{Decimal_Number}\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(sentence) || containsSensitivePattern(sentence)) throw new Error('AI_UNSAFE_OUTPUT');
  return sentence;
}
