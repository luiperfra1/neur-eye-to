import type { ConversationAdapter, AdapterEvent } from './adapter';
import type { PromptBundle } from '../prompts';

/** Technical simulator. No clinical questions, audio capture, AI calls or scoring. */
export class MockAdapter implements ConversationAdapter {
  private emit: (event: AdapterEvent) => void = () => {};
  private generation = 0;
  private stopped = false;
  private paused = false;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private settle: (() => void) | null = null;
  constructor(private delay = 450) {}
  async initialize(context: PromptBundle, emit: (event: AdapterEvent) => void) {
    this.emit = emit;
    // A protocol session speaks only its scripted utterances.
    if (context.protocol.mode !== 'protocol')
      emit({
        type: 'message',
        text: 'Hola. Esta es una demostración técnica de NEUR-EYE TOS. No vamos a realizar una escala clínica. Puedes escribir «continuar» para comprobar el intercambio de mensajes.',
      });
    emit({ type: 'state', state: 'listening' });
  }
  private wait() {
    return new Promise<void>((resolve) => {
      this.settle = resolve;
      this.pending = setTimeout(() => {
        this.pending = null;
        this.settle = null;
        resolve();
      }, this.delay);
    });
  }
  private cancel() {
    this.generation++;
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    this.settle?.();
    this.settle = null;
  }
  async send(_text: string) {
    if (this.stopped || this.paused) return;
    const generation = ++this.generation;
    this.emit({ type: 'state', state: 'processing' });
    await this.wait();
    if (this.stopped || this.paused || generation !== this.generation) return;
    this.emit({ type: 'state', state: 'speaking' });
    await this.wait();
    if (this.stopped || this.paused || generation !== this.generation) return;
    this.emit({
      type: 'message',
      text: 'Mensaje recibido en el simulador. No se ha interpretado ni puntuado tu respuesta. La terapeuta puede pausar, reanudar o finalizar esta demostración cuando lo necesite.',
    });
    this.emit({ type: 'state', state: 'listening' });
  }
  async pause() {
    this.paused = true;
    this.cancel();
  }
  async resume() {
    if (this.stopped) return;
    this.paused = false;
    this.emit({ type: 'state', state: 'listening' });
  }
  async reconnect() {
    await this.resume();
  }
  async stop() {
    this.stopped = true;
    this.cancel();
    this.emit = () => {};
  }
  async simulateFailure() {
    this.paused = true;
    this.cancel();
    this.emit({ type: 'error', code: 'SIMULATED_DISCONNECTION' });
  }
}
