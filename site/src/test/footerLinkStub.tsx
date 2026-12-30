import React from 'react';

import Link from './docusaurusLinkStub';
import type { Props as LinkItemProps } from '@theme/Footer/LinkItem';
import type { Props as LogoProps } from '@theme/Logo';

export default function FooterLinkStub(props: LinkItemProps | LogoProps) {
  if ('item' in props) {
    const { href, to, label } = props.item;
    return (
      <Link href={href} to={to}>
        {label}
      </Link>
    );
  }
  return (
    <Link to="/" {...props}>
      promptfoo
    </Link>
  );
}
