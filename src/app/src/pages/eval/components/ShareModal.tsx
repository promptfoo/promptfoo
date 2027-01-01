import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { Button } from '@app/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@app/components/ui/dialog';
import { Input } from '@app/components/ui/input';
import { Spinner } from '@app/components/ui/spinner';
import { callApi } from '@app/utils/api';
import { Check, Copy } from 'lucide-react';
import logger from '../../../../../logger';

interface ShareModalProps {
  open: boolean;
  onClose: () => void;
  evalId: string;
  onShare: (id: string) => Promise<string>;
}

function ShareModal(props: ShareModalProps) {
  return props.open ? <ShareDialog key={props.evalId} {...props} /> : null;
}

const ShareDialog = ({ open, onClose, evalId, onShare }: ShareModalProps) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [showNeedsSignup, setShowNeedsSignup] = useState(false);
  const [shareUrl, setShareUrl] = useState<string>('');
  const [error, setError] = useState<string | null>(evalId ? null : 'Missing evaluation ID');

  const generateShareUrl = useEffectEvent((id: string) => onShare(id));

  useEffect(() => {
    if (!evalId) {
      return;
    }
    let active = true;
    const handleShare = async () => {
      let message = 'Failed to check share domain';
      try {
        const response = await callApi(
          `/results/share/check-domain?id=${encodeURIComponent(evalId)}`,
        );
        const data = (await response.json()) as {
          domain: string;
          isCloudEnabled: boolean;
          error?: string;
        };

        if (!active) {
          return;
        }
        if (!response.ok) {
          setError(data.error || message);
          return;
        }
        const base = data.domain.includes('://') ? data.domain : `https://${data.domain}`;
        const hostname = new URL(base).hostname.replace(/\.$/, '');
        if (
          !data.isCloudEnabled &&
          (hostname === 'promptfoo.app' || hostname.endsWith('.promptfoo.app'))
        ) {
          setShowNeedsSignup(true);
          return;
        }

        message = 'Failed to generate share URL';
        const url = await generateShareUrl(evalId);
        if (active) {
          if (typeof url === 'string' && url.trim()) {
            setShareUrl(url);
          } else {
            setError(message);
          }
        }
      } catch (error) {
        if (active) {
          logger.error(message, { error, evalId });
          setError(message);
        }
      }
    };

    void handleShare();
    return () => {
      active = false;
    };
  }, [evalId]);

  const handleCopyClick = () => {
    if (inputRef.current) {
      inputRef.current.select();
      setCopied(document.execCommand?.('copy') === true);
    }
  };

  if (error) {
    return (
      <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Error</DialogTitle>
          </DialogHeader>
          <DialogDescription className="text-destructive">{error}</DialogDescription>
          <DialogFooter>
            <Button onClick={onClose} variant="outline">
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="max-w-[660px]">
        {showNeedsSignup ? (
          <>
            <DialogHeader>
              <DialogTitle>Share Evaluation</DialogTitle>
            </DialogHeader>
            <DialogDescription className="py-4">
              You need to be logged in to your Promptfoo cloud account to share your evaluation.
              <br />
              <br />
              Sign up for free or login to your existing account at{' '}
              <a
                href="https://promptfoo.app"
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline"
              >
                https://www.promptfoo.app
              </a>
            </DialogDescription>
            <DialogFooter>
              <Button onClick={onClose} variant="outline">
                Close
              </Button>
              <Button
                onClick={() =>
                  window.open('https://www.promptfoo.app', '_blank', 'noopener,noreferrer')
                }
              >
                Take me there
              </Button>
            </DialogFooter>
          </>
        ) : shareUrl ? (
          <>
            <DialogHeader>
              <DialogTitle>Your eval is ready to share</DialogTitle>
            </DialogHeader>
            <div className="py-4 space-y-3">
              <div className="flex items-center gap-2">
                <Input ref={inputRef} value={shareUrl} readOnly className="flex-1" />
                <button
                  type="button"
                  onClick={handleCopyClick}
                  className="p-2 rounded hover:bg-muted transition-colors"
                  aria-label="Copy share URL"
                >
                  {copied ? <Check className="size-5" /> : <Copy className="size-5" />}
                </button>
              </div>
              <p className="text-xs text-muted-foreground">
                This URL is accessible to users with access to your organization.
              </p>
            </div>
            <DialogFooter>
              <Button onClick={onClose} variant="outline">
                Close
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Share Evaluation</DialogTitle>
            </DialogHeader>
            <div className="flex items-center gap-3 py-4">
              <Spinner size="sm" />
              <p className="text-muted-foreground">Generating share link...</p>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default ShareModal;
