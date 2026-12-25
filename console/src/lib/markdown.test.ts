import { describe, expect, it } from 'vitest';
import { type Block, type Inline, parseInline, parseMarkdown, plainText, slugify } from './markdown';

const only = <T extends Block['type']>(blocks: Block[], type: T): Extract<Block, { type: T }> => {
  expect(blocks).toHaveLength(1);
  expect(blocks[0]?.type).toBe(type);
  return blocks[0] as Extract<Block, { type: T }>;
};

describe('markdown inline parsing', () => {
  it('parses code, emphasis, links, autolinks and escapes', () => {
    const nodes = parseInline(
      'Use `x|y` with **bold _em_** and [docs](a.md#b), see <https://x.dev> or https://y.dev. \\*no\\*',
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'text',
      'code',
      'text',
      'strong',
      'text',
      'link',
      'text',
      'link',
      'text',
      'link',
      'text',
    ]);
    expect(plainText(nodes)).toBe('Use x|y with bold em and docs, see https://x.dev or https://y.dev. *no*');
    const link = nodes[5] as Extract<Inline, { type: 'link' }>;
    expect(link.href).toBe('a.md#b');
  });

  it('keeps snake_case words and lone asterisks as text', () => {
    expect(parseInline('snake_case_name and 2 * 3')).toEqual([{ type: 'text', text: 'snake_case_name and 2 * 3' }]);
  });

  it('does not treat markup inside code spans as markup', () => {
    expect(parseInline('`**not bold** [x](y)`')).toEqual([{ type: 'code', text: '**not bold** [x](y)' }]);
  });

  it('turns <br/> into a line break and leaves other tags as text', () => {
    expect(parseInline('a<br/>b <script>x</script>').map((n) => n.type)).toEqual(['text', 'break', 'text']);
    expect(plainText(parseInline('<script>x</script>'))).toBe('<script>x</script>');
  });
});

describe('markdown block parsing', () => {
  it('gives headings GitHub-style unique anchors', () => {
    const blocks = parseMarkdown('# Title\n\n## Who uses it?\n\n## Who uses it?\n\n### `PUT` /v1/x — notes');
    expect(blocks.map((b) => (b.type === 'heading' ? b.id : null))).toEqual([
      'title',
      'who-uses-it',
      'who-uses-it-1',
      'put-v1x--notes',
    ]);
    expect(slugify('Record-level authorization')).toBe('record-level-authorization');
  });

  it('parses fenced code with its language, keeping content verbatim', () => {
    const code = only(parseMarkdown('```bash\npnpm check   # **not bold**\n```'), 'code');
    expect(code).toEqual({ type: 'code', lang: 'bash', text: 'pnpm check   # **not bold**' });
  });

  it('parses tables with alignment and escaped pipes in cells', () => {
    const table = only(
      parseMarkdown('| Path | Scope |\n| :--- | ---: |\n| `PUT /v1/quotas/{day\\|month}` | `billing:manage` |'),
      'table',
    );
    expect(table.align).toEqual(['left', 'right']);
    expect(table.rows).toHaveLength(1);
    expect(plainText(table.rows[0]![0]!)).toBe('PUT /v1/quotas/{day|month}');
  });

  it('parses nested lists, task items and code blocks inside items', () => {
    const list = only(
      parseMarkdown(
        '1. First step\n   continued here.\n2. Run:\n\n   ```bash\n   pnpm build\n   ```\n\n3. Done\n   - nested\n   - [x] task',
      ),
      'list',
    );
    expect(list.ordered).toBe(true);
    expect(list.items).toHaveLength(3);
    expect(plainText((list.items[0]!.blocks[0] as Extract<Block, { type: 'paragraph' }>).children)).toBe(
      'First step continued here.',
    );
    expect(list.items[1]!.blocks.map((b) => b.type)).toEqual(['paragraph', 'code']);
    const nested = list.items[2]!.blocks[1] as Extract<Block, { type: 'list' }>;
    expect(nested.type).toBe('list');
    expect(nested.items.map((i) => i.checked)).toEqual([null, true]);
  });

  it('recognises GitHub alerts and plain quotes', () => {
    const [alert, quote] = parseMarkdown('> [!WARNING]\n> Keep keys secret.\n\n> Just a quote');
    expect(alert).toMatchObject({ type: 'blockquote', alert: 'warning' });
    expect(quote).toMatchObject({ type: 'blockquote', alert: null });
  });

  it('parses <details> with a summary and drops layout-only HTML and comments', () => {
    const blocks = parseMarkdown(
      '<div align="center">\n\n# Title\n\n</div>\n\n<!-- hidden\nstill hidden -->\n\n<details>\n<summary>More</summary>\n\nInside **here**.\n\n</details>',
    );
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'details']);
    const details = blocks[1] as Extract<Block, { type: 'details' }>;
    expect(plainText(details.summary)).toBe('More');
    expect(details.blocks.map((b) => b.type)).toEqual(['paragraph']);
  });

  it('treats a lone --- as a rule', () => {
    expect(parseMarkdown('a\n\n---\n\nb').map((b) => b.type)).toEqual(['paragraph', 'hr', 'paragraph']);
  });
});
