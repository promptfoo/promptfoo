import React, { useState } from 'react';

import { AnimatePresence, motion } from 'motion/react';
import styles from './A2ACollaborationDemo.module.css';

interface Message {
  id: string;
  from: 'client' | 'remote';
  type: 'request' | 'ack' | 'context' | 'response' | 'status';
  content: string;
  timestamp: string;
  metadata?: { contextType?: string; statusType?: 'info' | 'success' | 'warning'; ackId?: string };
}

interface CollaborationScenario {
  name: string;
  description: string;
  messages: Message[];
  delayBetweenMessages: number;
}

type MessageLine = [
  from: Message['from'],
  type: Message['type'],
  content: string,
  metadata?: Message['metadata'],
];

// The sample transcripts start on the minute, with one message per second.
function transcript(start: string, lines: MessageLine[]): Message[] {
  return lines.map(([from, type, content, metadata], index) => {
    const id = `msg${index + 1}`;
    const timestamp = `${start}:${String(index).padStart(2, '0')}`;
    const message = { id, from, type, content, timestamp };
    return metadata ? { ...message, metadata } : message;
  });
}

const scenarios: Record<string, CollaborationScenario> = {
  'data-analysis': {
    name: 'Data Analysis Pipeline',
    description:
      'A client agent requests complex data analysis from a specialized analytics agent, demonstrating asynchronous processing and context sharing.',
    delayBetweenMessages: 2000,
    messages: transcript('10:00', [
      ['client', 'request', 'Requesting analysis of Q3 sales data'],
      ['remote', 'ack', 'Request received, initiating analysis pipeline', { ackId: 'msg1' }],
      [
        'remote',
        'context',
        'Loading historical sales patterns for comparison',
        { contextType: 'data-context' },
      ],
      [
        'remote',
        'status',
        'Analysis 25% complete: Data validation finished',
        { statusType: 'info' },
      ],
      [
        'remote',
        'status',
        'Analysis 50% complete: Trend detection in progress',
        { statusType: 'info' },
      ],
      [
        'remote',
        'context',
        'Detected seasonal pattern, adjusting analysis parameters',
        { contextType: 'analysis-context' },
      ],
      ['remote', 'status', 'Analysis 75% complete: Generating insights', { statusType: 'info' }],
      [
        'remote',
        'response',
        'Analysis complete: 15% YoY growth, 3 anomalies detected, 5 actionable recommendations generated',
      ],
      ['client', 'ack', 'Results received and processed', { ackId: 'msg8' }],
    ]),
  },
  'content-generation': {
    name: 'Content Generation',
    description:
      'A client agent collaborates with a creative agent to generate and refine content, showing iterative feedback and context preservation.',
    delayBetweenMessages: 2000,
    messages: transcript('11:00', [
      ['client', 'request', 'Generate product description for eco-friendly water bottle'],
      ['remote', 'ack', 'Request received, starting content generation', { ackId: 'msg1' }],
      [
        'remote',
        'context',
        'Analyzing target audience preferences and market trends',
        { contextType: 'market-research' },
      ],
      ['remote', 'status', 'Draft 1 ready for review', { statusType: 'info' }],
      [
        'client',
        'context',
        'Please emphasize sustainability features',
        { contextType: 'feedback' },
      ],
      ['remote', 'status', 'Refining content with sustainability focus', { statusType: 'info' }],
      [
        'remote',
        'response',
        'Final content ready: Highlights recycled materials, carbon-neutral manufacturing, and lifetime warranty',
      ],
      ['client', 'ack', 'Content approved for publication', { ackId: 'msg7' }],
    ]),
  },
};

export default function A2ACollaborationDemo() {
  const [selectedScenario, setSelectedScenario] = useState<string>('data-analysis');
  const [displayedMessages, setDisplayedMessages] = useState<Message[]>([]);
  const [isPlaying, setIsPlaying] = useState(false);

  const playScenario = async (scenarioKey: string) => {
    if (isPlaying) {
      return;
    }

    setIsPlaying(true);
    setDisplayedMessages([]);
    const scenario = scenarios[scenarioKey];

    for (const message of scenario.messages) {
      await new Promise((resolve) => setTimeout(resolve, scenario.delayBetweenMessages));
      setDisplayedMessages((prev) => [...prev, message]);
    }

    setIsPlaying(false);
  };

  const getMessageStyle = (message: Message) => {
    const baseClass = `${styles.message} ${styles[message.from]} ${styles[message.type]}`;
    if (message.metadata?.statusType) {
      return `${baseClass} ${styles[message.metadata.statusType]}`;
    }
    return baseClass;
  };

  return (
    <div className={styles.container}>
      <div className={styles.scenarioSelector}>
        <h4>Select Collaboration Scenario</h4>
        <div className={styles.scenarioButtons}>
          {Object.entries(scenarios).map(([key, scenario]) => (
            <button
              key={key}
              className={`${styles.scenarioButton} ${selectedScenario === key ? styles.active : ''}`}
              onClick={() => setSelectedScenario(key)}
              disabled={isPlaying}
            >
              {scenario.name}
            </button>
          ))}
        </div>
        <p className={styles.scenarioDescription}>{scenarios[selectedScenario].description}</p>
        <button
          className={styles.playButton}
          onClick={() => playScenario(selectedScenario)}
          disabled={isPlaying}
        >
          {isPlaying ? 'Running...' : 'Start'}
        </button>
      </div>

      <div className={styles.chatContainer}>
        <div className={styles.messageList}>
          <AnimatePresence>
            {displayedMessages.map((message) => (
              <motion.div
                key={message.id}
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className={getMessageStyle(message)}
              >
                <div className={styles.messageHeader}>
                  <span className={styles.messageFrom}>
                    {message.from === 'client' ? 'Client Agent' : 'Remote Agent'}
                  </span>
                  <span className={styles.messageTime}>{message.timestamp}</span>
                </div>
                <div className={styles.messageContent}>{message.content}</div>
                {message.metadata?.ackId && (
                  <div className={styles.messageAck}>
                    ↳ Acknowledging message {message.metadata.ackId}
                  </div>
                )}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
