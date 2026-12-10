// The queue's config: a JSON file checked against schema/ci-cd-queue.schema.json.
// Every key is required and none has a default.
import { readFile } from 'node:fs/promises';

import { fail } from '../runner-error.mjs';
import { validateQueueConfig } from '../schemas.mjs';

/**
 * @typedef {object} QueueConfig
 * @property {'ci-cd-queue/v1'} schema
 * @property {Record<string, { url: string }>} repos
 * @property {number} poll_seconds
 * @property {number} request_timeout_minutes
 * @property {number} sweep_minutes
 * @property {string} work_dir
 * @property {string} records_dir
 * @property {string} artifacts_dir
 * @property {{ pass: number, fail: number }} artifacts_retention_days
 * @property {string[]} publish_command
 * @property {{ credential_helper: string }} git
 * @property {{ attempts: number, backoff_seconds: number }} push
 * @property {{ image: string, size: string, timeout_minutes: number }} job
 * @property {{ kind: string, settings: string }} provider
 */

/**
 * Reads the queue's config file and checks it. Fails with every error the
 * schema finds, one line each.
 * @param {string} path
 * @returns {Promise<QueueConfig>}
 */
export async function loadQueueConfig(path) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') fail(`queue config not found: ${path}`);
    throw error;
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    fail(`Malformed JSON in ${path}: ${error.message}`);
  }
  const errors = await validateQueueConfig(config);
  if (errors.length > 0) fail(`queue config ${path} is not valid:\n${errors.map((line) => `- ${line}`).join('\n')}`);
  return config;
}
