import React from 'react';
import type { ComponentProps } from 'react';

export default function DocusaurusLinkStub({
  to,
  href,
  ...props
}: ComponentProps<'a'> & { to?: string }) {
  return <a href={to ?? href} {...props} />;
}
