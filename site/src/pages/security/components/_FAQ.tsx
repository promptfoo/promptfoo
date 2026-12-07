import React from 'react';

import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import dedent from 'dedent';
import styles from '../styles.module.css';

const faqs = [
  {
    question: `What's the difference between Promptfoo Open Source and Promptfoo Enterprise?`,
    answer: dedent`
      The open-source CLI supports configured evals, red team tests, custom integrations, and scheduled CI runs. Enterprise adds hosted or self-managed team features such as collaboration, SSO, access controls, and support under the applicable plan.
    `,
  },
  {
    question: `How does Promptfoo differ from other LLM security tools?`,
    answer: dedent`
      Promptfoo combines configurable test cases, risk plugins, strategies, providers, and graders. It can test an application endpoint or a model directly. The integration, attack budget, and evidence available depend on how you configure the target.
    `,
  },
  {
    question: 'What types of LLM vulnerabilities can Promptfoo detect?',
    answer: dedent`
      Selected cases can probe prompt injection, jailbreaks, sensitive-data disclosure, harmful responses, and other configured risks. A response grade alone does not establish that an unauthorized tool call, network request, or data transfer occurred.
    `,
  },
  {
    question: 'How does Promptfoo integrate with existing development workflows?',
    answer: dedent`
      Run trusted, bounded evals from a CI job, pull request workflow, or schedule. Review provider and grader destinations, recorded results, and any Cloud sharing separately.
    `,
  },
  {
    question: 'What deployment options are available for Promptfoo?',
    answer: dedent`
      Cloud and self-managed deployment options are available. Self-hosting the runner does not isolate data sent to configured targets, generators, graders, or hosted plugins. Review each destination and retention setting.
    `,
  },
];

function convertMarkdownToHtml(text: string): string {
  return text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>').replace(/\n/g, '<br />');
}

export default function FAQ(): React.ReactElement {
  return (
    <section className={`${styles.section} ${styles.faqSection}`}>
      <div className={styles.container}>
        <h2 className={styles.sectionTitle}>Frequently Asked Questions</h2>
        <div className={styles.faqList}>
          {faqs.map((faq, index) => (
            <details key={index} className={styles.faqItem}>
              <summary className={styles.faqQuestion}>
                {faq.question}
                <ExpandMoreIcon className={styles.faqIcon} />
              </summary>
              <div
                className={styles.faqAnswer}
                dangerouslySetInnerHTML={{ __html: convertMarkdownToHtml(faq.answer) }}
              />
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
