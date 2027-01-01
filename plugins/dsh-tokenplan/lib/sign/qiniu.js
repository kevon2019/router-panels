// Qiniu AI token usage API AK/SK signature.
// Reference: https://developer-doc.qiniu.com/products/aitokenapi/usage-billing-api/0-new-usage-api
import { createHmac } from 'node:crypto';

/**
 * Build Qiniu's `Authorization: Qiniu <AK>:<EncodedSign>` header for a GET request.
 * @param {{ accessKey: string, secretKey: string, method?: string, path: string, query?: string, host: string }} options
 */
export function qiniuAuth({ accessKey, secretKey, method = 'GET', path, query = '', host }) {
  const signingString = `${method.toUpperCase()} ${path}${query ? `?${query}` : ''}\nHost: ${host}\n\n`;
  const encodedSign = createHmac('sha1', secretKey)
    .update(signingString, 'utf8')
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `Qiniu ${accessKey}:${encodedSign}`;
}
