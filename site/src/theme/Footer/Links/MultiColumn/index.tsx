import React from 'react';

import { useWindowSize } from '@docusaurus/theme-common';
import LinkItem from '@theme/Footer/LinkItem';
import { ChevronDown } from 'lucide-react';
import styles from './styles.module.css';
import type { FooterColumnItem } from '@docusaurus/theme-common';
import type { Props } from '@theme/Footer/Links/MultiColumn';

function Group({ column, mobile }: { column: FooterColumnItem; mobile: boolean }) {
  const links = (
    <ul className="clean-list">
      {column.items.map((item) => (
        <li key={item.to ?? item.href}>
          <LinkItem item={item} />
        </li>
      ))}
    </ul>
  );

  if (mobile) {
    return (
      <details name="footer-navigation">
        <summary>
          {column.title}
          <ChevronDown size={18} aria-hidden="true" />
        </summary>
        {links}
      </details>
    );
  }

  return (
    <div>
      <h2>{column.title}</h2>
      {links}
    </div>
  );
}

export default function FooterLinksMultiColumn({ columns }: Props) {
  // Render the full link lists in static HTML, then enhance them on narrow screens.
  const mobile = useWindowSize({ desktopBreakpoint: 699 }) === 'mobile';

  return (
    <div className={styles.groups}>
      {columns.map((column) => (
        <Group key={column.title} column={column} mobile={mobile} />
      ))}
    </div>
  );
}
