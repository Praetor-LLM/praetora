import { describe, expect, it } from 'vitest';
import { isFetchableUrl, isPublicAddress } from './address-policy.js';

describe('isPublicAddress', () => {
  it.each(['8.8.8.8', '93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4009::200e'])(
    'allows %s',
    (a) => expect(isPublicAddress(a)).toBe(true),
  );

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '168.63.129.16',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '64:ff9b::a9fe:a9fe',
    'fe80::1',
    'fe80::1%eth0',
    'fc00::1',
    'fd00:ec2::254',
    'ff02::1',
    '2001::1',
    '2001:db8::1',
    '2002:7f00:1::',
    'not-an-address',
    '',
  ])('refuses %s', (a) => expect(isPublicAddress(a)).toBe(false));
});

describe('isFetchableUrl', () => {
  it.each(['http://example.com/', 'https://example.com/a?b=c', 'https://example.com:443/', 'http://example.com:80/'])(
    'allows %s',
    (u) => expect(isFetchableUrl(new URL(u))).toBe(true),
  );
  it.each([
    'https://example.com:8443/',
    'http://example.com:22/',
    'ftp://example.com/',
    'file:///etc/passwd',
    'data:text/html,x',
    'https://user:pw@example.com/',
    'https://user@example.com/',
  ])('refuses %s', (u) => expect(isFetchableUrl(new URL(u))).toBe(false));
});
