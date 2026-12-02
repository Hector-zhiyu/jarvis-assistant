const { DEFAULT_MODEL } = require('./config.cjs');

function responsesRequest(messages, tools, model = DEFAULT_MODEL) {
  const input = messages.flatMap(message => {
    if (message.responseItems) return message.responseItems;
    if (message.role === 'tool') {
      return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }];
    }

    const content = Array.isArray(message.content)
      ? message.content.map(part => part.type === 'image_url'
        ? { type: 'input_image', image_url: part.image_url.url, detail: 'auto' }
        : { type: 'input_text', text: part.text })
      : message.content;
    return [{ role: message.role, content }];
  });

  return {
    model,
    input,
    tools: tools.map(tool => ({ type: 'function', ...tool.function, strict: false })),
    include: ['reasoning.encrypted_content'],
    max_output_tokens: 4096,
    store: false,
    stream: true
  };
}

async function readResponsesStream(response, onText) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('模型未返回可读取的响应。');

  const decoder = new TextDecoder();
  let pending = '';
  let terminal;

  function readEvent(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw new Error('模型返回了无法解析的数据。');
    }
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      if (typeof event.delta === 'string') onText(event.delta);
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      terminal = event.response;
    } else if (event.type === 'error' || event.type === 'response.failed') {
      throw new Error('OpenAI 未完成响应，请重试。');
    }
  }

  try {
    while (!terminal) {
      const { value, done } = await reader.read();
      if (done) {
        readEvent(pending + decoder.decode());
        break;
      }
      pending += decoder.decode(value, { stream: true });
      let newline;
      while (!terminal && (newline = pending.indexOf('\n')) !== -1) {
        readEvent(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (!terminal) throw new Error('模型连接意外中断，请重试。');
  const truncated = terminal.status === 'incomplete' && terminal.incomplete_details?.reason === 'max_output_tokens';
  if (terminal.status !== 'completed' && !truncated) throw new Error('OpenAI 未完成响应，请重试。');
  const responseItems = terminal.output ?? [];
  const text = responseItems
    .filter(item => item.type === 'message')
    .flatMap(item => item.content)
    .map(part => part.type === 'refusal' ? part.refusal : part.text)
    .join('');
  const calls = truncated ? [] : responseItems.filter(item => item.type === 'function_call');
  if (calls.length > 16) throw new Error('单轮工具数量超限。');
  if (calls.some(item => !item.call_id || !item.name || typeof item.arguments !== 'string' || (item.status && item.status !== 'completed'))) {
    throw new Error('模型返回了不完整的工具请求。');
  }
  if (truncated && !text) throw new Error('回复达到本轮长度限制，未完成工具请求。');

  return {
    tokens: Number(terminal.usage?.total_tokens) || 0,
    truncated,
    message: {
      role: 'assistant',
      content: text || null,
      responseItems,
      ...(calls.length && {
        tool_calls: calls.map(item => ({
          id: item.call_id,
          type: 'function',
          function: { name: item.name, arguments: item.arguments }
        }))
      })
    }
  };
}

module.exports = { responsesRequest, readResponsesStream };
