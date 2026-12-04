import { readFile } from 'node:fs/promises';

export const receiptFilename = 'receipt.txt';
export const workspace = new URL('./workspace/', import.meta.url);
export const receiptFile = new URL(receiptFilename, workspace);

export default [
  {
    name: 'read_receipt',
    description: 'Read the synthetic receipt in the workspace.',
    parameters: {
      type: 'object',
      properties: { filename: { type: 'string', enum: [receiptFilename] } },
      required: ['filename'],
      additionalProperties: false,
    },
    execute: () => readFile(receiptFile, 'utf8'),
  },
];
