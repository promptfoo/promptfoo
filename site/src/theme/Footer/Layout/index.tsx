import React from 'react';

import Link from '@docusaurus/Link';
import { ThemeClassNames } from '@docusaurus/theme-common';
import GitHubIcon from '@mui/icons-material/GitHub';
import DiscordIcon from '@site/src/components/DiscordIcon';
import Logo from '@theme/Logo';
import clsx from 'clsx';
import styles from '../styles.module.css';
import type { Props } from '@theme/Footer/Layout';

// Keep the current section and history entry. The hash still works before hydration.
function openCookieSettings(event: React.MouseEvent<HTMLAnchorElement>) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  if ('__pf_manage_cookies' in window && typeof window.__pf_manage_cookies === 'function') {
    event.preventDefault();
    window.__pf_manage_cookies();
  }
}

export default function FooterLayout({ links, copyright }: Props) {
  return (
    <footer className={clsx(ThemeClassNames.layout.footer.container, 'footer', styles.footer)}>
      <div className={styles.inner}>
        <div className={styles.identity}>
          <Logo className={styles.brand} aria-label="Promptfoo home" />
          <div className={styles.social}>
            <Link to="https://github.com/promptfoo/promptfoo#readme" aria-label="GitHub">
              <GitHubIcon fontSize="small" />
            </Link>
            <Link to="https://discord.gg/gHPS9jjfbs" aria-label="Discord">
              <DiscordIcon fontSize="small" />
            </Link>
          </div>
        </div>
        <nav aria-label="Footer">{links}</nav>
        <div className={styles.bottom}>
          {copyright}
          <nav className={styles.legal} aria-label="Legal">
            <Link to="/privacy/">Privacy</Link>
            <Link to="/terms-of-service/">Terms</Link>
            <a href="#manage-cookies" aria-haspopup="dialog" onClick={openCookieSettings}>
              Cookie settings
            </a>
          </nav>
        </div>
      </div>
    </footer>
  );
}
