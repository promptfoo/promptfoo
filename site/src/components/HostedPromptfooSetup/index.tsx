import React, { useEffect, useRef, useState } from 'react';

import HomepageDialog from '../HomepageDialog';
import styles from './styles.module.css';

const request = `Could you enable hosted Promptfoo for our team?
API organization ID [org-…]
Project name and ID [name, proj_…]
ChatGPT workspace [name and ID, none, or please check]`;

export default function HostedPromptfooSetup({
  dialog,
}: {
  dialog: React.RefObject<HTMLDialogElement | null>;
}) {
  const message = useRef<HTMLTextAreaElement>(null);
  const [apiOnly, setApiOnly] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'manual'>('idle');

  useEffect(() => {
    if (copyState === 'copied') {
      const timer = window.setTimeout(() => setCopyState('idle'), 2600);
      return () => window.clearTimeout(timer);
    }
  }, [copyState]);

  async function copyRequest() {
    try {
      await navigator.clipboard.writeText(request);
      setCopyState('copied');
    } catch {
      message.current?.focus();
      message.current?.select();
      setCopyState('manual');
    }
  }

  return (
    <HomepageDialog
      dialog={dialog}
      category="Hosted access"
      title="OpenAI-hosted Promptfoo"
      onClose={() => setCopyState('idle')}
      actions={
        <>
          <a
            href="https://developers.openai.com/api/docs/guides/promptfoo-enterprise"
            target="_blank"
            rel="noopener noreferrer"
          >
            Full setup guide ↗
          </a>
          <a
            className="button button--primary"
            href="https://promptfoo.openai.com/"
            target="_blank"
            rel="noopener noreferrer"
          >
            Sign in ↗
          </a>
        </>
      }
    >
      <p>
        A qualifying enterprise API commitment includes the license. Ask your OpenAI account team to
        enable access. A ChatGPT subscription alone doesn’t qualify.
      </p>
      <div className={styles.request}>
        <h3>1. Ask your account team</h3>
        <button type="button" onClick={copyRequest} aria-live="polite">
          {copyState === 'copied' ? 'Copied ✓' : 'Copy request'}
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
        {copyState === 'manual'
          ? 'Copy the selected text, then fill in the details.'
          : 'Fill in the details after copying.'}{' '}
        Keep API keys out of your message.
      </p>
      <h3>2. After access is confirmed</h3>
      <div className={styles.options} role="group" aria-label="Organization setup">
        <button type="button" aria-pressed={!apiOnly} onClick={() => setApiOnly(false)}>
          Linked workspace
        </button>
        <button type="button" aria-pressed={apiOnly} onClick={() => setApiOnly(true)}>
          API only
        </button>
      </div>
      <p aria-live="polite">
        {apiOnly ? (
          'Confirm access for each organization and project pair, including the default project if you use it. You can skip the ChatGPT workspace setting.'
        ) : (
          <>
            A workspace owner turns on Promptfoo in the ChatGPT admin portal under{' '}
            <strong>Permissions → Workspace default</strong> and saves the change.
          </>
        )}
      </p>
      <h3>3. Set up project billing</h3>
      <p>
        A project owner or API organization admin enters a project key with Responses API write
        access in Promptfoo. Hosted attack generation and grading are billed at your project’s API
        rates.
      </p>
    </HomepageDialog>
  );
}
