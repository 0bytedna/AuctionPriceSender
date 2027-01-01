/**
 * WhatsApp client wrapper.
 *
 * Manages one persistent Baileys connection. Emits events:
 *   'qr'          (qrString)              — QR code to scan
 *   'connected'                           — fully authenticated
 *   'disconnected' (reason)               — lost connection (will attempt reconnect)
 *   'logged-out'                          — auth invalid, needs re-scan
 *
 * Call methods:
 *   await wa.connect()                    — starts the connection
 *   await wa.checkOnWhatsApp(phone)       — returns boolean
 *   await wa.sendText(phone, message)     — sends (throws on error)
 *   wa.state                              — 'disconnected' | 'connecting' | 'qr' | 'connected'
 *   wa.disconnect()                       — closes
 */

const { EventEmitter } = require('events');
const pino = require('pino');
const { MessageStore } = require('./messageStore');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

class WhatsAppClient extends EventEmitter {
  constructor({ authFolder, turso }) {
    super();
    this.turso = turso;
    this.authFolder = authFolder;
    this.sock = null;
    this.state = 'disconnected';
    this._reconnectTimer = null;
    this._generation = 0;
    this.messages = null;
  }

  async connect() {
    if (this.state === 'connecting' || this.state === 'connected' || this.state === 'qr') return;
    this._setState('connecting');
    const generation = ++this._generation;
    try {
      await this._open(generation);
    } catch (error) {
      if (generation === this._generation) {
        this._setState('disconnected');
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(() => this.connect().catch(() => {}), 15000);
      }
      throw error;
    }
  }

  async _open(generation) {
    const baileys = await import('@whiskeysockets/baileys');
    const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, proto, fetchLatestWaWebVersion } = baileys;
    if (!this.webVersion) {
      const result = await fetchLatestWaWebVersion({ timeout: 8000 });
      if (result.isLatest) this.webVersion = result.version;
    }
    this.messages = new MessageStore(this.authFolder, proto.Message);

    if (generation !== this._generation) return;
    const { state, saveCreds } = this.turso
      ? await this.turso.authState(baileys)
      : await useMultiFileAuthState(this.authFolder);
    if (generation !== this._generation) return;
    const sock = makeWASocket({
      ...(this.webVersion && { version: this.webVersion }),
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      getMessage: async (key) => this.messages.get(key),
    });

    sock.ev.on('creds.update', () => {
      if (generation === this._generation) saveCreds().catch(() => console.error('Could not persist WhatsApp credentials'));
    });

