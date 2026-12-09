import { useMemo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import { useClient } from '../../ipc/client';
import { useUiStore } from '../../state/ui-store';
import styles from './chat.module.css';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

function htmlToText(node: MdNode): void {
  if (!node.children) return;
  node.children = node.children.map((child): MdNode => {
    if (child.type !== 'html') return child;
    const text: MdNode = { type: 'text', value: child.value ?? '' };
    // A block-level html node sits directly under the root; keep it a block.
    return node.type === 'root' ? { type: 'paragraph', children: [text] } : text;
  });
  node.children.forEach(htmlToText);
}

/**
 * Turns raw HTML in the markdown into literal text, so model output such as `<b>x</b>` is shown
 * as typed instead of being dropped or interpreted.
 */
function remarkHtmlAsText() {
  return (tree: MdNode): void => {
    htmlToText(tree);
  };
}

const REMARK_PLUGINS = [remarkHtmlAsText];
const REHYPE_PLUGINS = [rehypeSanitize];

/** Model text is untrusted: no raw HTML, no images, and links never navigate on their own. */
export function SafeMarkdown({ text }: { text: string }): ReactNode {
  const client = useClient();
  const pushNotice = useUiStore((state) => state.pushNotice);

  const components = useMemo<Components>(() => {
    const openExternal = (url: string): void => {
      const failed = (): void => {
        pushNotice('That link could not be opened.');
      };
      client
        .shellOpenExternal({ url })
        .then((result) => {
          if (!result.ok) failed();
        })
        .catch(failed);
    };
    return {
      // Remote images are never fetched.
      img: () => null,
      // A real <a href> could navigate the app window; a button opens the allowlisted URL on click only.
      a: ({ href, children }) =>
        href ? (
          <button
            type="button"
            className={styles.link}
            title={href}
            onClick={() => {
              openExternal(href);
            }}
          >
            {children}
          </button>
        ) : (
          <>{children}</>
        ),
    };
  }, [client, pushNotice]);

  return (
    <div className={styles.markdown}>
      <Markdown
        skipHtml
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
      >
        {text}
      </Markdown>
    </div>
  );
}
