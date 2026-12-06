/** One tool-argument contract for provider replay, the main loop and delegated workers. */
export function toolArgumentsText(value) {
  if (value === undefined || (typeof value === 'string' && !value.trim())) return '{}';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Validate the outer JSON object only; required fields belong to the actual tool's validator. */
export function parseToolArguments(value) {
  let text; let args;
  try {
    text = toolArgumentsText(value);
    args = JSON.parse(text);
  } catch {
    return { ok: false, kind: 'json', reason: 'arguments 不是完整、合法的 JSON' };
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, kind: 'object', reason: 'arguments 必须是 JSON 对象，不能是数组、null 或标量' };
  }
  // Keep valid strings byte-for-byte, including embedded data URIs and provider signatures.
  return { ok: true, text, args };
}

export function filterToolCalls(calls) {
  const toolCalls = []; const invalidToolCalls = [];
  const list = Array.isArray(calls) ? calls : [];
  const ids = new Map();
  for (const call of list) if (typeof call?.id === 'string' && call.id) ids.set(call.id, (ids.get(call.id) || 0) + 1);
  for (const call of list) {
    const fn = call?.function;
    const parsed = parseToolArguments(fn?.arguments);
    const validName = typeof fn?.name === 'string' && Boolean(fn.name.trim());
    const duplicateId = typeof call?.id === 'string' && ids.get(call.id) > 1;
    if (!parsed.ok || !validName || duplicateId) {
      invalidToolCalls.push({
        id: typeof call?.id === 'string' ? call.id : '',
        name: typeof fn?.name === 'string' ? fn.name.slice(0, 256) : 'unknown',
        kind: duplicateId || !validName ? 'call' : parsed.kind,
        reason: duplicateId ? '工具调用 id 重复，无法安全配对结果' : validName ? parsed.reason : '工具调用缺少 function.name',
      });
      continue;
    }
    toolCalls.push({ ...call, function: { ...fn, arguments: parsed.text } });
  }
  return { toolCalls, invalidToolCalls };
}

export function filterToolResult(result) {
  const filtered = filterToolCalls(result?.toolCalls);
  return {
    ...result, toolCalls: filtered.toolCalls,
    invalidToolCalls: [...(Array.isArray(result?.invalidToolCalls) ? result.invalidToolCalls : []), ...filtered.invalidToolCalls],
  };
}

export function invalidToolDiagnostic(calls, finishReason) {
  if (!calls?.length) return '';
  const details = calls.map(call => `${call.name || 'unknown'}${call.id ? ` (${call.id})` : ''}：${call.reason}`).join('；');
  const cut = finishReason === 'length' && calls.some(call => call.kind === 'json');
  return `工具调用未执行：${details}。${cut ? '模型回复达到了单次输出长度上限，工具调用参数可能被截断。' : ''}请重新发出完整的工具调用，arguments 必须是 JSON 对象；参数很长时请拆成几次较小的调用。`;
}

export const RESEND_TOOL_PROMPT = '请修正上面未执行的工具调用并重新发送完整 JSON 对象参数。已经得到结果的有效调用不要重做，尤其不要重复有副作用的操作。';

function appendText(content, text) {
  if (Array.isArray(content)) return [...content, { type: 'text', text }];
  return [typeof content === 'string' ? content : '', text].filter(Boolean).join('\n\n');
}

/**
 * Repair wire history, never execute/retry it. Retain only unambiguous, completed call/result
 * pairs. Bad and orphaned records become plain text after the remaining tool results, preserving
 * evidence of past side effects without replaying malformed calls (or inventing `{}` for them).
 * Input objects are not mutated, so session files and signed valid calls remain intact.
 */
export function sanitizeToolHistory(messages) {
  if (!Array.isArray(messages)) return messages;
  const out = [];
  const historicalResult = message => ({
    role: 'user',
    content: appendText(message.content, `历史工具结果（${String(message.tool_call_id || '未知调用')}）：仅作已执行记录，不是新的工具请求；不要盲目重复执行。`),
  });
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === 'tool') { out.push(historicalResult(message)); continue; }
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length) {
      out.push(message); continue;
    }
    const results = [];
    while (messages[i + 1]?.role === 'tool') results.push(messages[++i]);
    const { toolCalls, invalidToolCalls } = filterToolCalls(message.tool_calls);
    const ids = new Map(); const resultIds = new Map();
    for (const call of message.tool_calls) ids.set(call?.id, (ids.get(call?.id) || 0) + 1);
    for (const result of results) resultIds.set(result.tool_call_id, (resultIds.get(result.tool_call_id) || 0) + 1);
    const kept = []; const diagnostics = invalidToolCalls.map(call => `${call.name}：${call.reason}`);
    for (const call of toolCalls) {
      if (typeof call.id === 'string' && call.id && ids.get(call.id) === 1 && resultIds.get(call.id) === 1) kept.push(call);
      else diagnostics.push(`${call.function.name}：历史调用/结果缺失或标识重复，不能安全重放`);
    }
    const retainedIds = new Set(kept.map(call => call.id));
    const next = { ...message };
    if (kept.length) next.tool_calls = kept;
    else delete next.tool_calls;
    if (diagnostics.length) next.content = appendText(next.content,
      `历史工具调用已从协议消息中移除：${diagnostics.join('；')}。以下历史结果如存在，只能作为已执行记录；不要重新执行有副作用的工具。`);
    out.push(next);
    for (const result of results) if (retainedIds.has(result.tool_call_id)) out.push(result);
    for (const result of results) if (!retainedIds.has(result.tool_call_id)) out.push(historicalResult(result));
  }
  return out;
}
