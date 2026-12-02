import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, restoreGame, act, awaiting, defaultActionFor, P, shareAmounts, settlementFor, completionAwards, successProb, jobOptions, jobSalary, blackjackValue, _internal } from '../game/engine.js';
import { GAMES } from '../server/games.js';
import { branchPreview } from '../game/board.js';
import { presetSettings, normalizeSettings, estimateMinutes, wheelSides } from '../game/settings.js';
import { playToEnd } from './bot.js';

const strip = (g) => JSON.stringify(g);
const advance = g => {
  const pid = awaiting(g)[0];
  act(g, pid, defaultActionFor(g, pid));
};
function finishSetup(g) {
  while (g.phase === 'prep') advance(g);
}

test('2/4/8/12명 × 모든 프리셋이 시작부터 정산까지 완주', () => {
  for (const preset of ['short', 'standard', 'long']) for (const n of [2, 4, 8, 12]) {
    const { g } = playToEnd(n, presetSettings(preset), 77 + n);
    assert.equal(g.phase, 'over');
    assert.equal(g.results.length, n);
    assert.ok(g.players.every(p => p.finished && p.retired && !p.job));
    const orders = g.players.map(p => p.finishOrder).sort((a, b) => a - b);
    assert.deepEqual(orders, Array.from({ length: n }, (_, i) => i + 1));
  }
});

test('같은 시드 + 같은 행동 = 같은 결과 (저장/불러오기 후에도)', () => {
  const s = presetSettings('standard');
  const { g, actions, members } = playToEnd(4, s, 4242);
  // 처음부터 재생
  const g2 = createGame(members, s, 4242);
  for (const [pid, a] of actions) act(g2, pid, a);
  assert.equal(strip(g2), strip(g));
  // 중간에 JSON 저장 → 복원 후 이어서 재생
  const g3 = createGame(members, s, 4242);
  const half = Math.floor(actions.length / 2);
  for (const [pid, a] of actions.slice(0, half)) act(g3, pid, a);
  const restored = JSON.parse(JSON.stringify(g3));
  for (const [pid, a] of actions.slice(half)) act(restored, pid, a);
  assert.equal(strip(restored), strip(g));
});

test('최소·최대 길이, 성장기 생략, 콘텐츠 조합 16가지 모두 진행 불능 없음', () => {
  const packs = ['extraJobs', 'special', 'joint', 'extra'];
  for (let mask = 0; mask < 16; mask++) for (const [len, start] of [[8, 'growth'], [40, 'growth'], [10, 'adult']]) {
    const s = normalizeSettings({ startStage: start, lengths: { growth: len, early: len, late: len }, packs: Object.fromEntries(packs.map((k, i) => [k, !!(mask & (1 << i))])) });
    const { g } = playToEnd(3, s, mask * 31 + len);
    assert.equal(g.phase, 'over', `mask ${mask} len ${len} ${start}`);
  }
});

test('잘못된 차례·허용되지 않은 행동은 거부되고 상태가 바뀌지 않음', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), 5);
  // 준비 단계: 동시 선택
  act(g, 'a', { type: 'simul', index: 0 });
  assert.throws(() => act(g, 'a', { type: 'simul', index: 1 }), /이미 선택/);
  act(g, 'b', { type: 'simul', index: 1 });
  finishSetup(g);
  const turnPid = g.pending.pid;
  const other = turnPid === 'a' ? 'b' : 'a';
  const before = strip(g);
  assert.throws(() => act(g, other, { type: 'roll' }), /차례가 아닙니다/);
  assert.throws(() => act(g, turnPid, { type: 'choose', index: 0 }), /돌림판/);
  assert.throws(() => act(g, turnPid, { type: 'useCard', index: 9 }), /없는 카드/);
  assert.throws(() => act(g, turnPid, { type: 'repay', amount: 0 }), /금액/);
  assert.equal(strip(g), before);
});

