import { domainToASCII } from 'node:url';

const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

// "Example.edu" → "example.edu"; undefined for anything that is not a plain domain name.
export function normalizeDomain(value: string): string | undefined {
  const ascii = domainToASCII(value.trim()).toLowerCase();
  return HOSTNAME.test(ascii) ? ascii : undefined;
}

// The domain itself or any subdomain of it.
export function matchesDomain(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === domain || host.endsWith(`.${domain}`);
}
