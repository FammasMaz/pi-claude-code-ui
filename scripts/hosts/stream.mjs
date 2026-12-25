import { dist } from './host.mjs';
const { createAssistantMessageEventStream } = await import(dist + '../../pi-ai/dist/utils/event-stream.js');

export function offlineStream(model, calls, {abort = false, inspect} = {}) {
  let turn = 0;
  return (_, context) => {
    inspect?.(context);
    const stream = createAssistantMessageEventStream();
    const stopReason = turn++ ? 'stop' : abort ? 'aborted' : 'toolUse';
    const message = {role:'assistant', api:model.api, model:model.id, provider:model.provider, timestamp:Date.now(),
      content:stopReason === 'stop' ? [{type:'text', text:'done'}] : calls, stopReason,
      usage:{input:1, output:1, cacheRead:0, cacheWrite:0, totalTokens:2, cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}}};
    stream.push({type:'start', partial:message});
    stream.push(stopReason === 'aborted' ? {type:'error', reason:stopReason, error:message} : {type:'done', reason:stopReason, message});
    return stream;
  };
}
