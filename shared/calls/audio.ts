import type { MediaStream, RTCPeerConnection } from 'react-native-webrtc';

export type IceServer = { urls: string[]; username?: string; credential?: string };
export type Candidate = { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null };
export type AudioDevice = {
  permission(): Promise<boolean>;
  microphone(): Promise<MediaStream>;
  peer(servers: IceServer[]): RTCPeerConnection;
  route: Pick<typeof import('react-native-incall-manager').default, 'start' | 'stop' | 'setForceSpeakerphoneOn'>;
};

function release(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
  stream.release();
}

/** A single audio track and peer connection, allocated only after acceptance. */
export class AudioLink {
  private pc?: RTCPeerConnection;
  private stream?: MediaStream;
  private closed = false;
  private announced = false;
  private local: Candidate[] = [];
  private remote: Candidate[] = [];
  private reconnect?: ReturnType<typeof setTimeout>;

  constructor(private device: AudioDevice, private send: (frame: object) => void,
    private connected: () => void, private failed: () => void) {}

  async open(servers: IceServer[], caller: boolean, controls: { muted: boolean; speakerOn: boolean }) {
    const stream = await this.device.microphone();
    if (this.closed) return release(stream);
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('No microphone');
    track.enabled = !controls.muted;
    this.device.route.start({ media: 'audio' });
    if (controls.speakerOn) this.speaker(true);
    const pc = this.pc = this.device.peer(servers);
    pc.addEventListener('icecandidate', ({ candidate }) => {
      if (this.closed || !candidate?.candidate) return;
      if (!this.announced) this.local.push(candidate.toJSON());
      else this.send({ type: 'call:ice', candidate: candidate.toJSON() });
    });
    pc.addEventListener('connectionstatechange', () => {
      if (this.closed) return;
      clearTimeout(this.reconnect);
      switch (pc.connectionState) {
        case 'connected': this.connected(); break;
        case 'disconnected': this.reconnect = setTimeout(this.failed, 10000); break;
        case 'closed':
        case 'failed': this.failed(); break;
      }
    });
    pc.addTrack(track, stream);
    if (caller) await this.describe(pc, 'offer');
  }

  private async describe(pc: RTCPeerConnection, type: 'offer' | 'answer') {
    const description = type === 'offer' ? await pc.createOffer() : await pc.createAnswer();
    if (this.closed) return;
    await pc.setLocalDescription(description);
    if (this.closed) return;
    this.send({ type: 'call:' + type, sdp: description.sdp });
    this.announced = true;
    for (const candidate of this.local) this.send({ type: 'call:ice', candidate });
    this.local = [];
  }

  async description(type: 'offer' | 'answer', sdp: string) {
    const pc = this.pc;
    if (!pc || this.closed) return;
    await pc.setRemoteDescription({ type, sdp });
    if (this.closed) return;
    if (type === 'offer') await this.describe(pc, 'answer');
    for (const candidate of this.remote) {
      if (!this.closed) await pc.addIceCandidate(candidate);
    }
    this.remote = [];
  }

  async candidate(candidate: Candidate) {
    if (this.closed) return;
    if (this.pc?.remoteDescription) await this.pc.addIceCandidate(candidate);
    else this.remote.push(candidate);
  }

  mute(muted: boolean) {
    const track = this.stream?.getAudioTracks()[0];
    if (track) track.enabled = !muted;
  }

  speaker(on: boolean) {
    if (this.stream) this.device.route.setForceSpeakerphoneOn(on);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.reconnect);
    try { this.pc?.close(); } finally {
      if (this.stream) {
        try { release(this.stream); } finally { this.device.route.stop(); }
      }
    }
  }
}
