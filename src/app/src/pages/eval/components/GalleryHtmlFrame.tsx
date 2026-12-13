import { useEffect, useMemo, useRef, useState } from 'react';

import { buildPreviewDocument } from './HtmlOutputPreview';

/** Keep the evaluation viewport while fitting the whole artifact into a card.
 * A small card must not accidentally evaluate a different responsive layout.
 */
export default function GalleryHtmlFrame({
  html,
  title,
  size,
  expanded,
}: {
  html: string;
  title: string;
  size?: string;
  expanded: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const dimensions = size?.match(/^(\d{2,5})x(\d{2,5})$/);
  const width = Math.min(4096, Math.max(100, Number(dimensions?.[1]) || 1280));
  const height = Math.min(4096, Math.max(100, Number(dimensions?.[2]) || 900));
  const scale = Math.min(bounds.width / width, bounds.height / height);
  const document = useMemo(() => buildPreviewDocument(html), [html]);
  useEffect(() => {
    if (!host.current) {
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      setBounds({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={host} className="relative h-full w-full overflow-hidden">
      <iframe
        title={`${title} — ${expanded ? 'expanded' : 'playing'}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={document}
        className="absolute left-1/2 top-1/2 origin-center border-0 bg-white"
        style={{ width, height, transform: `translate(-50%, -50%) scale(${scale})` }}
        data-testid={expanded ? 'gallery-expanded-html' : 'gallery-live-html'}
      />
    </div>
  );
}
