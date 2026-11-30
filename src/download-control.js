/** Pause at the next I/O boundary without discarding already written data. */
export class DownloadControl extends EventTarget {
    controller = new AbortController();
    paused = false;

    get signal() {
        return this.controller.signal;
    }

    setPaused(paused) {
        if (this.paused === paused || this.signal.aborted) return;
        this.paused = paused;
        this.dispatchEvent(new Event('change'));
    }

    cancel() {
        this.controller.abort();
        this.dispatchEvent(new Event('change'));
    }

    async wait() {
        while (this.paused && !this.signal.aborted) {
            await new Promise(resolve => this.addEventListener('change', resolve, { once: true }));
        }
        this.signal.throwIfAborted();
    }
}
