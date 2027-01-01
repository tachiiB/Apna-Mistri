import { AudioLink, type AudioDevice, type IceServer, type Candidate } from './audio';

export type CallStatus = 'ringing' | 'calling' | 'connecting' | 'connected';
export type View = { status: CallStatus; muted: boolean; speakerOn: boolean; started: number };
type Frame = { type: string; bookingId?: string; callId?: string; reason?: string;
  sdp?: string; candidate?: Candidate; iceServers?: IceServer[] };
type Session = {
  bookingId: string; id?: string; incoming: boolean; view: View;
  media?: AudioLink; pending: Promise<void>; fallback?: () => void;
  timeout?: ReturnType<typeof setTimeout>;
};

export class CallClient {
  private socket?: WebSocket;
  private ready = false;
  private token = '';
  private retry?: ReturnType<typeof setTimeout>;
  private backoff = 1000;
  private call?: Session;
  incoming: (bookingId: string) => boolean = () => false;
  changed?: (state: View | null) => void;

  constructor(private open: (token: string) => WebSocket, private device: AudioDevice) {}

  // The auth provider owns renewal. Refresh this socket without moving its call to a sibling.
  authenticate(token: string) {
    if (!token) return this.stop();
    if (token === this.token) return;
    this.token = token;
    if (this.ready) this.send({ type: 'call:reauth', accessToken: token });
    else if (!this.socket) this.connect();
  }

  private connect() {
    clearTimeout(this.retry);
    const initial = this.token;
    const socket = this.socket = this.open(initial);
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      let frame: Frame;
      try { frame = JSON.parse(String(data)); } catch { return; }
      if (frame?.type === 'call:ready') {
        this.ready = true;
        this.backoff = 1000;
        if (initial !== this.token) this.send({ type: 'call:reauth', accessToken: this.token });
      } else if (frame?.type) this.receive(frame);
    };
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.ready = false;
      this.finish();
      if (this.token) {
        this.retry = setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 15000);
      }
    };
  }

  private send(frame: object) {
    if (this.ready && this.socket?.readyState === 1) this.socket.send(JSON.stringify(frame));
  }

  private session(bookingId: string, incoming: boolean, id?: string): Session {
    const view: View = { status: incoming ? 'ringing' : 'calling', muted: false, speakerOn: false, started: 0 };
    return { bookingId, incoming, id, view, pending: Promise.resolve() };
  }

  private update(change: Partial<View>) {
    if (!this.call) return;
    Object.assign(this.call.view, change);
    this.changed?.(this.call.view);
  }

  // Only an outgoing call can choose the dialer, before the other party has rung.
  async dial(bookingId: string, fallback: () => void) {
    if (this.call) return;
    if (!this.ready || this.socket?.readyState !== 1) return fallback();
    const call = this.call = this.session(bookingId, false);
    call.fallback = fallback;
    this.changed?.(call.view);
    const granted = await this.device.permission().catch(() => false);
    if (this.call !== call) return;
    if (!granted) return this.finish();
    this.send({ type: 'call:invite', bookingId });
    call.timeout = setTimeout(() => this.end(), 35000);
  }

  ringing(bookingId: string) {
    const call = this.call;
    return call?.incoming && call.bookingId === bookingId ? call.view : null;
  }

  async answer() {
    const call = this.call;
    if (!call || call.view.status !== 'ringing') return;
    this.update({ status: 'connecting' });
    const granted = await this.device.permission().catch(() => false);
    if (this.call !== call) return;
    if (!granted) {
      this.send({ type: 'call:reject', callId: call.id });
      return this.finish();
    }
    this.send({ type: 'call:accept', callId: call.id });
  }

  private receive(m: Frame) {
    if (m.type === 'call:invite' && m.callId && m.bookingId) {
      if (this.call) return this.send({ type: 'call:reject', callId: m.callId });
      this.call = this.session(m.bookingId, true, m.callId);
      if (!this.incoming(m.bookingId)) this.end();
      return;
    }
    const call = this.call;
    if (m.type === 'call:error') {
      if (m.reason === 'unauthorized') { this.socket?.close(); return; }
      if (m.reason === 'offline' && call && !call.id && call.fallback) {
        const dial = call.fallback;
        this.finish(false);
        return dial();
      }
      if (call) this.end();
      return;
    }
    if (m.type === 'call:ringing') {
      if (!call || call.incoming || call.bookingId !== m.bookingId)
        return this.send({ type: 'call:hangup', callId: m.callId });
      call.id = m.callId;
      return;
    }
    if (!call?.id || call.id !== m.callId || call.bookingId !== m.bookingId) return;
    if (m.type === 'call:ended') return this.finish();
    // Serialize SDP and ICE per call. Hangup never waits for a mic prompt or SDP operation.
    call.pending = call.pending.then(async () => {
      if (this.call !== call) return;
      if (m.type === 'call:accepted' && !call.media) {
        clearTimeout(call.timeout);
        call.timeout = setTimeout(() => this.end(), 30000);
        this.update({ status: 'connecting' });
        const link = call.media = new AudioLink(this.device,
          frame => { if (this.call === call) this.send({ ...frame, callId: call.id }); },
          () => {
            if (this.call !== call) return;
            clearTimeout(call.timeout);
            this.update({ status: 'connected', started: call.view.started || Date.now() });
          },
          () => { if (this.call === call) this.end(); });
        await link.open(m.iceServers ?? [], !call.incoming, call.view);
      } else if (m.type === 'call:ice' && m.candidate) {
        await call.media?.candidate(m.candidate);
      } else if (m.type === (call.incoming ? 'call:offer' : 'call:answer') && m.sdp) {
        await call.media?.description(call.incoming ? 'offer' : 'answer', m.sdp);
      }
    }).catch(() => { if (this.call === call) this.end(); });
  }

  toggleMute() {
    if (!this.call) return;
    const muted = !this.call.view.muted;
    this.call.media?.mute(muted);
    this.update({ muted });
  }

  toggleSpeaker() {
    if (!this.call) return;
    const speakerOn = !this.call.view.speakerOn;
    this.call.media?.speaker(speakerOn);
    this.update({ speakerOn });
  }

  end() {
    const call = this.call;
    if (call?.id) this.send({ type: call.view.status === 'ringing' ? 'call:reject' : 'call:hangup', callId: call.id });
    this.finish();
  }

  private finish(notify = true) {
    const current = this.call;
    if (!current) return;
    this.call = undefined;
    clearTimeout(current.timeout);
    current.media?.close();
    if (notify) this.changed?.(null);
  }

  stop() {
    this.token = '';
    clearTimeout(this.retry);
    this.ready = false;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.finish(false);
  }
}
