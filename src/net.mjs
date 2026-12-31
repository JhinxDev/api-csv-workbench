// The only place that opens an outbound connection. It never follows redirects, never reads more than
// the cap, and checks the address it is about to connect to, not just the name.
import http from 'node:http';
import https from 'node:https';
import { lookup as systemLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { WorkbenchError, fail } from './errors.mjs';

const private4 = new BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) private4.addSubnet(address, prefix, 'ipv4');

// For IPv6 it is safer to say what is public: global unicast, minus its special blocks.
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const special6 = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) special6.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address) {
  const plain = String(address).split('%')[0];
  const family = isIP(plain);
  if (family === 4) return !private4.check(plain, 'ipv4');
  if (family !== 6) return false;
  return global6.check(plain, 'ipv6') && !special6.check(plain, 'ipv6');
}

const privateAddress = () => new WorkbenchError('PRIVATE_ADDRESS',
  'The host points at this computer or a private network. Use --allow-private only if you meant that.');
// Without TLS the key would cross the internet readable, so plain http stays on private networks.
const insecure = () => new WorkbenchError('INSECURE_URL', 'Only https:// is allowed outside a private network.');

/** A DNS lookup that refuses unwanted answers. The connection uses exactly the address checked here. */
export function guardedLookup(allowPrivate, resolve = systemLookup, plain = false) {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, family: options?.family || 0, hints: options?.hints }, (error, addresses) => {
      if (error) return callback(error);
      if (!allowPrivate && (!addresses.length || addresses.some(a => !isPublicAddress(a.address)))) return callback(privateAddress());
      if (plain && addresses.some(a => isPublicAddress(a.address))) return callback(insecure());
      if (options?.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

function decode(buffer, encoding, maxBytes) {
  const decoders = { gzip: gunzipSync, 'x-gzip': gunzipSync, deflate: inflateSync, br: brotliDecompressSync };
  if (!encoding || encoding === 'identity') return buffer;
  if (!Object.hasOwn(decoders, encoding)) fail('INVALID_RESPONSE', 'The API used an unsupported content encoding.');
  try { return decoders[encoding](buffer, { maxOutputLength: maxBytes }); }
  catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') fail('RESPONSE_TOO_LARGE', 'The API response is larger than the size limit.');
    return fail('INVALID_RESPONSE', 'The API response could not be decompressed.');
  }
}

/** GET one URL. Resolves with { status, headers, body } for any HTTP status. */
export function httpGet(url, { headers = {}, timeoutMs = 20000, maxBytes = 8 * 1024 * 1024, allowPrivate = false, lookup } = {}) {
  return new Promise((resolve, reject) => {
    const plain = url.protocol === 'http:';
    if (url.protocol !== 'https:' && !(plain && allowPrivate)) return reject(insecure());
    const host = url.hostname.replace(/^\[|\]$/g, '');
    // An IP written into the URL never reaches the DNS lookup, so it is checked here.
    if (!allowPrivate && isIP(host) && !isPublicAddress(host)) return reject(privateAddress());
    if (plain && isIP(host) && isPublicAddress(host)) return reject(insecure());
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      if (!error) return resolve(value);
      if (error instanceof WorkbenchError) return reject(error);
      reject(error.name === 'AbortError' || error.name === 'TimeoutError' || error.code === 'ABORT_ERR'
        ? new WorkbenchError('TIMEOUT', 'The API did not answer in time.')
        : new WorkbenchError('NETWORK_FAILURE', 'The connection to the API failed.'));
    };
    let request;
    try {
      request = transport.request(url, {
        method: 'GET', agent: false, lookup: guardedLookup(allowPrivate, lookup, plain),
        headers: { 'Accept-Encoding': 'identity', ...headers }, signal: AbortSignal.timeout(timeoutMs)
      });
    } catch { return done(new WorkbenchError('INVALID_REQUEST', 'The request could not be built. Check header and key values.')); }
    request.on('error', done);
    request.on('response', response => {
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > maxBytes) {
          done(new WorkbenchError('RESPONSE_TOO_LARGE', 'The API response is larger than the size limit.'));
          request.destroy();
        } else chunks.push(chunk);
      });
      response.on('error', done);
      response.on('aborted', () => done(new Error('aborted')));
      response.on('end', () => {
        try {
          done(null, { status: response.statusCode, headers: response.headers, body: decode(Buffer.concat(chunks), response.headers['content-encoding'], maxBytes) });
        } catch (error) { done(error); }
      });
    });
    request.end();
  });
}
