import React from 'react';

import LinkItem from '@theme/Footer/LinkItem';
import styles from '../../styles.module.css';
import type { Props } from '@theme/Footer/Links/MultiColumn';

export default function FooterLinksMultiColumn({ columns }: Props) {
  return (
    <div className={styles.groups}>
      {columns.map((column) => (
        <div key={column.title}>
          <h2>{column.title}</h2>
          <ul className="clean-list">
            {column.items.map((item) => (
              <li key={item.to ?? item.href}>
                <LinkItem item={item} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
