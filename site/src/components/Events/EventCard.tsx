import React from 'react';

import Link from '@docusaurus/Link';
import { formatEventDate, formatEventLocation } from '../../data/events';
import styles from './EventCard.module.css';
import { CardIcon } from './EventIcons';

import type { Event } from '../../data/events';

export default function EventCard({ event }: { event: Event }): React.ReactElement {
  // All events are linkable - either to their custom page or the events listing with hash
  const eventUrl = event.customPageUrl || `/events#${event.id}`;

  const CardContent = () => (
    <>
      {/* Image */}
      <div className={styles.imageContainer}>
        {event.cardImage ? (
          <img src={event.cardImage} alt={event.name} className={styles.image} loading="lazy" />
        ) : (
          <div className={styles.placeholderImage}>
            <span className={styles.placeholderIcon}>
              {event.type === 'conference' ? '🎪' : event.type === 'party' ? '🎉' : '📅'}
            </span>
          </div>
        )}
        <span className={`${styles.badge} ${styles[event.status]}`}>
          {event.status === 'upcoming' ? 'Upcoming' : 'Past'}
        </span>
      </div>

      {/* Content */}
      <div className={styles.content}>
        <h3 className={styles.name}>{event.shortName}</h3>

        <div className={styles.meta}>
          <div className={styles.metaItem}>
            <CardIcon name="calendar" className={styles.icon} />
            <span>{formatEventDate(event.startDate, event.endDate)}</span>
          </div>

          <div className={styles.metaItem}>
            <CardIcon name="location" className={styles.icon} />
            <span>{formatEventLocation(event.location)}</span>
          </div>
        </div>

        <p className={styles.description}>{event.description}</p>

        <span className={styles.cta}>
          View event
          <CardIcon name="next" className={styles.ctaIcon} />
        </span>
      </div>
    </>
  );

  return (
    <Link to={eventUrl} className={styles.card}>
      <CardContent />
    </Link>
  );
}
