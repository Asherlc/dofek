import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { vi } from "vitest";

interface SimulatedDecoder {
  acknowledgements: string[];
  child: EventEmitter & {
    stdin: Writable;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: CallableVitestMock;
  };
  finish: (code?: number) => void;
  send: (message: unknown) => void;
  sendLine: (line: string) => void;
  waitForAcknowledgement: (count: number) => Promise<void>;
}

export function simulatedDecoder(acknowledgementError?: Error): SimulatedDecoder {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const acknowledgementEvents = new EventEmitter();
  const acknowledgements: string[] = [];
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      acknowledgements.push(chunk.toString());
      acknowledgementEvents.emit("acknowledgement");
      callback(acknowledgementError);
    },
  });
  stdin.on("error", () => undefined);
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    kill: vi.fn(() => {
      stdout.end();
      queueMicrotask(() => child.emit("exit", null, "SIGKILL"));
      return true;
    }),
  });
  return {
    acknowledgements,
    child,
    finish: (code = 0) => {
      stdout.end();
      queueMicrotask(() => child.emit("exit", code, null));
    },
    send: (message) => stdout.write(`${JSON.stringify(message)}\n`),
    sendLine: (line) => stdout.write(`${line}\n`),
    waitForAcknowledgement: async (count) => {
      while (acknowledgements.length < count) {
        await new Promise<void>((resolvePromise) => {
          acknowledgementEvents.once("acknowledgement", resolvePromise);
        });
      }
    },
  };
}