test('필수 정지: 관문 칸에서 남은 이동이 사라지고 분기에서 선택을 기다림', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('standard'), 11);
  finishSetup(g);
  const gate = Object.values(g.board.nodes).find(n => n.gate === 'career');
  const p = P(g, g.pending.pid);
  // 관문 2칸 앞에 세우고 6칸 이동 시도
  const before2 = Object.values(g.board.nodes).find(n => n.next.length === 1 && g.board.nodes[n.next[0]].next.includes(gate.id) && g.board.nodes[n.next[0]].next.length === 1);
  p.pos = before2.id;
  p.turnBuff = {};
  g.pending.cards = [];
  p.cards = ['exact']; act(g, p.id, { type: 'useCard', index: 0, value: 6 });
  act(g, p.id, { type: 'roll' });
  assert.equal(p.pos, gate.id);
  assert.equal(g.pending.kind, 'choice');
  assert.equal(g.pending.src, 'career');
  assert.ok(g.pending.ctx.lines.some(l => l.includes('반드시 멈추는 칸')));
  act(g, p.id, { type: 'choose', index: 0 });
  assert.equal(g.pending.kind, 'confirm');
  assert.equal(g.pending.pid, p.id);
  const other = g.players.find(x => x !== p);
  assert.throws(() => act(g, other.id, { type: 'roll' }), /차례가 아닙니다/);
  advance(g);
  assert.equal(g.pending.pid, other.id);
  // 다음 차례에 이 플레이어가 움직이면 갈림길 선택 대기
  while (g.pending.pid !== p.id || g.pending.kind !== 'turn') act(g, awaiting(g)[0], defaultActionFor(g, awaiting(g)[0]));
  act(g, p.id, { type: 'roll' });
  assert.equal(g.pending.kind, 'branch');
  assert.equal(g.pending.options.length, 2);
  act(g, p.id, { type: 'branch', index: 0 });
  assert.ok(p.degree, '캠퍼스 길 선택 시 학위');
  assert.ok(p.debt >= 120);
});

test('시작 순서는 입장 순서와 무관하고 동점자만 다시 굴림', () => {
  const members = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id }));
  const g = createGame(members, presetSettings('short'), 2);
  while (g.pending.sub !== 'order') advance(g);
  for (const id of g.pending.who) act(g, id, defaultActionFor(g, id));
  const rolls = Object.fromEntries(Object.entries(g.orderRolls).map(([id, values]) => [id, values[0]]));
  const tied = members.filter(({ id }) => Object.values(rolls).filter(v => v === rolls[id]).length > 1).map(({ id }) => id);
  assert.ok(tied.length > 0 && tied.length < members.length);
  assert.deepEqual(g.pending.who.slice().sort(), tied);
  finishSetup(g);
  const expected = members.map(m => m.id).sort((a, b) => {
    const rollsA = g.orderRolls[a], rollsB = g.orderRolls[b];
    const different = rollsA.findIndex((v, i) => v !== rollsB[i]);
    return rollsB[different] - rollsA[different];
  });
  assert.deepEqual(g.order, expected);
  assert.equal(g.pending.pid, g.order[0]);
});

test('정지 관문에서 월급을 받고 은퇴한 뒤 자녀 지원만 정산한다', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), 7);
  finishSetup(g);
  const p = P(g, g.pending.pid);
  const nodes = Object.values(g.board.nodes);
  const gate = nodes.find(n => n.gate === 'retire');
  p.pos = nodes.find(n => n.next.length === 1 && n.next[0] === gate.id).id;
  p.job = { id: 'office', rank: 4, xp: 0, fails: 0 };
  p.cash = 1000;
  p.debt = 0;
  p.children = ['A', 'B', 'C'];
  p.childCareer = 2;
  const ctx = { lines: [] };
  for (let i = 0; i < 8; i++) _internal.payday(g, p, ctx, false);
  assert.ok(jobSalary(p) > 82);
  const before = p.cash;
  const salary = jobSalary(p);
  p.cards = ['exact'];
  assert.throws(() => act(g, p.id, { type: 'useCard', index: 0, value: 11 }), /1~10/);
  act(g, p.id, { type: 'useCard', index: 0, value: 10 });
  act(g, p.id, { type: 'roll' });
  assert.equal(g.lastRoll.base, 10);
  assert.equal(p.pos, gate.id);
  assert.equal(p.cash, before + salary - 18 + 9 * 5);
  assert.equal(p.job, null);
  assert.equal(p.retiredJob.rank, 4);
  const retirementCash = p.cash;
  _internal.payday(g, p, { lines: [] }, false);
  assert.equal(p.cash - retirementCash, 3 * 12 + 2 * 8);
  assert.ok(settlementFor(g, p, () => 1).rows.some(([label, amount]) => label.startsWith('최종 직급') && amount === 160));
});

