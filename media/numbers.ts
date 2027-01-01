// Comparing and adding database numbers. A BIGINT or DECIMAL holds more digits
// than a JavaScript number, so what is shown must not go through one.
import type { Scalar } from '../src/types';

/** `digits × 10^-scale` */
interface Decimal {
  digits: bigint;
  scale: number;
}

/** No database number has a larger exponent, and text like `0e462097431` does. */
const MAX_EXPONENT = 400;

function toDecimal(value: Scalar): Decimal | undefined {
  const match = /^\s*([+-]?\d+)(?:\.(\d+))?(?:e([+-]?\d+))?\s*$/i.exec(String(value));
  const exponent = Number(match?.[3] ?? 0);
  if (!match || Math.abs(exponent) > MAX_EXPONENT) {
    return undefined;
  }
  const fraction = match[2] ?? '';
  const scale = fraction.length - exponent;
  const digits = BigInt(match[1] + fraction);
  return scale < 0 ? { digits: digits * 10n ** BigInt(-scale), scale: 0 } : { digits, scale };
}

/** The digits of a number that has `scale` or fewer decimals, as if it had them all. */
function digitsAt({ digits, scale }: Decimal, target: number): bigint {
  return digits * 10n ** BigInt(target - scale);
}

/** Order of two values by size, or undefined if one of them is not a number. */
export function compareNumbers(a: Scalar, b: Scalar): number | undefined {
  const left = toDecimal(a);
  const right = toDecimal(b);
  if (!left || !right) {
    return undefined;
  }
  // Only numbers that round to the same one need all their digits compared.
  const rounded = Number(a) - Number(b);
  if (rounded) {
    return rounded;
  }
  const scale = Math.max(left.scale, right.scale);
  const difference = digitsAt(left, scale) - digitsAt(right, scale);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export interface Totals {
  sum: string;
  average: string;
  min: string;
  max: string;
}

/** Sum, average, smallest and largest of the numbers in `values`, if there are any. */
export function totalsOf(values: Scalar[]): Totals | undefined {
  const numbers = values.flatMap((value) => {
    const decimal = toDecimal(value);
    return decimal ? [{ value, decimal }] : [];
  });
  if (numbers.length === 0) {
    return undefined;
  }

  const scale = numbers.reduce((most, { decimal }) => Math.max(most, decimal.scale), 0);
  let sum = 0n;
  let min = { value: numbers[0].value, digits: digitsAt(numbers[0].decimal, scale) };
  let max = min;
  for (const { value, decimal } of numbers) {
    const digits = digitsAt(decimal, scale);
    sum += digits;
    min = digits < min.digits ? { value, digits } : min;
    max = digits > max.digits ? { value, digits } : max;
  }

  // Doubles are not exact to begin with; DECIMALs arrive as text and are.
  const exact = numbers.every(({ value }) => typeof value === 'string' || Number.isInteger(value));
  const averageScale = Math.max(scale, 2);
  const average = format(
    divide(digitsAt({ digits: sum, scale }, averageScale), BigInt(numbers.length)),
    averageScale,
    exact,
  );
  return {
    sum: format(sum, scale, exact),
    average: scale === 0 ? average.replace(/\.00$/, '') : average,
    min: String(min.value),
    max: String(max.value),
  };
}

/** Rounds to the nearest, halves away from zero. */
function divide(value: bigint, by: bigint): bigint {
  const half = value < 0n ? -by : by;
  return (value * 2n + half) / (by * 2n);
}

function format(digits: bigint, scale: number, exact: boolean): string {
  const text = String(digits < 0n ? -digits : digits).padStart(scale + 1, '0');
  const whole = text.slice(0, text.length - scale);
  const plain = `${digits < 0n ? '-' : ''}${whole}${scale > 0 ? `.${text.slice(-scale)}` : ''}`;
  // 1e-300 written out is no help to anybody.
  return exact && plain.length <= 70 ? plain : String(Number(Number(plain).toPrecision(15)));
}
