import { check, record, tokens, type ApprovalRequest } from './approval3d-model-transport-http.js';

function convert(message: unknown) {
  const { role, content } = record(message);
  if (role === 'assistant') return { role, content };
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }];
  return {
    role, content: blocks.map(part => part.type === 'text'
      ? { type: 'input_text', text: part.text }
      : { type: 'input_image', image_url: part.image_url.url }),
  };
}

export function responsesRequest(model: string, messages: unknown[]): ApprovalRequest {
  const body = JSON.stringify({
    model, store: false, text: { format: { type: 'json_object' } }, reasoning: { effort: 'high' },
    max_output_tokens: 16000, service_tier: 'default', input: messages.map(convert),
  });
  return {
    body,
    send: (key, signal) => fetch('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', body, signal,
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    }),
    async parse(reply) {
      check(!reply.stream);
      const data = reply.data;
      check(data.model === model, 'PROVIDER_MODEL_MISMATCH');
      check(data.store === undefined || data.store === false);
      if (data.reasoning != null) check(record(data.reasoning).effort === 'high');
      check(data.status === 'completed' && data.service_tier === 'default' && data.error == null && data.incomplete_details == null);
      const usage = record(data.usage);
      const counts = tokens(usage.input_tokens, usage.output_tokens, usage.total_tokens, 16000);
      check(Array.isArray(data.output));
      const messages = data.output.map(record).filter(item => {
        if (item.type !== 'reasoning') return true;
        check(item.status === undefined || item.status === 'completed');
        return false;
      });
      check(messages.length === 1);
      const { type, status, role, content, phase } = messages[0];
      check(phase == null || phase === 'final_answer');
      check(type === 'message' && status === 'completed' && role === 'assistant' && Array.isArray(content) && content.length === 1);
      const part = record(content[0]);
      check(part.type === 'output_text' && typeof part.text === 'string' && part.text.trim());
      return { text: part.text, ...counts };
    },
  };
}
