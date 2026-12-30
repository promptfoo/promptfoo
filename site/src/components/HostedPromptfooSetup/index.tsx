import React, { useRef, useState } from 'react';

import HomepageDialog from '../HomepageDialog';
import styles from './styles.module.css';

const request = `Please enable OpenAI-hosted Promptfoo for our project.
API organization ID [org-…]
Project name and ID [name, proj_…]
Linked ChatGPT workspace [name and ID, if any]`;

export default function HostedPromptfooSetup({
  dialog,
}: {
  dialog: React.RefObject<HTMLDialogElement | null>;
}) {
  const message = useRef<HTMLTextAreaElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'manual'>('idle');

  const attempt = useRef(0);

  async function copyRequest() {
    const current = ++attempt.current;
    let copied = false;
    try {
      await navigator.clipboard.writeText(request);
      copied = true;
    } catch {
      /* The Clipboard API may be unavailable or blocked. */
    }
    if (current !== attempt.current || !dialog.current?.open) {
      return;
    }
    if (!copied) {
      message.current?.focus();
      message.current?.select();
    }
    setCopyState(copied ? 'copied' : 'manual');
  }

  return (
    <HomepageDialog
      dialog={dialog}
      title="OpenAI-hosted Promptfoo"
      onClose={() => {
        attempt.current++;
        setCopyState('idle');
      }}
      actions={
        <>
          <a
            href="https://developers.openai.com/api/docs/guides/promptfoo-enterprise"
            target="_blank"
            rel="noopener noreferrer"
          >
            Setup guide
          </a>
          <a
            className="button button--primary"
            href="https://promptfoo.openai.com/"
            target="_blank"
            rel="noopener noreferrer"
          >
            Sign in with OpenAI
          </a>
        </>
      }
    >
      <p>
        Qualifying OpenAI enterprise API agreements include a Promptfoo license. A ChatGPT
        subscription alone doesn’t qualify.
      </p>
      <p>
        Ask your OpenAI account team to enable Promptfoo for your project. If you don’t have an
        account team,{' '}
        <a href="https://openai.com/contact-sales/" target="_blank" rel="noopener noreferrer">
          contact OpenAI Sales
        </a>
        .
      </p>
      <div className={styles.request}>
        <h3>Access request</h3>
        <button type="button" onClick={copyRequest}>
          Copy request
        </button>
      </div>
      <textarea
        className={styles.message}
        ref={message}
        aria-label="Request for your OpenAI account team"
        readOnly
        value={request}
        rows={4}
      />
      <p className={styles.hint} role="status">
        {copyState === 'copied' && 'Request copied. '}
        {copyState === 'manual'
          ? 'Copy the selected text and fill in the brackets.'
          : 'Fill in the brackets before sending.'}{' '}
        Keep API keys out of your message.
      </p>
      <p>
        OpenAI bills attack generation and grading at your API rates. Calls to your app and other
        graders may cost extra.
      </p>
    </HomepageDialog>
  );
}
