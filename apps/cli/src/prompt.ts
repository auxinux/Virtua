import * as readline from "readline";
import { Writable } from "stream";

/**
 * Ask one question. `hidden` keeps the answer off the screen: readline still
 * needs a real Writable to print to, even when nothing may be printed.
 */
export function prompt(question: string, hidden = false): Promise<string> {
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  if (hidden) process.stdout.write(question);
  const rl = readline.createInterface({
    input: process.stdin,
    output: hidden ? muted : process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  return new Promise<string>((resolve, reject) => {
    // Ctrl+C, Ctrl+D or the end of a piped input: without an answer the process
    // used to end silently with a success status.
    rl.once("close", () => {
      if (hidden) process.stdout.write("\n");
      reject(new Error("Cancelled: no answer given"));
    });
    rl.question(hidden ? "" : question, (answer) => {
      resolve(answer.trim());
      rl.close();
    });
  });
}
