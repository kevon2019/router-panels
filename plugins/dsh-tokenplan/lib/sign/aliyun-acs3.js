// Alibaba Cloud OpenAPI V3 (ACS3-HMAC-SHA256) request signing.
// Reference: https://help.aliyun.com/zh/sdk/product-overview/v3-request-structure-and-signature
import { createHash, createHmac, randomUUID } from 'node:crypto';

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function rfc3986(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\+/g, '%20')
    .replace(/%7E/g, '~');
}

/**
 * Sign a GET/POST request to an Alibaba Cloud ModelStudio OpenAPI endpoint.
 * @param {{
 *   accessKeyId: string,
 *   accessKeySecret: string,
 *   method?: string,
 *   host?: string,
 *   path: string,
 *   action: string,
 *   version: string,
 *   query?: Record<string, string | number | undefined>,
 *   body?: string,
 *   date?: string,
 *   nonce?: string,
 * }} options
 * @returns {{ url: string, headers: Record<string, string>, body?: string }}
 */
export function signAcs3(options) {
  const {
    accessKeyId,
    accessKeySecret,
    method = 'GET',
    host = 'modelstudio.cn-beijing.aliyuncs.com',
    path,
    action,
    version,
    query = {},
    body = '',
    date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    nonce = randomUUID(),
  } = options;

  const sortedQuery = Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [key, String(value)])
    .sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = sortedQuery
    .map(([key, value]) => `${rfc3986(key)}=${rfc3986(value)}`)
    .join('&');

  const payloadHash = sha256Hex(body);
  const signedHeaders = [
    'host',
    'x-acs-action',
    'x-acs-content-sha256',
    'x-acs-date',
    'x-acs-signature-nonce',
    'x-acs-version',
  ].sort();
  const headerValues = {
    host,
    'x-acs-action': action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': version,
  };
  const canonicalHeaders = signedHeaders
    .map((name) => `${name}:${String(headerValues[name]).trim()}\n`)
    .join('');

  const canonicalRequest = [
    method.toUpperCase(),
    path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders.join(';'),
    payloadHash,
  ].join('\n');

  const stringToSign = `ACS3-HMAC-SHA256\n${sha256Hex(canonicalRequest)}`;
  const signature = createHmac('sha256', accessKeySecret).update(stringToSign, 'utf8').digest('hex');

  const headers = {
    accept: 'application/json',
    'x-acs-action': action,
    'x-acs-content-sha256': payloadHash,
    'x-acs-date': date,
    'x-acs-signature-nonce': nonce,
    'x-acs-version': version,
    Authorization:
      `ACS3-HMAC-SHA256 Credential=${accessKeyId},` +
      `SignedHeaders=${signedHeaders.join(';')},Signature=${signature}`,
  };
  if (body !== '') headers['content-type'] = 'application/json';

  const queryString = canonicalQuery ? `?${canonicalQuery}` : '';
  return {
    url: `https://${host}${path}${queryString}`,
    headers,
    ...(body !== '' ? { body } : {}),
  };
}
