import React, { useEffect, useRef, useState } from 'react';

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
        Eligible enterprise API customers can request access through their OpenAI account team. A
        qualifying API commitment includes the license. A ChatGPT subscription alone doesn’t
        qualify.
      </p>
      <div className={styles.request}>
        <h3>1. Request access</h3>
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
          : 'Fill in the details for each project and send to your account team.'}{' '}
        Keep API keys out of your message.
      </p>
      <h3>2. Once approved, check your settings</h3>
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
          'Confirm access for each organization and project pair, including the default project if you use it. Skip the ChatGPT workspace setting.'
        ) : (
          <>
            Ask a workspace owner to enable Promptfoo under{' '}
            <strong>Permissions → Workspace default</strong> in the ChatGPT admin portal and save.
            This applies to the whole workspace.
          </>
        )}
      </p>
      <h3>3. Set up project billing</h3>
      <p>
        A project owner or API organization admin signs in and saves a key from the selected project
        with Responses API write access. OpenAI bills hosted attack generation and grading at your
        API rates. Calls to your target or other graders may cost extra.
      </p>
    </HomepageDialog>
  );
}