    sock.ev.on('connection.update', (u) => {
      if (generation !== this._generation) return;
      const { connection, lastDisconnect, qr } = u;

      if (qr) {
        this._setState('qr');
        this.emit('qr', qr);
      }

      if (connection === 'open') {
        this._setState('connected');
        this.emit('connected');
        sock.refreshMediaConn().then(
          () => console.log('WhatsApp media connection ready'),
          e => console.warn('WhatsApp media connection failed:', e.message)
        );
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === 405) this.webVersion = null;
        const loggedOut = code === DisconnectReason.loggedOut;
        const reason = loggedOut
          ? 'logged out — need to re-scan QR'
          : (lastDisconnect?.error?.message || 'connection closed');

        this.sock = null;

        if (loggedOut) {
          this._setState('disconnected');
          this.emit('logged-out');
          // A revoked session cannot generate a fresh QR. Preserve local files
          // outside the active directory and only rotate on explicit logout.
          const reset = this.turso ? this.turso.resetAuth() : this._archiveRevokedSession();
          reset.then(() => {
              if (generation === this._generation) return this.connect();
            }).catch(() => console.error('Could not reset logged-out WhatsApp session'));
        } else {
          this._setState('disconnected');
          this.emit('disconnected', reason);
          // Auto-reconnect after 3 seconds (Baileys routinely drops and needs reconnect)
          clearTimeout(this._reconnectTimer);
          this._reconnectTimer = setTimeout(() => this.connect().catch(() => {}), 3000);
        }
      }
    });

    this.sock = sock;
  }

  async _archiveRevokedSession() {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const folder = path.resolve(this.authFolder);
    if (![path.resolve('auth_state'), path.resolve('render_wa_session')].includes(folder)) {
      throw new Error('Custom session directory requires manual reset');
    }
    await fs.rename(folder, folder + '.revoked-' + Date.now());
  }

  async disconnect() {
    ++this._generation;
    clearTimeout(this._reconnectTimer);
    if (this.sock) {
      try { await this.sock.end(undefined); } catch {}
      this.sock = null;
    }
    this._setState('disconnected');
  }

  isConnected() {
    return this.state === 'connected' && !!this.sock;
  }

  async requestPairingCode(rawPhone) {
    let phone = String(rawPhone || '').replace(/[\s()+-]/g, '');
    if (/^[6-9]\d{9}$/.test(phone)) phone = '91' + phone;
    if (!/^[1-9]\d{10,14}$/.test(phone)) throw new Error('Enter your WhatsApp number with country code, or a 10-digit Indian mobile number.');
    if (this.isConnected() || this.sock?.authState?.creds?.registered) throw new Error('WhatsApp is already linked.');
    if (!this.sock || this.state !== 'qr') throw new Error('WhatsApp is still connecting. Wait a few seconds and try again.');
    if (this._pairingBusy || Date.now() < (this._nextPairingAt || 0)) throw new Error('Please wait 60 seconds before requesting another code.');
    this._pairingBusy = true;
    this._nextPairingAt = Date.now() + 60000;
    const sock = this.sock;
    try {
      const code = await sock.requestPairingCode(phone);
      if (this.sock !== sock) throw new Error('Connection changed. Please request a new code.');
      return code;
    } finally { this._pairingBusy = false; }
  }

  async checkOnWhatsApp(phone) {
    if (!this.isConnected()) throw new Error('WhatsApp not connected');
    if (!/^[1-9]\d{7,14}$/.test(phone)) throw new Error('Invalid international phone number');
    let results;
    try {
      results = await this.sock.onWhatsApp(phone);
    } catch (error) {
      // Contact lookup is optional. A rejected lookup has not submitted a message.
      const code = error.output?.statusCode ?? error.data?.attrs?.code ?? error.statusCode;
      if (Number(code) !== 400 && !/^bad[ -]request$/i.test(error.message)) throw error;
      console.warn('WhatsApp rejected contact lookup (400). Trying one direct send.');
      return true;
    }
    if (!Array.isArray(results)) throw new Error('WhatsApp returned no contact lookup response');
    const check = Array.isArray(results) ? results[0] : null;
    return !!(check && check.exists);
  }

  async sendText(phone, text) {
    if (!this.isConnected()) throw new Error('WhatsApp not connected');
    const jid = phone + '@s.whatsapp.net';
    const message = await this.sock.sendMessage(jid, { text });
    this.messages.put(message);
  }

  async sendImage(phone, imageBuffer, caption) {
    if (!this.isConnected()) throw new Error('WhatsApp not connected');
    const jid = phone + '@s.whatsapp.net';
    const image = await loadImage(imageBuffer);
    const { width, height } = image;
    const thumbnail = createCanvas(96, Math.max(1, Math.round(96 * height / width)));
    thumbnail.getContext('2d').drawImage(image, 0, 0, thumbnail.width, thumbnail.height);
    const payload = {
      image: imageBuffer, mimetype: 'image/png', width, height,
      jpegThumbnail: thumbnail.toBuffer('image/jpeg', 85),
    };
    if (caption) payload.caption = caption;
    const message = await this.sock.sendMessage(jid, payload);
    this.messages.put(message);
  }

  _setState(s) {
    this.state = s;
    this.emit('state', s);
  }
}

module.exports = { WhatsAppClient };
