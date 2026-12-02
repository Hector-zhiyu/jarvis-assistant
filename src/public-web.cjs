'use strict';

const dns = require('node:dns/promises');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');

const reserved = new BlockList();
const v4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
];
for (const [network, prefix] of v4) reserved.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reserved.addSubnet(network, prefix, 'ipv6');
}
function routable(address) {
  const family = isIP(address);
  if (family === 4) return !reserved.check(address, 'ipv4');
  return family === 6 && /^[23]/i.test(address) && !reserved.check(address, 'ipv6');
}

async function resolvePublic(value, lookup = dns.lookup) {
  const url = new URL(value);
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      (!isIP(hostname) && (!hostname.includes('.') || /\.(?:local|localhost|internal|home|lan)$/i.test(hostname)))) {
    throw new Error('只支持公开的 HTTPS 网页。');
  }
  const addresses = isIP(hostname) ? [{address: hostname, family: isIP(hostname)}] : await lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(item => !routable(item.address))) throw new Error('不能访问本机或内网地址。');
  return {url, address: addresses[0]};
}

async function readPublicURL(value, signal) {
  const timeout = AbortSignal.timeout(18000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let target = value;
  for (let redirects = 0; redirects <= 3; redirects++) {
    deadline.throwIfAborted();
    const {url, address} = await resolvePublic(target);
    // Pin the connection to the validated result while preserving TLS hostname checks.
    const response = await new Promise((resolve, reject) => {
      const req = https.get(url, {
        agent: false, signal: deadline, autoSelectFamily: false, family: address.family,
        lookup: (_host, opts, callback) => {
          if (opts.all) callback(null, [address]);
          else callback(null, address.address, address.family);
        },
        headers: { 'User-Agent': 'JarvisAssistant/1', Accept: 'text/html,text/plain,application/rss+xml' }
      }, resolve);
      req.on('error', reject);
    });
    try {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        target = new URL(response.headers.location, url).href;
        continue;
      }
      if (response.statusCode !== 200) throw new Error('网页返回 HTTP ' + response.statusCode);
      if (!/^(?:text\/(?:html|plain|xml)|application\/(?:rss\+xml|xml))(?:;|$)/i.test(response.headers['content-type'] || '')) {
        throw new Error('当前只支持文本网页。');
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > 1500000) throw new Error('网页内容过大。');
        chunks.push(chunk);
      }
      return {url: url.href, text: Buffer.concat(chunks, bytes).toString('utf8')};
    } finally {
      response.destroy();
    }
  }
  throw new Error('网页重定向过多。');
}
module.exports = { routable, resolvePublic, readPublicURL };
