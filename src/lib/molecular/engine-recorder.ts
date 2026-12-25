// MolVision 画布 WebM 视频录制控制器（从 engine.ts 抽离）

export class EngineRecorderController {
  private recorder: MediaRecorder | null = null
  private stream: MediaStream | null = null
  private chunks: Blob[] = []
  private startT = 0
  private resolveStop: ((blob: Blob | null) => void) | null = null

  constructor(private readonly getCanvas: () => HTMLCanvasElement) {}

  get isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === 'recording'
  }

  get recordingElapsed(): number {
    return this.isRecording ? (performance.now() - this.startT) / 1000 : 0
  }

  /** 开始录制画布（默认 30fps / 16Mbps 高清 WebM）；返回是否成功 */
  startRecording(fps = 30, bitrate = 16_000_000): boolean {
    if (this.isRecording) return true
    try {
      const stream = this.getCanvas().captureStream(fps)
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find(m => MediaRecorder.isTypeSupported(m))
      if (!mime) {
        stream.getTracks().forEach(t => t.stop())
        return false
      }
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate })
      this.chunks = []
      rec.ondataavailable = e => {
        if (e.data.size > 0) this.chunks.push(e.data)
      }
      rec.start(250)
      this.recorder = rec
      this.stream = stream
      this.startT = performance.now()
      return true
    } catch {
      return false
    }
  }

  /** 停止录制并返回 WebM Blob（未在录制返回 null） */
  stopRecording(): Promise<Blob | null> {
    const rec = this.recorder
    if (!rec || rec.state !== 'recording') return Promise.resolve(null)
    return new Promise(resolve => {
      this.resolveStop = resolve
      rec.onstop = () => {
        const blob = this.chunks.length ? new Blob(this.chunks, { type: 'video/webm' }) : null
        this.recorder = null
        this.resolveStop = null
        this.stream?.getTracks().forEach(t => t.stop())
        this.stream = null
        resolve(blob)
      }
      rec.stop()
    })
  }

  dispose(): void {
    if (this.recorder && this.recorder.state === 'recording') {
      try { this.recorder.stop() } catch { /* ignore */ }
    }
    this.stream?.getTracks().forEach(t => t.stop())
    this.stream = null
    this.recorder = null
    this.resolveStop = null
    this.chunks = []
  }
}
