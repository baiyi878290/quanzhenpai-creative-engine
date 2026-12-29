import process from 'node:process';
import readline from 'node:readline';

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);

export const c = {
  bold: paint('1'),
  dim: paint('2'),
  red: paint('31'),
  green: paint('32'),
  yellow: paint('33'),
  blue: paint('34'),
  magenta: paint('35'),
  cyan: paint('36'),
  gray: paint('90'),
};

export interface IO {
  readonly isTTY: boolean;
  ask(question: string): Promise<string>;
  print(text: string): void;
  close(): void;
}

export function createIO(): IO {
  const isTTY = Boolean(process.stdin.isTTY);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: isTTY });

  return {
    isTTY,
    ask: (question: string) => new Promise<string>((resolve) => rl.question(question, resolve)),
    print: (text: string) => process.stdout.write(`${text}\n`),
    close: () => rl.close(),
  };
}
