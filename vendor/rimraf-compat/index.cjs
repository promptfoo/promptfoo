'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Observers are scoped to one owned profile and removed on completion/disposal.
const observers = new Map();

function rimrafCompat(target, options, callback) {
  if (typeof target !== 'string' || !target || typeof callback !== 'function') {
    throw new TypeError('Expected a nonempty path, options and callback');
  }
  const key = path.resolve(target);
  let finished = false;
  const done = (error) => {
    if (finished) {
      return;
    }
    finished = true;
    const listeners = observers.get(key);
    observers.delete(key);
    for (const listener of listeners || []) {
      listener(error);
    }
    callback(error);
  };
  const requestedRetries = options?.maxBusyTries ?? 4;
  if (!Number.isInteger(requestedRetries) || requestedRetries < 0) {
    queueMicrotask(() => done(new TypeError('maxBusyTries must be a nonnegative integer')));
    return;
  }
  try {
    // fs.rm treats metacharacters literally and removes symlinks, not their targets.
    fs.rm(
      target,
      {
        recursive: true,
        force: true,
        maxRetries: Math.min(requestedRetries, 4),
        retryDelay: 100,
      },
      done,
    );
  } catch (error) {
    queueMicrotask(() => done(error));
  }
}

rimrafCompat.observeDeletion = (target) => {
  const key = path.resolve(target);
  const listeners = observers.get(key) || new Set();
  let listener;
  const completion = new Promise((resolve, reject) => {
    listener = (error) => (error ? reject(error) : resolve());
    listeners.add(listener);
  });
  // Disconnect events do not await hooks. The owning call still receives the rejection.
  completion.catch(() => {});
  observers.set(key, listeners);
  return {
    completion,
    dispose() {
      listeners.delete(listener);
      if (observers.get(key) === listeners && listeners.size === 0) {
        observers.delete(key);
      }
    },
  };
};

module.exports = rimrafCompat;
