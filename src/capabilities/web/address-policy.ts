import { BlockList, isIP } from 'node:net';

// Which addresses the page fetcher may connect to (ADR 0032). Fails closed: anything that is not
// a public unicast address is refused. IPv4 and IPv6 special-purpose ranges are from the IANA
// registries (RFC 6890 and successors).
const REFUSED_V4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT; includes a cloud metadata address (100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local; includes cloud metadata (169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay (deprecated)
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const) {
  REFUSED_V4.addSubnet(net, prefix, 'ipv4');
}
// Azure's platform endpoint is a public address that answers only inside its network.
REFUSED_V4.addAddress('168.63.129.16', 'ipv4');

// Only global unicast is considered at all, which excludes loopback, link-local, unique-local,
// multicast, IPv4-mapped and NAT64 addresses.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const REFUSED_V6 = new BlockList();
for (const [net, prefix] of [
  ['2001::', 23], // protocol assignments, including Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 embeds an IPv4 address
  ['3fff::', 20], // documentation
] as const) {
  REFUSED_V6.addSubnet(net, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !REFUSED_V4.check(address, 'ipv4');
    case 6:
      // A zone index (fe80::1%eth0) only makes sense for non-global addresses.
      return !address.includes('%') && GLOBAL_V6.check(address, 'ipv6') && !REFUSED_V6.check(address, 'ipv6');
    default:
      return false;
  }
}

// http/https on the default ports, without credentials. The address is checked at connect time.
export function isFetchableUrl(url: URL): boolean {
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    (url.port === '' || url.port === '80' || url.port === '443') &&
    url.username === '' &&
    url.password === '' &&
    url.hostname !== ''
  );
}
