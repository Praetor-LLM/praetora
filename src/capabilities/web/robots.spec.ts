import { describe, expect, it } from 'vitest';
import { parseRobots } from './robots.js';

const allowed = (robots: string, path: string) =>
  parseRobots(robots, 'PraetorBot').isAllowed(new URL(path, 'https://example.com'));

describe('parseRobots', () => {
  it('allows everything without matching rules', () => {
    expect(allowed('', '/a')).toBe(true);
    expect(allowed('User-agent: other\nDisallow: /', '/a')).toBe(true);
    expect(allowed('User-agent: *\nDisallow:', '/a')).toBe(true);
    expect(allowed('<html>not robots</html>', '/a')).toBe(true);
  });

  it('prefers the group naming the crawler over *', () => {
    const robots = 'User-agent: *\nDisallow: /\n\nUser-agent: praetorbot/2.0\nDisallow: /private';
    expect(allowed(robots, '/open')).toBe(true);
    expect(allowed(robots, '/private/x')).toBe(false);
  });

  it('merges groups and shares rules between consecutive user-agent lines', () => {
    const robots = 'User-agent: a\nUser-agent: PraetorBot\nDisallow: /one\n\nUser-agent: PraetorBot\nDisallow: /two';
    expect(allowed(robots, '/one')).toBe(false);
    expect(allowed(robots, '/two')).toBe(false);
  });

  it('applies the longest match, and allow on a tie', () => {
    const robots = 'User-agent: *\nDisallow: /docs\nAllow: /docs/public\nDisallow: /same\nAllow: /same';
    expect(allowed(robots, '/docs/secret')).toBe(false);
    expect(allowed(robots, '/docs/public/a')).toBe(true);
    expect(allowed(robots, '/same')).toBe(true);
  });

  it('supports wildcards, end anchors, comments and queries', () => {
    const robots = 'User-agent: * # all\nDisallow: /*.pdf$ # files\nDisallow: /*?session=';
    expect(allowed(robots, '/a/b.pdf')).toBe(false);
    expect(allowed(robots, '/a/b.pdf?x=1')).toBe(true);
    expect(allowed(robots, '/a?session=1')).toBe(false);
  });

  it('compares percent-encoded and raw paths alike', () => {
    expect(allowed('User-agent: *\nDisallow: /caf%c3%a9', '/café')).toBe(false);
    expect(allowed('User-agent: *\nDisallow: /café', '/caf%C3%A9')).toBe(false);
  });

  it('is not slowed down by hostile wildcards', () => {
    const start = performance.now();
    expect(allowed(`User-agent: *\nDisallow: /${'*a'.repeat(5_000)}$`, `/${'a'.repeat(2_000)}b`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