test('가족 계획은 세 번째 자녀 이후에도 유지되고 돌림판 크기는 저장된 게임을 따른다', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), 7);
  finishSetup(g);
  const p = P(g, g.pending.pid);
  p.relation = { state: 'married', partner: '가람', affection: 7 };
  p.children = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  act(g, p.id, { type: 'life' });
  act(g, p.id, { type: 'choose', index: g.pending.options.findIndex(o => o.value === 'a_life_family') });
  const child = g.pending.options.findIndex(o => o.label === '아이를 맞이한다' && !o.disabled);
  assert.ok(child >= 0);
  assert.match(g.pending.options[child].desc, /호감도 7\/7/);
  assert.equal(g.pending.options[child].prob, 70);
  g.rng.s = 1;
  act(g, p.id, { type: 'choose', index: child });
  assert.equal(p.children.length, 9);
  assert.equal(successProb(2, 8, 10), 0.5);
  assert.equal(wheelSides(g), 10);
  const previous = structuredClone(g);
  delete previous.settings.lengths.senior;
  restoreGame(previous);
  assert.equal(wheelSides(previous), 6);
});

test('추천서로 아르바이트에 전직해도 유효한 직급과 월급을 받음', () => {
  const g = createGame(['a', 'b'].map(id => ({ id, name: id })), presetSettings('short'), 4);
  finishSetup(g);
  const p = P(g, g.pending.pid);
  p.job = { id: 'office', rank: 0, xp: 0, fails: 0 };
  p.cards = ['referral'];
  act(g, p.id, { type: 'useCard', index: 0 });
  act(g, p.id, { type: 'choose', index: g.pending.options.findIndex(o => o.value === 'parttime') });
  assert.equal(p.job.rank, 0);
  p.job.rank = 1; // 이전 버전이 저장한 직급
  restoreGame(g);
  const before = p.cash;
  _internal.payday(g, p, { lines: [] }, false);
  assert.equal(p.cash, before + 18);
});

test('성인 초반 프러포즈와 자녀 교육·취업, 유료 활동은 주사위 전에 처리', () => {
  const g = createGame(['a', 'b'].map(id => ({ id, name: id })), presetSettings('short'), 6);
  finishSetup(g);
  const p = P(g, g.pending.pid);
  p.cash = 200;
  p.stats.social = 10;
  const guest = g.players.find(o => o !== p);
  guest.cash = 7;
  p.relation = { state: 'dating', partner: '친구', affection: 4 };
  const choose = index => act(g, p.id, { type: 'choose', index });
  const open = value => {
    act(g, p.id, { type: 'life' });
    choose(g.pending.options.findIndex(o => o.value === value));
  };
  const confirm = () => {
    assert.equal(g.pending.kind, 'confirm');
    advance(g);
    assert.equal(g.pending.pid, p.id);
    assert.equal(g.pending.canPlan, false);
    // 이후 차례 시작을 재현하면서 월급 이외의 무작위 칸 효과를 배제한다.
    p.turns++;
    p.turnBuff = {};
    g.pending.canPlan = true;
  };
  open('a_love_propose');
  assert.match(g.pending.options[0].disabled, /호감도 4\/5/);
  choose(1);
  confirm();
  open('a_love_propose');
  assert.equal(g.pending.options[0].prob, 60);
  g.rng.s = 1;
  choose(0);
  assert.equal(p.relation.state, 'married');
  assert.equal(p.cash, 177);
  assert.equal(guest.cash, 0);
  assert.equal(guest.debt, 0);
  confirm();
  open('a_life_family');
  g.rng.s = 0;
  choose(0);
  assert.equal(p.children.length, 0);
  confirm();
  open('a_life_family');
  g.rng.s = 1;
  choose(0);
  assert.equal(p.children.length, 1);
  confirm();
  open('a_life_child');
  assert.ok(g.pending.options[2].disabled);
  choose(0);
  confirm();
  open('a_life_child');
  choose(1);
  assert.ok(p.flags.childScholarship);
  confirm();
  open('a_life_child');
  choose(2);
  confirm();
  const ctx = { lines: [] };
  _internal.payday(g, p, ctx, false);
  assert.ok(ctx.lines.some(line => line.includes('자녀 생활비 지원 18')));
  const before = p.cash;
  open('volunteer');
  assert.equal(p.cash, before - 35);
  confirm();
});

