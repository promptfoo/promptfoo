import React from 'react';

import Link from '@docusaurus/Link';
import { ThemeClassNames } from '@docusaurus/theme-common';
import GitHubIcon from '@mui/icons-material/GitHub';
import LinkedInIcon from '@mui/icons-material/LinkedIn';
import DiscordIcon from '@site/src/components/DiscordIcon';
import Logo from '@theme/Logo';
import clsx from 'clsx';
import { ArrowUpRight } from 'lucide-react';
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
            <Link to="https://www.linkedin.com/company/promptfoo/" aria-label="LinkedIn">
              <LinkedInIcon fontSize="small" />
            </Link>
          </div>
        </div>
        <div className={styles.badges}>
          <img loading="lazy" src="/img/badges/soc2.png" alt="SOC 2" width="52" height="52" />
          <img
            loading="lazy"
            src="/img/badges/iso27001.png"
            alt="ISO 27001 certified"
            width="48"
            height="52"
          />
        </div>
        <nav className={styles.navigation} aria-label="Footer">
          {links}
        </nav>
        <div className={styles.copyright}>{copyright}</div>
        <nav className={styles.utilities} aria-label="Account, status and legal">
          <Link to="https://promptfoo.app">
            Log in <ArrowUpRight size={14} aria-hidden="true" />
          </Link>
          <Link to="https://status.promptfoo.app/">
            Status <ArrowUpRight size={14} aria-hidden="true" />
          </Link>
          <Link to="https://trust.openai.com">
            Trust Center <ArrowUpRight size={14} aria-hidden="true" />
          </Link>
          <Link to="/privacy/">Privacy</Link>
          <Link to="/terms-of-service/">Terms</Link>
          <a href="#manage-cookies">Cookie Settings</a>
        </nav>
      </div>
    </footer>
  );
}
