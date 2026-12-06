import { Readable } from 'node:stream';

import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';

const marshaller = new BedrockRuntimeClient({}).config.eventStreamMarshaller;

export function eventStream(...events: object[]) {
  const body = marshaller.serialize(Readable.from(events), (event) => {
    const [[type, payload]] = Object.entries(event);
    const kind = type.endsWith('Exception') ? 'exception' : 'event';
    return {
      headers: {
        ':message-type': { type: 'string', value: kind },
        [':' + kind + '-type']: { type: 'string', value: type },
      },
      body: Buffer.from(JSON.stringify(payload)),
    };
  });
  return {
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/vnd.amazon.eventstream' },
      body,
    },
  };
}