test('마켓 방문권은 위치를 유지하고 부동산은 매각 전까지 한 명만 소유한다', () => {
  const g = createGame(['a', 'b'].map(id => ({ id, name: id })), presetSettings('short'), 18);
  finishSetup(g);
  const p = P(g, g.pending.pid);
  const o = g.players.find(other => other !== p);
  const visit = person => {
    person.cards = ['marketPass']; person.cash = Math.max(200, person.cash); person.turnBuff = {};
    g.turnIdx = g.order.indexOf(person.id);
    g.pending = { kind: 'turn', pid: person.id };
    act(g, person.id, { type: 'useCard', index: 0 });
  };
  const shopOption = value => g.pending.options.findIndex(opt => opt.value === value);
  const shop = (person, value) => act(g, person.id, { type: 'choose', index: shopOption(value) });
  const position = p.pos;
  visit(p);
  shop(p, 'buy:studio');
  advance(g);
  assert.equal(g.pending.kind, 'turn');
  assert.equal(p.pos, position);
  visit(o);
  assert.match(g.pending.options[shopOption('buy:studio')].disabled, /보유 중/);
  assert.throws(() => shop(o, 'buy:studio'), /보유 중/);
  shop(o, 'buy:antique');
  visit(p);
  shop(p, 'buy:antique');
  assert.ok(g.players.every(player => player.assets.some(asset => asset.id === 'antique')));
  visit(p);
  shop(p, 'sell:0');
  visit(o);
  shop(o, 'buy:studio');
  assert.ok(o.assets.some(asset => asset.id === 'studio'));
});

function arriveForDuel(gameIndex, seed = 12) {
  const g = createGame(['a', 'b'].map(id => ({ id, name: id })), presetSettings('short'), seed);
  finishSetup(g);
  const mover = P(g, g.pending.pid);
  const opponent = g.players.find(o => o !== mover);
  const start = Object.values(g.board.nodes).find(n => n.next.length === 1 && g.board.nodes[n.next[0]].type === 'card');
  mover.pos = start.id;
  opponent.pos = start.next[0];
  mover.cards = ['exact'];
  act(g, mover.id, { type: 'useCard', index: 0, value: 1 });
  act(g, mover.id, { type: 'roll' });
  assert.equal(g.pending.src, 'duelOpponent');
  act(g, mover.id, { type: 'choose', index: 0 });
  act(g, mover.id, { type: 'choose', index: gameIndex });
  assert.equal(g.pending.src, 'duelInvite');
  return { g, mover, opponent };
}

