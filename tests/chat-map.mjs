'use strict';
// 1.8.1 对话地图的纯函数检查（不启动 Electron、不碰真实会话）：
//   - messages 折成“一条提问一张卡片”
//   - 时间写成 2026/11/15 11:43
//   - 关键词过滤只留命中的卡片，并把命中位置裁进摘要里（长回复不会把关键词裁掉）
// Run: node tests/chat-map.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const tools = await import(new URL('../app/dist/session-tools.js', import.meta.url).href);
const { buildConversationMap, filterConversationMap, formatMapTime, mapEntryIndexForMessage } = tools;

const checks = [];
const check = (name, ok, detail) => { checks.push({ name, ok: Boolean(ok), detail: detail ?? null }); };

const t = (h, m) => `2026-11-15T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
const messages = [
  { id: 'u1', role: 'user', text: '起了个肉粒，有危险吗', createdAt: t(3, 43), status: 'done' },
  { id: 'a1', role: 'assistant', text: '从您提供的视频截图来看，在后槽牙外侧的脸颊内侧黏膜上…', createdAt: t(3, 43), status: 'done' },
  { id: 'u2', role: 'user', text: '3天，咬到过', createdAt: t(3, 44), status: 'done' },
  { id: 'a2', role: 'assistant', text: '有了您补充的这两个关键信息（才出现 3 天，而且明确咬到过），就可以放心很多。', createdAt: t(3, 44), status: 'done' },
  { id: 'u3', role: 'user', text: '', createdAt: t(4, 10), status: 'done' },
  { id: 'a3', role: 'assistant', text: '', reasoning: '图片已读，局部黏膜完整。', createdAt: t(4, 10), status: 'running' },
];

const map = buildConversationMap(messages);
check('三条提问 → 三张卡片', map.length === 3, map.map(e => e.question));
check('卡片带回复摘要', map[0].answer.includes('脸颊内侧黏膜') && map[0].answerMessageId === 'a1');
check('附件消息有兜底标题', map[2].question === '（附件 / 图片消息）', map[2].question);
check('正在回复的回合标成 pending', map[2].pending === true && map[2].answer.includes('局部黏膜完整'));
check('卡片顺序从 0 编号', map.map(e => e.index).join(',') === '0,1,2');

check('时间写成 2026/11/15 11:43（本地时区）', /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/.test(formatMapTime(messages[0].createdAt)), formatMapTime(messages[0].createdAt));
check('没有时间就不显示', formatMapTime(null) === '' && formatMapTime('not-a-date') === '');

const all = filterConversationMap(map, '', false);
check('空关键词 = 整张地图', all.length === map.length && all.every(item => item.question.start === -1));

const byQuestion = filterConversationMap(map, '咬到', false);
check('关键词命中提问：只留对应卡片', byQuestion.length === 1 && byQuestion[0].entry.messageId === 'u2', byQuestion.map(i => i.entry.messageId));
check('命中位置落在摘要里', byQuestion[0].question.start >= 0 && byQuestion[0].question.text.slice(byQuestion[0].question.start, byQuestion[0].question.start + 2) === '咬到');

const byAnswer = filterConversationMap(map, '脸颊内侧', false);
check('关键词只命中回复时也能找到卡片', byAnswer.length === 1 && byAnswer[0].entry.messageId === 'u1');
check('命中在回复摘要里被标出来', byAnswer[0].answer.start >= 0 && byAnswer[0].question.start === -1);

const missing = filterConversationMap(map, '完全不存在的内容', false);
check('没有命中就是空列表', missing.length === 0);

const longAnswer = '前言'.repeat(200) + '尾部关键词' + '收尾'.repeat(200);
const longMap = buildConversationMap([
  { id: 'u9', role: 'user', text: '长回复那一轮', createdAt: t(5, 0) },
  { id: 'a9', role: 'assistant', text: longAnswer, createdAt: t(5, 0) },
]);
const longHit = filterConversationMap(longMap, '尾部关键词', false)[0];
check(
  '长回复裁到关键词附近（命中不会被裁掉）',
  longHit.answer.text.includes('尾部关键词') &&
    longHit.answer.text.slice(longHit.answer.start, longHit.answer.start + 5) === '尾部关键词',
  longHit.answer
);

const upper = buildConversationMap([{ id: 'u10', role: 'user', text: 'UI166 折叠', createdAt: t(6, 0) }]);
check('默认不区分大小写', filterConversationMap(upper, 'ui166', false).length === 1);
check('可切换区分大小写', filterConversationMap(upper, 'ui166', true).length === 0);

check('按提问消息定位卡片', mapEntryIndexForMessage(map, 'u2') === 1);
check('按回复消息定位同一张卡片', mapEntryIndexForMessage(map, 'a2') === 1);
check('未知消息返回 -1', mapEntryIndexForMessage(map, 'nope') === -1);
check('空会话没有卡片', buildConversationMap([]).length === 0 && buildConversationMap(null).length === 0);

const failed = checks.filter(item => !item.ok);
const report = { version: '1.8.1', feature: '对话地图', passed: failed.length === 0, checks };
fs.writeFileSync(path.join(HERE, 'chat-map-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
if (failed.length) { console.error('FAILED: ' + failed.map(f => f.name).join('; ')); process.exitCode = 1; }
