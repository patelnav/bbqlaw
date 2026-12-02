import { formatTempTenths } from './temperature';

test.each([
  [73.8, false, '73.8'],
  [74, false, '74.0'],
  [73.8, true, '23.2'],
  [73.85, false, '73.9'],
  [-73.85, false, '-73.9'],
  [14, true, '-10.0'],
  [null, false, '—'],
  [null, true, '—'],
])('formats %s to tenths (celsius: %s)', (fahrenheit, celsius, expected) => {
  expect(formatTempTenths(fahrenheit, celsius)).toBe(expected);
});
