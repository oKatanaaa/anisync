/** Viewer-local positioning of soft subtitles, inside the fullscreen stage. */
export class SubtitlePosition {
  constructor(stage, video) {
    this.stage = stage;
    this.video = video;
    this.box = document.createElement('div');
    this.box.className = 'subtitle-position hidden';
    this.box.tabIndex = 0;
    this.box.setAttribute('role', 'group');
    this.box.setAttribute('aria-label', 'Subtitle position. Drag or use arrow keys to move.');
    this.box.title = 'Drag to move subtitles · arrow keys to adjust';
    stage.append(this.box);
    this.render = this.render.bind(this);
    this.resize = new ResizeObserver(() => this.layout());
    this.resize.observe(stage);
    this.resize.observe(this.box);
    this.box.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.stopPropagation();
      this.box.focus({ preventScroll: true });
      this.box.setPointerCapture(event.pointerId);
      const rect = stage.getBoundingClientRect();
      this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
        left: this.position.x, bottom: this.position.y, width: rect.width, height: rect.height };
      this.box.classList.add('dragging');
    });
    this.box.addEventListener('pointermove', (event) => {
      if (this.drag?.id !== event.pointerId) return;
      event.stopPropagation();
      const start = this.drag;
      this.position.x = start.left + (event.clientX - start.x) / start.width * 100;
      this.position.y = start.bottom + (event.clientY - start.y) / start.height * 100;
      this.layout();
    });
    const finish = () => {
      if (!this.drag) return;
      this.drag = null;
      this.box.classList.remove('dragging');
      this.save();
      this.render();
    };
    this.box.addEventListener('pointerup', finish);
    this.box.addEventListener('pointercancel', finish);
    this.box.addEventListener('lostpointercapture', finish);
    for (const name of ['click', 'dblclick']) this.box.addEventListener(name, (event) => event.stopPropagation());
    this.box.addEventListener('keydown', (event) => {
      const move = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!move) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? 5 : 1;
      this.position.x += move[0] * step;
      this.position.y += move[1] * step;
      this.layout();
      this.save();
    });
  }

  select(mediaId) {
    if (this.mediaId === mediaId) return;
    this.bind(null);
    this.mediaId = mediaId;
    this.position = { x: 50, y: 88, enabled: false };
    try {
      const saved = JSON.parse(localStorage.getItem(`anisync:subtitle-position:${mediaId}`));
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        this.position = { x: saved.x, y: saved.y, enabled: Boolean(saved.enabled) };
      }
    } catch { /* unavailable storage */ }
  }

  get enabled() { return Boolean(this.position?.enabled); }

  enable(value) {
    this.position.enabled = value;
    this.save();
    this.render();
  }

  reset() {
    this.position = { x: 50, y: 88, enabled: true };
    this.save();
    this.render();
  }

  save() {
    try { localStorage.setItem(`anisync:subtitle-position:${this.mediaId}`, JSON.stringify(this.position)); }
    catch { /* unavailable storage */ }
  }

  bind(track) {
    if (this.track) {
      this.track.removeEventListener('cuechange', this.render);
      this.track.mode = 'disabled';
    }
    this.track = track;
    if (track) track.addEventListener('cuechange', this.render);
    this.render();
  }

  render() {
    if (this.track) this.track.mode = this.enabled ? 'hidden' : 'showing';
    const cues = this.enabled ? [...(this.track?.activeCues || [])] : [];
    this.box.classList.toggle('hidden', !cues.length && !this.drag);
    // Keep the drag target stable if the spoken line changes mid-gesture.
    if (!cues.length && this.drag) return;
    this.box.replaceChildren(...cues.map((cue) => {
      const line = document.createElement('div');
      line.append(cue.getCueAsHTML());
      return line;
    }));
    this.layout();
  }

  layout() {
    const width = this.stage.clientWidth;
    const height = this.stage.clientHeight;
    if (!this.position || !width || !height) return;
    // Percentages survive fullscreen and sidebar changes; bound the whole text.
    const half = Math.min(50, (this.box.offsetWidth / 2 + 8) / width * 100);
    const top = Math.min(98, (this.box.offsetHeight + 8) / height * 100);
    this.position.x = Math.max(half, Math.min(100 - half, this.position.x));
    this.position.y = Math.max(top, Math.min(98, this.position.y));
    this.box.style.left = `${this.position.x}%`;
    this.box.style.top = `${this.position.y}%`;
  }
}
