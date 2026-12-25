import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';
import { type ResolvedLink } from '../lib/docs';
import { type AlertKind, type Block, type Inline } from '../lib/markdown';
import { Icon, type IconName } from './Icon';
import { CodeBlock } from './primitives';

// Renders parsed Markdown as React elements. Text is always rendered as text: no HTML from a
// document reaches the DOM (ADR 0019). Links go through `resolve`, which keeps unsafe schemes
// out and turns links between docs into console routes.

export interface MarkdownProps {
  readonly blocks: readonly Block[];
  readonly resolve: (href: string) => ResolvedLink;
  readonly docHref: (path: string, section: string | null) => string;
}

const ALERTS: Record<AlertKind, { label: string; tone: string; icon: IconName }> = {
  note: { label: 'Note', tone: 'info', icon: 'info' },
  tip: { label: 'Tip', tone: 'accent', icon: 'sparkles' },
  important: { label: 'Important', tone: 'accent', icon: 'info' },
  warning: { label: 'Warning', tone: 'warn', icon: 'alert' },
  caution: { label: 'Caution', tone: 'bad', icon: 'alert' },
};

export function Markdown({ blocks, resolve, docHref }: MarkdownProps) {
  const ctx = { resolve, docHref };
  return <div className="md">{renderBlocks(blocks, ctx)}</div>;
}

type Ctx = Pick<MarkdownProps, 'resolve' | 'docHref'>;

function renderBlocks(blocks: readonly Block[], ctx: Ctx): ReactNode {
  return blocks.map((block, i) => <Fragment key={i}>{renderBlock(block, ctx)}</Fragment>);
}

function renderBlock(block: Block, ctx: Ctx): ReactNode {
  switch (block.type) {
    case 'heading': {
      const Tag = `h${Math.min(block.level + 1, 6)}` as 'h2';
      return (
        <Tag id={`md-${block.id}`} className={`md-h md-h${block.level}`}>
          {renderInlines(block.children, ctx)}
          {block.level > 1 && (
            <Link className="md-anchor" to={ctx.docHref('', block.id)} aria-label="Link to this section">
              #
            </Link>
          )}
        </Tag>
      );
    }
    case 'paragraph':
      return <p>{renderInlines(block.children, ctx)}</p>;
    case 'code':
      if (block.lang === 'mermaid') {
        return (
          <figure className="md-diagram">
            <figcaption>
              <Icon name="layers" size={14} /> Diagram (Mermaid source; GitHub renders it as a picture)
            </figcaption>
            <CodeBlock>{block.text}</CodeBlock>
          </figure>
        );
      }
      return (
        <div className="md-code">
          <CodeBlock>{block.text}</CodeBlock>
        </div>
      );
    case 'list': {
      const items = block.items.map((item, i) => (
        <li key={i} className={item.checked === null ? undefined : 'md-task'}>
          {item.checked !== null && <input type="checkbox" checked={item.checked} disabled readOnly />}
          {item.blocks.length === 1 && item.blocks[0]?.type === 'paragraph'
            ? renderInlines(item.blocks[0].children, ctx)
            : renderBlocks(item.blocks, ctx)}
        </li>
      ));
      return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case 'blockquote': {
      if (block.alert === null) return <blockquote>{renderBlocks(block.blocks, ctx)}</blockquote>;
      const alert = ALERTS[block.alert];
      return (
        <div className={`callout ${alert.tone} md-alert`} role="note">
          <Icon name={alert.icon} />
          <div className="grow">
            <strong className="md-alert-title">{alert.label}</strong>
            {renderBlocks(block.blocks, ctx)}
          </div>
        </div>
      );
    }
    case 'table':
      return (
        <div className="table-wrap md-table">
          <table className="table">
            <thead>
              <tr>
                {block.head.map((cell, c) => (
                  <th key={c} style={{ textAlign: block.align[c] ?? 'left' }}>
                    {renderInlines(cell, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c} style={{ textAlign: block.align[c] ?? 'left' }}>
                      {renderInlines(cell, ctx)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'details':
      return (
        <details className="md-details">
          <summary>{renderInlines(block.summary, ctx)}</summary>
          {renderBlocks(block.blocks, ctx)}
        </details>
      );
    case 'hr':
      return <hr />;
  }
}

function renderInlines(inlines: readonly Inline[], ctx: Ctx): ReactNode {
  return inlines.map((node, i) => <Fragment key={i}>{renderInline(node, ctx)}</Fragment>);
}

function renderInline(node: Inline, ctx: Ctx): ReactNode {
  switch (node.type) {
    case 'text':
      return node.text;
    case 'code':
      return <code>{node.text}</code>;
    case 'strong':
      return <strong>{renderInlines(node.children, ctx)}</strong>;
    case 'em':
      return <em>{renderInlines(node.children, ctx)}</em>;
    case 'del':
      return <del>{renderInlines(node.children, ctx)}</del>;
    case 'break':
      return <br />;
    case 'image':
      // Images are not bundled; show the description rather than fetching anything.
      return <span className="muted">[{node.alt || 'image'}]</span>;
    case 'link': {
      const target = ctx.resolve(node.href);
      const children = renderInlines(node.children, ctx);
      switch (target.kind) {
        case 'doc':
          return <Link to={ctx.docHref(target.path, target.section)}>{children}</Link>;
        case 'external':
          return (
            <a href={target.href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          );
        case 'file':
          return (
            <span className="md-file" title={`Repository file: ${target.path}`}>
              {children}
            </span>
          );
        case 'none':
          return children;
      }
    }
  }
}
