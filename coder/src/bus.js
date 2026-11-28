// Change notifications for the long-poll API and MCP wait_for_tasks.
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(1000);
