import React from 'react';

import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { CalendarIcon, LocationIcon } from './EventIcons';

it.each([CalendarIcon, LocationIcon])(
  '%s inherits text color and accepts caller attributes on the SVG',
  (Icon) => {
    const { container, rerender } = render(<Icon className="event-detail" aria-hidden="true" />);
    const svg = container.firstElementChild;
    expect(svg).toBeInstanceOf(SVGSVGElement);
    expect(svg).toHaveAttribute('viewBox');
    expect(svg!.childElementCount).toBeGreaterThan(0);
    expect(svg).toHaveClass('event-detail');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('stroke', 'currentColor');
    expect(svg).toHaveAttribute('fill', 'none');
    rerender(<Icon />);
    expect(container.firstElementChild).not.toHaveAttribute('aria-hidden');
  },
);
