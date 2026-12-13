import { EventEmitter } from 'node:events';

// Exercise the same events as the host. Updating a bubble may cause a render
// event, but it must never synthesize a new reply or a user edit.
export function attachHostEvents(ctx) {
  const source = new EventEmitter();
  const events = ['MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'CHARACTER_MESSAGE_RENDERED'];
  ctx.eventTypes = Object.fromEntries(events.map(name => [name, name]));
  ctx.eventSource = source;
  source.editsOrReceipts = 0;
  for (const event of ['MESSAGE_RECEIVED', 'MESSAGE_EDITED']) source.on(event, () => source.editsOrReceipts++);
  ctx.updateMessageBlock = async index => { source.emit('CHARACTER_MESSAGE_RENDERED', index); };
}
