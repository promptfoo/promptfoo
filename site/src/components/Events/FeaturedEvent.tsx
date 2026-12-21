import React from 'react';

import Link from '@docusaurus/Link';
import { formatEventDate, formatEventLocation } from '../../data/events';
import { CardIcon } from './EventIcons';
import styles from './FeaturedEvent.module.css';

import type { Event } from '../../data/events';

export default function FeaturedEvent({ event }: { event: Event }): React.ReactElement {
  const hasExistingPage = Boolean(event.customPageUrl);
  const eventUrl = event.customPageUrl || `/events/${event.slug}`;

  return (
    <section className={styles.featured}>
      <div className={styles.container}>
        <div className={styles.content}>
          <span className={styles.badge}>Upcoming Event</span>

          <h2 className={styles.title}>{event.name}</h2>

          <div className={styles.meta}>
            <div className={styles.metaItem}>
              <CardIcon name="calendar" className={styles.icon} />
              <span>{formatEventDate(event.startDate, event.endDate)}</span>
            </div>

            <div className={styles.metaItem}>
              <CardIcon name="location" className={styles.icon} />
              <span>{formatEventLocation(event.location)}</span>
            </div>

            {event.booth && (
              <div className={styles.metaItem}>
                <CardIcon name="building" className={styles.icon} />
                <span>{event.booth}</span>
              </div>
            )}
          </div>

          <p className={styles.description}>{event.fullDescription || event.description}</p>

          <div className={styles.buttons}>
            {hasExistingPage ? (
              <Link to={eventUrl} className={styles.primaryButton}>
                View event details
                <CardIcon name="next" className={styles.buttonIcon} />
              </Link>
            ) : event.registrationUrl ? (
              <a
                href={event.registrationUrl}
                className={styles.primaryButton}
                target="_blank"
                rel="noopener noreferrer"
              >
                Register now
                <CardIcon name="next" className={styles.buttonIcon} />
              </a>
            ) : event.meetingUrl ? (
              <a
                href={event.meetingUrl}
                className={styles.primaryButton}
                target="_blank"
                rel="noopener noreferrer"
              >
                Book a meeting
                <CardIcon name="next" className={styles.buttonIcon} />
              </a>
            ) : (
              <Link to="/contact" className={styles.primaryButton}>
                Get in touch
                <CardIcon name="next" className={styles.buttonIcon} />
              </Link>
            )}
          </div>
        </div>

        <div className={styles.imageWrapper}>
          <div className={styles.imageContainer}>
            {event.heroImage ? (
              <img src={event.heroImage} alt={event.name} className={styles.image} />
            ) : (
              <div className={styles.placeholderImage}>
                <span className={styles.placeholderIcon}>
                  {event.type === 'conference' ? '🎪' : event.type === 'party' ? '🎉' : '📅'}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
