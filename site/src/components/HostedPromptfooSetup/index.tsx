import React, { useRef, useState } from 'react';

import Link from '@docusaurus/Link';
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
      category="Hosted access"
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
        Eligible enterprise API customers can request access through their OpenAI account team. A
        qualifying API commitment includes the Promptfoo license. A ChatGPT subscription alone
        doesn’t qualify.
      </p>
      <p>
        No account team? <Link to="/contact/">Contact us about a demo</Link>.
      </p>
      <div className={styles.request}>
        <h3>1. Request access</h3>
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
          ? 'Copy the selected text, then replace the bracketed details.'
          : 'Replace the bracketed details for each project, then send the request to your account team.'}{' '}
        Keep API keys out of your message.
      </p>
      <h3>2. Once approved, check your settings</h3>
      <p>
        <strong>Linked workspace.</strong> Ask a workspace owner to enable Promptfoo under{' '}
        <strong>Permissions → Workspace default</strong> in ChatGPT and save. This applies to the
        whole workspace.
      </p>
      <p>
        <strong>API only.</strong> Confirm access for each organization and project pair, including
        the default project if you use it.
      </p>
      <h3>3. Set up project billing</h3>
      <p>
        Sign in as a project owner or API organization admin and save an API key from the selected
        project. The key needs write access to the Responses API. OpenAI bills hosted attack
        generation and grading at your API rates. Calls to your target or other graders may cost
        extra.
      </p>
    </HomepageDialog>
  );
}
