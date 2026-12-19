import { createId } from '@coop/shared';
import type { InferenceWorkerRequest, InferenceWorkerResponse } from '../inference-worker';

type PendingGeneration = {
  resolve: (output: string) => void;
  reject: (error: Error) => void;
};

/**
 * Runs the agent's Transformers.js model in the inference worker.
 *
 * The agent lives in the offscreen document, which shares a thread with the sidepanel and popup.
 * Generating text on that thread freezes every open Coop page, and no timer can fire to stop it.
 */
export class AgentTransformersBridge {
  private worker: Worker | null = null;
  private loading: Promise<void> | null = null;
  private loaded = false;
  private failLoading: ((error: Error) => void) | null = null;
  private pending = new Map<string, PendingGeneration>();

  get ready() {
    return this.loaded;
  }

  get initializing() {
    return Boolean(this.loading) && !this.loaded;
  }

  load(): Promise<void> {
    if (this.loading) {
      return this.loading;
    }

    this.loading = new Promise<void>((resolve, reject) => {
      this.failLoading = reject;
      const workerUrl =
        typeof chrome !== 'undefined' && chrome.runtime?.getURL
          ? chrome.runtime.getURL('inference-worker.js')
          : 'inference-worker.js';
      const worker = new Worker(workerUrl, { type: 'module' });
      this.worker = worker;

      worker.onmessage = (event: MessageEvent<InferenceWorkerResponse>) => {
        if (this.worker !== worker) {
          return;
        }
        const message = event.data;
        if (message.type === 'status' && message.status === 'ready') {
          this.loaded = true;
          resolve();
        } else if (message.type === 'status' && message.status === 'failed') {
          this.stop(new Error(message.error ?? 'Local model failed to load.'));
        } else if (message.type === 'refine-result') {
          this.settle(message.id)?.resolve(message.output);
        } else if (message.type === 'refine-error') {
          this.settle(message.id)?.reject(new Error(message.error));
        }
      };
      worker.onerror = (event) => {
        if (this.worker === worker) {
          this.stop(new Error(event.message || 'Local model worker failed.'));
        }
      };

      this.post({ type: 'init', device: 'wasm' });
    });

    // A worker that cannot start rejects above without going through stop(); allow a later retry.
    this.loading.catch(() => {
      if (!this.loaded && !this.worker) {
        this.loading = null;
      }
    });
    return this.loading;
  }

  async generate(prompt: string, options: { maxTokens: number }): Promise<string> {
    await this.load();
    return new Promise<string>((resolve, reject) => {
      const id = createId('agent-generation');
      this.pending.set(id, { resolve, reject });
      this.post({
        type: 'refine',
        id,
        prompt,
        maxTokens: options.maxTokens,
        sampling: { temperature: 0.2, doSample: false },
      });
    });
  }

  /** Ends the worker, which is the only way to stop a generation that is already running. */
  teardown() {
    this.stop(new Error('Local model was stopped.'));
  }

  private stop(error: Error) {
    this.worker?.terminate();
    this.worker = null;
    this.loading = null;
    this.loaded = false;
    const failLoading = this.failLoading;
    this.failLoading = null;
    failLoading?.(error);
    for (const generation of this.pending.values()) {
      generation.reject(error);
    }
    this.pending.clear();
  }

  private settle(id: string) {
    const generation = this.pending.get(id);
    this.pending.delete(id);
    return generation;
  }

  private post(message: InferenceWorkerRequest) {
    this.worker?.postMessage(message);
  }
}
