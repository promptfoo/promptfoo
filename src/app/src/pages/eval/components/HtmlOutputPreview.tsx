import { useMemo, useState } from 'react';

import { Button } from '@app/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@app/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@app/components/ui/tabs';
import { Maximize2, RotateCcw } from 'lucide-react';

interface HtmlPreview {
  html: string;
  title: string;
}

interface VideoPreview {
  src: string;
  type?: string;
  poster?: string;
}

// Explicit metadata opts a result into executable page preview. Ordinary output
// text, Markdown and code blocks remain inert.
export function readHtmlPreview(value: unknown): HtmlPreview | undefined {
  if (!value || typeof value !== 'object' || !('html' in value)) {
    return undefined;
  }
  if (typeof value.html !== 'string' || !value.html.trim() || value.html.length > 2 * 1024 * 1024) {
    return undefined;
  }
  return {
    html: value.html,
    title: 'title' in value && typeof value.title === 'string' ? value.title : 'HTML page',
  };
}

const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function buildPreviewDocument(html: string): string {
  // Put the policy before any submitted markup, including scripts before <head>.
  // A separate opaque-origin sandbox is the boundary protecting the viewer.
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta name="referrer" content="no-referrer">${html}`;
}

function PreviewFrame({
  document,
  title,
  expanded = false,
}: {
  document: string;
  title: string;
  expanded?: boolean;
}) {
  return (
    <iframe
      title={expanded ? `${title} — expanded` : title}
      srcDoc={document}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className={
        expanded ? 'h-full min-h-0 w-full border-0 bg-white' : 'h-[440px] w-full border-0 bg-white'
      }
      data-testid={expanded ? 'html-preview-expanded' : 'html-preview-frame'}
    />
  );
}

export default function HtmlOutputPreview({
  preview,
  video,
}: {
  preview: HtmlPreview;
  video?: VideoPreview | null;
}) {
  const [revision, setRevision] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const document = useMemo(() => buildPreviewDocument(preview.html), [preview.html]);

  return (
    <section
      className="min-w-0 overflow-hidden rounded-md border border-border"
      aria-label="HTML artifact"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2">
        <span className="min-w-0 truncate text-sm font-medium">{preview.title}</span>
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => setRevision((value) => value + 1)}>
            <RotateCcw className="mr-1 size-4" />
            Restart
          </Button>
          <Button size="sm" variant="outline" onClick={() => setExpanded(true)}>
            <Maximize2 className="mr-1 size-4" />
            Expand
          </Button>
        </div>
      </div>
      <Tabs defaultValue="page" className="min-w-0">
        <TabsList variant="line" aria-label="Artifact view">
          <TabsTrigger value="page">Page</TabsTrigger>
          {video && <TabsTrigger value="video">Recording</TabsTrigger>}
          <TabsTrigger value="source">Source</TabsTrigger>
        </TabsList>
        <TabsContent value="page" className="mt-0">
          <PreviewFrame key={revision} document={document} title={preview.title} />
        </TabsContent>
        {video && (
          <TabsContent value="video" className="mt-0">
            <video
              controls
              poster={video.poster}
              className="max-h-[440px] w-full"
              data-testid="video-player"
            >
              <source src={video.src} type={video.type || 'video/mp4'} />
            </video>
          </TabsContent>
        )}
        <TabsContent value="source" className="mt-0">
          <pre className="max-h-[440px] overflow-auto whitespace-pre-wrap break-words bg-muted/30 p-3 text-xs">
            <code>{preview.html}</code>
          </pre>
        </TabsContent>
      </Tabs>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex h-[92vh] max-h-[92vh] w-[95vw] max-w-[95vw] flex-col p-4">
          <DialogHeader className="pr-8">
            <DialogTitle>{preview.title}</DialogTitle>
          </DialogHeader>
          <PreviewFrame key={revision} document={document} title={preview.title} expanded />
        </DialogContent>
      </Dialog>
    </section>
  );
}
