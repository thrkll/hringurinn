/**
 * Photo mode: hides the HUD and overlays (CSS class `photo-mode` on <body>) and saves PNG
 * screenshots. The canvas is read right after a render in the same frame, so the renderer does
 * not need `preserveDrawingBuffer` (which would cost performance every frame).
 */
export class PhotoMode {
  active = false;
  private capturePending = false;

  toggle(): boolean {
    this.active = !this.active;
    document.body.classList.toggle('photo-mode', this.active);
    return this.active;
  }

  /** Saves a screenshot after the next render. */
  requestCapture(): void {
    this.capturePending = true;
  }

  /** Call right after rendering the frame. */
  afterRender(canvas: HTMLCanvasElement): void {
    if (!this.capturePending) return;
    this.capturePending = false;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `iceland-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }, 'image/png');
  }
}