test('가위바위보는 상대 선택을 가리고 이긴 사람이 능력치를 가져간 뒤 원래 칸을 처리한다', () => {
  const { g, mover, opponent } = arriveForDuel(2);
  act(g, opponent.id, { type: 'choose', index: 0 });
  act(g, mover.id, { type: 'simul', index: 0 });
  assert.equal(GAMES.life.publicGame(g).pending.responses[mover.id], true);
  assert.equal(g.pending.responses[mover.id], 0);
  mover.stats.smart = 4;
  opponent.stats.smart = 6;
  act(g, opponent.id, { type: 'simul', index: 1 });
  assert.equal(g.pending.pid, opponent.id);
  act(g, opponent.id, { type: 'choose', index: 1 });
  assert.deepEqual([mover.stats.smart, opponent.stats.smart], [3, 7]);
  assert.equal(g.pending.kind, 'confirm');
  assert.equal(g.pending.pid, mover.id);
  assert.equal(mover.cards.length, 1);
});

test('홀짝의 현금은 잔액 이내로 이체하고 거절하면 그대로 도착 칸을 처리한다', () => {
  const { g, mover, opponent } = arriveForDuel(1);
  act(g, opponent.id, { type: 'choose', index: 0 });
  opponent.cash = 3;
  const before = mover.cash;
  g.rng.s = 1; // 7이므로 홀수가 승리
  act(g, mover.id, { type: 'choose', index: 0 });
  assert.match(g.pending.options[0].label, /현금 3/);
  act(g, mover.id, { type: 'choose', index: 0 });
  assert.deepEqual([mover.cash, opponent.cash], [before + 3, 0]);
  const declined = arriveForDuel(1);
  advance(declined.g);
  assert.equal(declined.g.pending.kind, 'confirm');
  assert.equal(declined.g.pending.pid, declined.mover.id);
});

test('블랙잭은 A를 1 또는 11로 계산하고 남은 덱을 숨기며 새로고침 후에도 진행된다', () => {
  assert.equal(blackjackValue([1, 1, 9]), 21);
  assert.equal(blackjackValue([1, 13]), 21);
  assert.equal(blackjackValue([1, 8, 12]), 19);
  const { g, mover, opponent } = arriveForDuel(0);
  g.rng.s = 3;
  act(g, opponent.id, { type: 'choose', index: 0 });
  assert.equal(g.pending.sub, 'duelBlackjack');
  assert.equal(g.duelShoe.length, 48);
  assert.equal('duelShoe' in GAMES.life.publicGame(g), false);
  act(g, mover.id, { type: 'simul', index: 0 });
  const restored = JSON.parse(JSON.stringify(g));
  act(restored, opponent.id, { type: 'simul', index: 1 });
  while (restored.pending.kind === 'simul') advance(restored);
  if (restored.pending.src === 'duelReward') advance(restored);
  assert.equal(restored.duelShoe, null);
  assert.equal(restored.pending.kind, 'confirm');
  assert.equal(restored.pending.pid, mover.id);
});

test('자금 부족 → 자동 대출 → 강제 매각 → 신용 경고 → 회복', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), 3);
  const p = P(g, 'a');
  p.cash = 10; p.debt = 0; p.job = null;
  p.assets = [{ id: 'stock', name: '우량주 묶음', cat: 'stock', value: 60, income: 0 }];
  const ctx = { lines: [] };
  _internal.money(g, p, -400, '테스트 지출', ctx);
  assert.equal(p.cash, 0);
  assert.equal(p.assets.length, 0, '한도 초과로 자산 강제 매각');
  assert.equal(p.debt, 390 - 42, '매각 대금 70%로 부채 상환');
  assert.ok(p.statuses.some(s => s.id === 'credit'), '신용 경고');
  assert.ok(ctx.lines.some(l => l.includes('자동 대출')));
  // 회복: 부채가 한도(200) 이하로 내려가면 해제 + 업적
  p.debt = 150;
  _internal.updateCredit(g, p, ctx);
  assert.ok(!p.statuses.some(s => s.id === 'credit'));
  assert.ok(p.flags.recovered);
  // 월급날 이자 5% 올림
  p.cash = 0; p.debt = 101;
  _internal.payday(g, p, { lines: [] }, false);
  assert.equal(p.debt, 101);
  assert.equal(p.cash, 15 - 6, '실업 급여 15에서 이자 6(101×5% 올림) 지출');
});

