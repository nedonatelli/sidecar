/**
 * A command's captured output, bounded at `max` characters however long the
 * command runs. Shared by ShellSession and the VS Code terminal executor: the
 * terminal path had no cap, so `run_command("yes")` grew one string for up to
 * 30 minutes until V8's string limit threw (#565).
 *
 * Over the cap, the first half is kept and the rest is the most recent ~30%,
 * from a ring that tracks the true tail however many times the buffer has been
 * cut. Errors and exit diagnostics live in a command's last output, which a
 * plain `output.slice(-n)` lost after the first cut. A failed command that was
 * cut shows only its last ~80% instead: there, the end is what matters.
 */
export class CappedOutput {
  private output = '';
  private tailRing = '';
  private failureTailRing = '';
  private total = 0;
  private truncated = false;
  private readonly tailMax: number;
  private readonly failureTailMax: number;

  constructor(private readonly max: number) {
    this.tailMax = Math.floor(max * 0.3);
    this.failureTailMax = Math.floor(max * 0.8);
  }

  append(text: string): void {
    if (!text) return;
    this.output += text;
    this.total += text.length;
    this.tailRing = (this.tailRing + text).slice(-this.tailMax);
    this.failureTailRing = (this.failureTailRing + text).slice(-this.failureTailMax);
    if (this.output.length > this.max) {
      this.truncated = true;
      this.output =
        this.output.slice(0, Math.floor(this.max * 0.5)) +
        '\n\n... (output truncated, ' +
        this.total +
        ' chars total — middle dropped, head and most-recent tail preserved) ...\n\n' +
        this.tailRing;
    }
  }

  /** The output to report for a command that exited with `exitCode`. */
  result(exitCode: number): string {
    if (this.truncated && exitCode !== 0) {
      return (
        `... (command exited ${exitCode}; head dropped, showing last ${this.failureTailRing.length} of ${this.total} chars) ...\n\n` +
        this.failureTailRing
      );
    }
    return this.output;
  }
}
