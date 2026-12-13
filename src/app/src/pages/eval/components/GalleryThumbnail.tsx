import { useEffect, useRef, useState } from 'react';

import { ImageOff } from 'lucide-react';

/** Draw one decoded frame to a canvas: even GIF/APNG/SVG inputs stay still.
 * Videos without a supplied poster are decoded once, never played.
 */
export default function GalleryThumbnail({
  src,
  video,
  title,
}: {
  src?: string;
  video?: string;
  title: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setLoaded(false);
    setFailed(false);
    const canvas = canvasRef.current;
    if (!canvas || (!src && !video)) {
      return;
    }
    let cancelled = false;
    const draw = (source: CanvasImageSource, width: number, height: number) => {
      if (cancelled || !width || !height) {
        return;
      }
      const scale = Math.min(1, 960 / width);
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext('2d');
      if (context) {
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        setLoaded(true);
      }
    };
    if (src) {
      const image = new Image();
      image.onload = () => draw(image, image.naturalWidth, image.naturalHeight);
      image.onerror = () => {
        if (!cancelled) {
          setFailed(true);
        }
      };
      image.src = src;
      return () => {
        cancelled = true;
        image.onload = null;
        image.onerror = null;
        image.src = '';
      };
    }
    const media = document.createElement('video');
    media.muted = true;
    media.preload = 'auto';
    media.onloadeddata = () => draw(media, media.videoWidth, media.videoHeight);
    media.onerror = () => {
      if (!cancelled) {
        setFailed(true);
      }
    };
    media.src = video!;
    return () => {
      cancelled = true;
      media.onloadeddata = null;
      media.onerror = null;
      media.removeAttribute('src');
      media.load();
    };
  }, [src, video]);

  return (
    <>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={title}
        className={loaded ? 'h-full w-full object-contain' : 'hidden'}
      />
      {!loaded && (
        <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
          <ImageOff className="size-6" />
          <span className="text-sm">
            {!failed && (src || video) ? 'Loading preview…' : 'No static preview'}
          </span>
        </div>
      )}
    </>
  );
}
