import React from 'react';

import { formatEventDate, formatEventLocation } from '../../data/events';
import { CalendarIcon, LocationIcon } from './EventIcons';

import type { Event } from '../../data/events';

interface EventDateAndLocationProps {
  event: Event;
  itemClassName: string;
  iconClassName: string;
}

export default function EventDateAndLocation({
  event,
  itemClassName,
  iconClassName,
}: EventDateAndLocationProps) {
  return (
    <>
      <div className={itemClassName}>
        <CalendarIcon className={iconClassName} />
        <span>{formatEventDate(event.startDate, event.endDate)}</span>
      </div>
      <div className={itemClassName}>
        <LocationIcon className={iconClassName} />
        <span>{formatEventLocation(event.location)}</span>
      </div>
    </>
  );
}
