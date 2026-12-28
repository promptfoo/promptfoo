import React, { useState } from 'react';

import styles from '../styles/MCPConnectionSimulator.module.css';

interface Message {
  id: string;
  type: 'request' | 'response' | 'notification';
  content: string;
  direction: 'client-to-server' | 'server-to-client';
  phase: 'initialization' | 'operation' | 'shutdown';
}

interface ComponentStatus {
  connected: boolean;
  status: 'idle' | 'connecting' | 'connected' | 'disconnecting' | 'error';
  tooltip: string;
}

function fromClient(
  phase: Message['phase'],
  type: Message['type'],
  content: string,
): Omit<Message, 'id'> {
  return { type, content, direction: 'client-to-server', phase };
}

function fromServer(
  phase: Message['phase'],
  type: Message['type'],
  content: string,
): Omit<Message, 'id'> {
  return { type, content, direction: 'server-to-client', phase };
}

const simulationSteps = [
  fromClient('initialization', 'request', 'initialize {version: "1.0"}'),
  fromServer('initialization', 'response', 'version_ok {compatible: true}'),
  fromClient(
    'initialization',
    'request',
    'share_capabilities {tools: ["sampling"], features: ["async"]}',
  ),
  fromServer(
    'initialization',
    'response',
    'capabilities {tools: ["file_read", "execute_command"], resources: ["workspace"]}',
  ),
  fromClient('initialization', 'notification', 'ready'),
  fromClient(
    'operation',
    'request',
    'invoke_tool {name: "file_read", params: {path: "example.txt"}}',
  ),
  fromServer('operation', 'response', 'tool_result {content: "Hello World"}'),
  fromServer('operation', 'notification', 'file_changed {path: "example.txt"}'),
  fromClient('shutdown', 'request', 'shutdown {reason: "work_complete"}'),
  fromServer('shutdown', 'response', 'shutdown_ok'),
];

const MCPConnectionSimulator: React.FC = () => {
  const [isConnected, setIsConnected] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [currentStep, setCurrentStep] = useState(0);
  const [clientStatus, setClientStatus] = useState<ComponentStatus>({
    connected: false,
    status: 'idle',
    tooltip: 'Ready to initialize connection',
  });
  const [serverStatus, setServerStatus] = useState<ComponentStatus>({
    connected: false,
    status: 'idle',
    tooltip: 'Waiting for connection',
  });
  const [showTooltip, setShowTooltip] = useState<string | null>(null);

  function setStatus(
    status: ComponentStatus['status'],
    clientTooltip: string,
    serverTooltip = clientTooltip,
  ) {
    const connected = status === 'connected';
    setClientStatus({ connected, status, tooltip: clientTooltip });
    setServerStatus({ connected, status, tooltip: serverTooltip });
  }

  const handleConnect = () => {
    setIsConnected(true);
    setMessages([]);
    setCurrentStep(0);
    setStatus('connecting', 'Initiating connection...', 'Receiving connection request...');
  };

  const handleNextStep = () => {
    if (currentStep < simulationSteps.length) {
      const newMessage: Message = { id: `msg-${currentStep}`, ...simulationSteps[currentStep] };
      setMessages((prev) => [...prev, newMessage]);
      setCurrentStep((prev) => prev + 1);

      // Update status based on phase and step
      if (newMessage.phase === 'initialization') {
        if (currentStep < 4) {
          setStatus('connecting', 'Initializing connection...', 'Processing initialization...');
        } else {
          setStatus('connected', 'Connection established');
        }
      } else if (newMessage.phase === 'operation') {
        setStatus('connected', 'Actively communicating', 'Processing requests');
      } else if (newMessage.phase === 'shutdown') {
        setStatus('disconnecting', 'Shutting down connection', 'Closing connection');
        if (currentStep === simulationSteps.length - 1) {
          setStatus('idle', 'Connection closed');
          setIsConnected(false);
        }
      }
    }
  };

  const handleReset = () => {
    setIsConnected(false);
    setMessages([]);
    setCurrentStep(0);
    setStatus('idle', 'Ready to initialize connection', 'Waiting for connection');
  };

  const getStatusIcon = (status: ComponentStatus['status']) => {
    switch (status) {
      case 'idle':
        return '○';
      case 'connecting':
        return '◌';
      case 'connected':
        return '●';
      case 'disconnecting':
        return '◌';
      case 'error':
        return '⊗';
      default:
        return '○';
    }
  };

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <h3 className={styles.title}>MCP Connection Simulator</h3>
      </div>

      <div className={styles.simulator}>
        <div className={`${styles.client} ${styles[clientStatus.status]}`}>
          <div className={styles.componentHeader}>
            Client (IDE)
            <span className={styles.statusIcon}>{getStatusIcon(clientStatus.status)}</span>
          </div>
          <div className={styles.componentBody}>
            <div
              className={styles.status}
              onMouseEnter={() => setShowTooltip('client')}
              onMouseLeave={() => setShowTooltip(null)}
            >
              Status: {clientStatus.status}
              {showTooltip === 'client' && (
                <div className={styles.tooltip}>{clientStatus.tooltip}</div>
              )}
            </div>
          </div>
        </div>

        <div className={styles.messageFlow}>
          <div className={`${styles.connectionLine} ${isConnected ? styles.active : ''}`} />
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`${styles.message} ${styles[msg.direction]} ${styles[msg.type]}`}
              data-phase={msg.phase}
            >
              <div className={styles.messageContent}>
                <span className={styles.messageType}>{msg.type}</span>
                <code className={styles.messageText}>{msg.content}</code>
              </div>
            </div>
          ))}
        </div>

        <div className={`${styles.server} ${styles[serverStatus.status]}`}>
          <div className={styles.componentHeader}>
            Server (Tools)
            <span className={styles.statusIcon}>{getStatusIcon(serverStatus.status)}</span>
          </div>
          <div className={styles.componentBody}>
            <div
              className={styles.status}
              onMouseEnter={() => setShowTooltip('server')}
              onMouseLeave={() => setShowTooltip(null)}
            >
              Status: {serverStatus.status}
              {showTooltip === 'server' && (
                <div className={styles.tooltip}>{serverStatus.tooltip}</div>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className={styles.footer}>
        {isConnected ? (
          <>
            <button
              className={styles.button}
              onClick={handleNextStep}
              disabled={currentStep >= simulationSteps.length}
            >
              Next Step
            </button>
            <button className={styles.resetButton} onClick={handleReset}>
              Reset
            </button>
          </>
        ) : (
          <button className={styles.button} onClick={handleConnect}>
            Initialize Connection
          </button>
        )}
      </div>
    </div>
  );
};

export default MCPConnectionSimulator;
