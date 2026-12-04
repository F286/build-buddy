// Hands raw microphone samples to the page in ~20 ms batches while recording.
// Between recordings it keeps a rolling half-second preroll and the room noise floor inside the
// audio thread, so normal play has zero main-thread wakeups or allocations from the microphone.
// While Sparky is speaking (and briefly after), preroll & floor tracking pause so Sparky's own
// voice is never captured into the kid's recording.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(1024);
    this.n = 0;
    this.recording = false;
    this.speaking = false;
    this.coolChunks = 0;
    this.skipChunks = 0;
    this.floor = 0.002;
    this.ring = Array.from({ length: 24 }, () => new Float32Array(1024));
    this.head = 0;
    this.count = 0;
    this.port.onmessage = e => {
      const msg = e.data;
      if (msg?.type === 'speaking') {
        this.speaking = Boolean(msg.on);
        this.count = 0;
        if (!this.speaking) this.coolChunks = 8; // (~170 ms acoustic tail after Sparky stops)
      } else if (msg?.type === 'start') {
        this.recording = true;
        this.skipChunks = msg.skip || 0;
        const preroll = [];
        if (msg.preroll !== false && !this.speaking && this.coolChunks === 0) {
          const start = (this.head - this.count + this.ring.length) % this.ring.length;
          for (let i = 0; i < this.count; i++) preroll.push(this.ring[(start + i) % this.ring.length].slice(0));
        }
        this.coolChunks = 0;
        this.count = 0;
        this.port.postMessage({ preroll, floor: this.floor, gen: msg.gen }, preroll.map(b => b.buffer));
      } else if (msg === 'stop') {
        this.recording = false;
        this.skipChunks = 0;
      }
    };
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.n = 0;
          if (this.recording) {
            if (this.skipChunks > 0) {
              this.skipChunks--;
            } else {
              const out = this.buf.slice(0);
              this.port.postMessage(out, [out.buffer]);
            }
          } else if (this.speaking) {
            // (Skip Sparky's own speech so it neither enters preroll nor skews the noise floor.)
          } else if (this.coolChunks > 0) {
            this.coolChunks--;
          } else {
            let sum = 0;
            for (let j = 0; j < this.buf.length; j++) sum += this.buf[j] * this.buf[j];
            const rms = Math.sqrt(sum / this.buf.length);
            const loud = rms > Math.min(Math.max(0.006, this.floor * 4), 0.03);
            if (!loud) this.floor = this.floor * 0.985 + rms * 0.015;
            this.ring[this.head].set(this.buf);
            this.head = (this.head + 1) % this.ring.length;
            if (this.count < this.ring.length) this.count++;
          }
        }
      }
    }
    return true;
  }
}

registerProcessor('recorder', Recorder);
