import React from 'react';

import Link from '@docusaurus/Link';
import clsx from 'clsx';

interface ProductCallToActionProps {
  styles: Readonly<Record<string, string>>;
  title: string;
  secondary: { to: string; label: string } | null;
  trust: React.ReactNode;
  children: React.ReactNode;
}

export function ProductCallToAction(props: ProductCallToActionProps) {
  const { styles, title, secondary, trust, children } = props;

  return (
    <section className={styles.finalCTA}>
      <div className="container">
        <h2 className={styles.finalCTATitle}>{title}</h2>
        <p className={styles.finalCTASubtitle}>{children}</p>
        <div className={styles.finalCTAButtons}>
          <Link className="button button--primary button--lg" to="/contact/">
            Request Demo
          </Link>
          {secondary && (
            <Link
              className={clsx('button button--secondary button--lg', styles.buttonSecondary)}
              to={secondary.to}
            >
              {secondary.label}
            </Link>
          )}
        </div>
        <div className={styles.finalCTATrust}>
          <p>{trust}</p>
        </div>
      </div>
    </section>
  );
}
