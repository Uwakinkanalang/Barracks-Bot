import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCard, hasBingo } from '../src/services/barracksBingoService.js';

test('generates a valid 5x5 card with a FREE center', () => {
  const card = makeCard();
  assert.equal(card.length, 5);
  for (const row of card) assert.equal(row.length, 5);
  assert.equal(card[2][2], 'FREE');
  const ranges = [[1,15],[16,30],[31,45],[46,60],[61,75]];
  for (let col=0; col<5; col++) {
    const values = card.map(row => row[col]).filter(value => value !== 'FREE');
    assert.equal(new Set(values).size, col === 2 ? 4 : 5);
    for (const value of values) {
      assert.ok(value >= ranges[col][0] && value <= ranges[col][1]);
    }
  }
});

test('does not report a win before a complete line is called', () => {
  const card = [
    [1,16,31,46,61],
    [2,17,32,47,62],
    [3,18,'FREE',48,63],
    [4,19,34,49,64],
    [5,20,35,50,65]
  ];
  assert.equal(hasBingo(card, [1,16,31,46]), false);
});

test('detects horizontal, vertical, and diagonal wins', () => {
  const card = [
    [1,16,31,46,61],
    [2,17,32,47,62],
    [3,18,'FREE',48,63],
    [4,19,34,49,64],
    [5,20,35,50,65]
  ];
  assert.equal(hasBingo(card, [1,16,31,46,61]), true);
  assert.equal(hasBingo(card, [1,2,3,4,5]), true);
  assert.equal(hasBingo(card, [1,17,49,65]), true);
  assert.equal(hasBingo(card, [61,47,19,5]), true);
});

test('detects full house', () => {
  const card = [
    [1,16,31,46,61],
    [2,17,32,47,62],
    [3,18,'FREE',48,63],
    [4,19,34,49,64],
    [5,20,35,50,65]
  ];
  const called = card.flat().filter(value => value !== 'FREE');
  assert.equal(hasBingo(card, called), true);
});

test('generates distinct numbers across all five columns', () => {
  for (let attempt = 0; attempt < 250; attempt++) {
    const card = makeCard();
    const numbers = card.flat().filter(value => value !== 'FREE');
    assert.equal(numbers.length, 24);
    assert.equal(new Set(numbers).size, 24);
    assert.ok(numbers.every(value => Number.isInteger(value) && value >= 1 && value <= 75));
  }
});

test('FREE center counts toward both diagonals without being called', () => {
  const card = [
    [1,16,31,46,61],
    [2,17,32,47,62],
    [3,18,'FREE',48,63],
    [4,19,34,49,64],
    [5,20,35,50,65]
  ];
  assert.equal(hasBingo(card, [1,17,49,65]), true);
  assert.equal(hasBingo(card, [61,47,19,5]), true);
});