test('"모두에게" 금액은 인원이 늘어도 총액 상한(기준×3)', () => {
  assert.deepEqual(shareAmounts(10, 1), { total: 10, each: 10 });
  assert.deepEqual(shareAmounts(10, 3), { total: 30, each: 10 });
  assert.deepEqual(shareAmounts(10, 11), { total: 30, each: 2 });
});

test('판정 확률 표시와 실제 판정식 일치', () => {
  assert.equal(successProb(3, 7), 3 / 6);
  assert.equal(successProb(0, 6), 1 / 6);
  assert.equal(successProb(10, 7), 1);
  assert.equal(successProb(0, 8), 0);
});

test('동점 처리: 총점 → 현금 → 먼저 은퇴', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }], presetSettings('short'), 1);
  for (const p of g.players) { p.cash = 100; p.assets = []; p.debt = 0; p.memories = 0; p.flags = {}; p.job = null; p.finished = true; }
  P(g, 'a').finishOrder = 3; P(g, 'b').finishOrder = 2; P(g, 'c').finishOrder = 1;
  // 은퇴 보너스 차이를 없애기 위해 계산값만 비교
  const s = (p) => settlementFor(g, p, () => 1).total - completionAwards(g, p).place;
  assert.equal(s(P(g, 'a')), s(P(g, 'b')));
});

test('직업 선택지: 부족한 능력과 학위를 이유로 표시', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('standard'), 2);
  const p = P(g, 'a');
  p.stats = { smart: 2, body: 1, sense: 1, social: 1 };
  const opts = jobOptions(g, p, 'first');
  const teacher = opts.find(o => o.value === 'teacher');
  assert.match(teacher.disabled, /지성 2 부족/);
  assert.match(teacher.disabled, /학위 필요/);
  assert.deepEqual(teacher.requirements.stats.map(({ key, have, need }) => [key, have, need]), [['smart', 2, 4], ['social', 1, 3]]);
  assert.equal(teacher.requirements.degree, false);
  assert.ok(!opts.find(o => o.value === 'parttime').disabled);
});

test('훈련 칸을 통과해도 능력치가 오르고 진로 상담은 두 점을 보완', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('standard'), 11);
  finishSetup(g);
  const p = P(g, g.pending.pid);
  const nodes = Object.values(g.board.nodes);
  const practice = nodes.find(n => n.practice);
  p.pos = nodes.find(n => n.next.length === 1 && n.next[0] === practice.id).id;
  p.cards = ['exact'];
  const smart = p.stats.smart;
  act(g, p.id, { type: 'useCard', index: 0, value: 2 });
  act(g, p.id, { type: 'roll' });
  assert.notEqual(p.pos, practice.id);
  assert.ok(p.stats.smart > smart);

  while (g.pending.src !== 'career') advance(g);
  const student = P(g, g.pending.pid);
  const social = student.stats.social;
  act(g, student.id, { type: 'choose', index: g.pending.options.findIndex(o => o.value === 'social') });
  assert.equal(student.stats.social, Math.min(12, social + 2));
});

test('추천서로 도전형 직업에 지원하면 입직 룰렛 없이 두 번째 직급이 확정된다', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), 6);
  finishSetup(g);
  const p = P(g, g.pending.pid);
  p.stats = { smart: 6, social: 6, sense: 6, body: 6 };
  p.cards = ['referral'];
  const spins = g.rng.n;
  act(g, p.id, { type: 'useCard', index: 0 });
  const index = g.pending.options.findIndex(o => o.value === 'idol');
  assert.equal(g.pending.options[index].startingRank, '신인');
  assert.equal(g.pending.options[index].prob, undefined);
  act(g, p.id, { type: 'choose', index });
  assert.deepEqual([p.job.id, p.job.rank, jobSalary(p)], ['idol', 1, 46]);
  assert.equal(g.rng.n, spins);
});

