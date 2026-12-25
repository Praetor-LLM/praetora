import { wellFormed } from './well-formed.js';

// robots.txt rules (RFC 9309) for one crawler.

export interface RobotsRules {
  isAllowed(url: URL): boolean;
}

interface Rule {
  readonly allow: boolean;
  readonly pattern: string;
}

export const ALLOW_ALL: RobotsRules = { isAllowed: () => true };
export const ROBOTS_MAX_BYTES = 512 * 1024;
const MAX_RULES = 5_000;

// The groups naming `productToken` apply; without any, the `*` groups do. Among matching rules
// the longest pattern wins, and allow wins a tie.
export function parseRobots(text: string, productToken: string): RobotsRules {
  const own: Rule[] = [];
  const any: Rule[] = [];
  let named = false;
  let targets: Rule[][] = [];
  let readingAgents = false;
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const line = raw.split('#', 1)[0]!;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!readingAgents) targets = [];
      readingAgents = true;
      const agent = value.toLowerCase();
      if (agent === '*') targets.push(any);
      else if (/^[a-z_-]+/.exec(agent)?.[0] === productToken.toLowerCase()) {
        named = true;
        targets.push(own);
      }
    } else if (field === 'allow' || field === 'disallow') {
      readingAgents = false;
      // An empty value matches nothing.
      if (value === '') continue;
      for (const target of targets) {
        if (target.length < MAX_RULES) target.push({ allow: field === 'allow', pattern: normalize(value) });
      }
    }
  }
  const rules = named ? own : any;
  return {
    isAllowed(url) {
      const path = normalize(`${url.pathname}${url.search}`);
      if (path === '/robots.txt') return true;
      let best: Rule | undefined;
      for (const rule of rules) {
        if (!matches(rule.pattern, path)) continue;
        const longer = best === undefined || rule.pattern.length > best.pattern.length;
        if (longer || (rule.pattern.length === best!.pattern.length && rule.allow)) best = rule;
      }
      return best?.allow ?? true;
    },
  };
}

// Same percent-encoding on both sides: non-ASCII encoded, escapes in upper case.
function normalize(value: string): string {
  return value
    .replace(/[^\x21-\x7e]+/g, (s) => encodeURIComponent(wellFormed(s)))
    .replace(/%[0-9a-f]{2}/gi, (s) => s.toUpperCase());
}

// Prefix match with `*` wildcards and an optional final `$`. Greedy segment search, so a hostile
// pattern cannot cause catastrophic backtracking.
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const segments = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = segments.shift()!;
  if (!path.startsWith(first)) return false;
  let position = first.length;
  if (segments.length === 0) return !anchored || position === path.length;
  const last = anchored ? segments.pop()! : '';
  for (const segment of segments) {
    const found = path.indexOf(segment, position);
    if (found < 0) return false;
    position = found + segment.length;
  }
  return !anchored || (path.length - last.length >= position && path.endsWith(last));
}
