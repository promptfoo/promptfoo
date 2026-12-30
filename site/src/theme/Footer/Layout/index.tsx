import React from 'react';

import Link from '@docusaurus/Link';
import { ThemeClassNames } from '@docusaurus/theme-common';
import GitHubIcon from '@mui/icons-material/GitHub';
import DiscordIcon from '@site/src/components/DiscordIcon';
import Logo from '@theme/Logo';
import clsx from 'clsx';
import styles from './styles.module.css';
import type { Props } from '@theme/Footer/Layout';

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
            <a href="#manage-cookies">Cookie settings</a>
          </nav>
        </div>
      </div>
    </footer>
  );
}
