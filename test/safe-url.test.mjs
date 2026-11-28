import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp } from '../server/lib/safe-url.js';

/**
 * SSRF 的最后一环是「解析出来的 IP 是不是内网」。
 * 这里只测纯函数，DNS 解析与重定向逐跳校验在 http.js 里另测。
 */

test('IPv4 私网 / 回环 / 云元数据都判为内网', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
});

test('公网 IPv4 判为安全', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '203.0.113.9', '172.32.0.1']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('IPv6 回环 / 链路本地 / 唯一本地 / 组播', () => {
  for (const ip of ['::1', '::', 'fe80::1', 'febf::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', 'fec0::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
});

test('IPv4-mapped 的三种写法都要判为内网（十六进制写法曾绕过）', () => {
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:7f00:1'), true);
  assert.equal(isPrivateIp('0:0:0:0:0:ffff:7f00:1'), true);
  assert.equal(isPrivateIp('::ffff:a9fe:a9fe'), true); // 169.254.169.254
  assert.equal(isPrivateIp('::ffff:c0a8:101'), true); // 192.168.1.1
});

test('IPv4-mapped 指向公网时判为安全', () => {
  assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);
  assert.equal(isPrivateIp('::ffff:808:808'), false); // 8.8.8.8 的十六进制写法
});

test('公网 IPv6 判为安全', () => {
  for (const ip of ['2001:4860:4860::8888', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('带 zone id 的链路本地地址（fe80::1%eth0）仍是内网', () => {
  assert.equal(isPrivateIp('fe80::1%eth0'), true);
});