test('갈림길 예측은 목적지, 필수 정지, 다음 선택을 구분한다', () => {
  const board = { nodes: {
    a: { id: 'a', next: ['b', 's'] }, b: { id: 'b', next: ['c'] },
    c: { id: 'c', next: ['s', 't'] }, s: { id: 's', stop: true, next: ['t'] }, t: { id: 't', stop: true, next: [] },
  } };
  assert.deepEqual(branchPreview(board, 'a', 'b', 2), { path: ['a', 'b', 'c'], end: 'c', remaining: 0, kind: 'land' });
  assert.deepEqual(branchPreview(board, 'a', 'b', 6), { path: ['a', 'b', 'c'], end: 'c', remaining: 4, kind: 'branch' });
  assert.deepEqual(branchPreview(board, 'a', 's', 6), { path: ['a', 's'], end: 's', remaining: 5, kind: 'stop' });
});

test('성인기 직업·인연 경로는 6칸이며 마지막 핵심 칸에 큰 이동도 멈춘다', () => {
  const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), 2);
  for (const fork of Object.values(g.board.nodes).filter(n => n.branch?.some(b => b.label === '일 중심 길'))) {
    for (const [i, type] of ['job', 'love'].entries()) {
      const route = branchPreview(g.board, fork.id, fork.branch[i].to, 10);
      assert.equal(route.path.length - 1, 6);
      assert.equal(route.kind, 'stop');
      assert.equal(g.board.nodes[route.end].type, type);
      assert.equal(route.remaining, 4);
    }
  }
});

test('정치인 동시 지원은 돌림판으로 한 명을 뽑고 3턴 간격 선거를 거쳐 대통령 정책을 실행한다', () => {
  // 성인 출발 방에서 양쪽 모두 정치인 자격을 갖춘 배경을 선택
  const adult = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], { ...presetSettings('long'), startStage: 'adult' }, 13);
  for (const id of ['a', 'b']) act(adult, id, { type: 'simul', index: 3 });
  for (const id of ['a', 'b']) {
    const index = adult.pending.perPlayer[id].findIndex(o => o.value === 'politician');
    act(adult, id, { type: 'simul', index });
  }
  const elected = adult.players.filter(p => p.job.id === 'politician');
  assert.equal(elected.length, 1);
  assert.ok(adult.log.some(l => l.text === '정치인 동시 지원 선발 결과'));
  const candidate = elected[0];
  const voter = adult.players.find(p => p !== candidate);
  finishSetup(adult);
  candidate.job.xp = 2;
  for (let i = 0; i < 4; i++) {
    const next = candidate.job.electionAt;
    assert.equal(next, (i + 1) * 3);
    candidate.turns = next;
    adult.turnIdx = adult.order.indexOf(voter.id);
    adult.pending = { kind: 'confirm', pid: voter.id };
    act(adult, voter.id, { type: 'confirm' });
    assert.equal(adult.pending.sub, 'election');
    assert.deepEqual(awaiting(adult), [voter.id]);
    // 고정 시드로 동일한 높은 수가 나오게 해 표와 성과가 적용된 승급 경로를 검증
    adult.rng.s = 1;
    act(adult, voter.id, { type: 'simul', index: 0 });
    assert.equal(candidate.job.rank, i + 1);
  }
  assert.equal(adult.pending.src, 'policy');
  const before = voter.stats.smart;
  act(adult, candidate.id, { type: 'choose', index: 1 });
  assert.equal(voter.stats.smart, before + 1);
  assert.equal(candidate.job.electionAt, 15);
});

