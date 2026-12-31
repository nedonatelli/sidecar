/**
 * Opt-in capture of what Ollama sent for a thinking-only turn (#672): a turn
 * that carried thinking but no reply text and no tool call. SideCar's own
 * parsing has already split such a turn into events by the time the loop sees
 * it, so the loop can't tell why the model stopped. This keeps the raw
 * `/api/chat` lines and the request that produced them.
 *
 * Off unless `SIDECAR_OLLAMA_RAW_CAPTURE_DIR` names a folder. Off, nothing is
 * kept in memory and nothing is written.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { StreamEvent } from './types.js';
import { logger } from '../system/logger.js';

let captureSeq = 0;

export class OllamaRawCapture {
  private readonly lines: string[] = [];
  private request: unknown;
  private url = '';
  private sawThinking = false;
  private sawText = false;
  private sawToolCall = false;
  private stopReason: string | undefined;
  private doneReason: string | undefined;
  private evalCount: number | undefined;
  private promptEvalCount: number | undefined;

  private constructor(
    private readonly dir: string,
    private readonly model: string,
  ) {}

  /** A capture for one request, or undefined when the variable is unset. */
  static fromEnv(model: string): OllamaRawCapture | undefined {
    const dir = process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR;
    return dir ? new OllamaRawCapture(dir, model) : undefined;
  }

  setRequest(url: string, body: unknown): void {
    this.url = url;
    this.request = body;
  }

  /** One NDJSON line as Ollama sent it, before any parsing. */
  record(line: string): void {
    this.lines.push(line);
  }

  observe(event: StreamEvent): void {
    switch (event.type) {
      case 'thinking':
        this.sawThinking = true;
        break;
      case 'text':
        if (event.text.trim()) this.sawText = true;
        break;
      case 'tool_use':
        this.sawToolCall = true;
        break;
      case 'usage':
        this.promptEvalCount = event.usage.inputTokens;
        this.evalCount = event.usage.outputTokens;
        break;
      case 'stop':
        this.stopReason = event.stopReason;
        this.doneReason = event.providerStopReason;
        break;
      case 'warning':
      case 'keepalive':
        break;
    }
  }

  /** True when the turn had thinking and nothing else. */
  get thinkingOnly(): boolean {
    return this.sawThinking && !this.sawText && !this.sawToolCall;
  }

  /** Writes the capture when the turn was thinking-only; returns the file, if any. */
  finish(): string | undefined {
    if (!this.thinkingOnly) return undefined;
    const file = path.join(this.dir, `ollama-raw-${Date.now()}-${process.pid}-${captureSeq++}.json`);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          capturedAt: new Date().toISOString(),
          model: this.model,
          url: this.url,
          stopReason: this.stopReason,
          doneReason: this.doneReason,
          evalCount: this.evalCount,
          promptEvalCount: this.promptEvalCount,
          request: this.request,
          chunks: this.lines,
        }),
      );
      return file;
    } catch (err) {
      logger.warn('[SideCar] Ollama raw capture: could not write', file, err);
      return undefined;
    }
  }
}