test('직장과 위기 칸의 사건은 해당 직업에 맞고 축적형 과제로 성과를 얻는다', () => {
  for (const tile of ['job', 'risk']) {
    const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), 12);
    finishSetup(g);
    const p = P(g, g.pending.pid);
    const nodes = Object.values(g.board.nodes);
    p.pos = nodes.find(n => n.next.length === 1 && g.board.nodes[n.next[0]].type === tile).id;
    p.job = { id: 'developer', rank: 0, xp: 0, fails: 0 };
    p.cards = ['exact'];
    act(g, p.id, { type: 'useCard', index: 0, value: 1 });
    act(g, p.id, { type: 'roll' });
    if (tile === 'risk') {
      assert.equal(g.pending.eventId, 'risk_developer');
      assert.match(g.pending.title, /서비스 장애/);
    } else {
      assert.ok(['work_developer', 'j_dev_launch'].includes(g.pending.eventId));
      advance(g);
      assert.ok(p.job.xp > 0);
    }
  }
});

test('드문 선수 위기에서 낮은 판정으로 은퇴하면 새 직업을 첫 직급에서 시작한다', () => {
  let game, player;
  for (let seed = 1; seed <= 50; seed++) {
    const g = createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], presetSettings('short'), seed);
    finishSetup(g);
    const p = P(g, g.pending.pid);
    const nodes = Object.values(g.board.nodes);
    const predecessor = nodes.find(n => n.stage === 'early' && n.next.length === 1 && g.board.nodes[n.next[0]].type === 'risk');
    if (!predecessor) continue;
    p.pos = predecessor.id;
    p.stats = { smart: 6, body: 6, sense: 6, social: 6 };
    p.job = { id: 'baseball', rank: 3, xp: 6, fails: 0 };
    p.cards = ['exact'];
    act(g, p.id, { type: 'useCard', index: 0, value: 1 });
    act(g, p.id, { type: 'roll' });
    if (g.pending.eventId === 'risk_sports_career') { game = g; player = p; break; }
  }
  assert.ok(game);
  game.rng.s = 0;
  act(game, player.id, { type: 'choose', index: 1 });
  assert.equal(player.job, null);
  assert.equal(player.retired, undefined);
  assert.equal(game.pending.src, 'job');
  assert.match(game.pending.options.find(o => o.value === 'baseball').disabled, /은퇴/);
  const office = game.pending.options.findIndex(o => o.value === 'office');
  act(game, player.id, { type: 'choose', index: office });
  assert.deepEqual([player.job.id, player.job.rank], ['office', 0]);
});

test('조기 완주 보상은 2~12명에서 도착 순을 따르고 오래 기다려도 260을 넘지 않는다', () => {
  for (let n = 2; n <= 12; n++) {
    const g = createGame(Array.from({ length: n }, (_, i) => ({ id: String(i), name: String(i) })), presetSettings('short'), 6);
    g.players.forEach((p, i) => { p.finishOrder = i + 1; p.finishRound = 10 + i * 20; });
    const sums = g.players.map(p => { const { place, waiting } = completionAwards(g, p); return place + waiting; });
    assert.equal(sums[0], 260);
    assert.equal(sums.at(-1), 0);
    assert.ok(sums.every((total, i) => !i || total < sums[i - 1]));
    g.players.forEach(p => { p.finishRound = 10; });
    assert.ok(g.players.every(p => completionAwards(g, p).waiting === 0));
  }
});

test('같은 초기 능력에서 서로 다른 진로·전략이 다른 결과로 이어짐', () => {
  const styles = new Set();
  const jobs = new Set();
  for (let s = 0; s < 30; s++) {
    const { g } = playToEnd(4, presetSettings('standard'), 300 + s, { style: (pid) => ['random', 'money', 'love', 'default'][Number(pid.slice(1))] });
    for (const p of g.players) { if (p.retiredJob) jobs.add(p.retiredJob.id); styles.add(`${p.relation.state}`); }
  }
  assert.ok(jobs.size >= 8, `직업 다양성 ${jobs.size}`);
  assert.ok(styles.has('married') && styles.has('single'));
});

test('예상 플레이타임은 인원·길이에 따라 증가', () => {
  const a = estimateMinutes(presetSettings('short'), 2), b = estimateMinutes(presetSettings('long'), 12);
  assert.ok(b.low > a.high);
});
