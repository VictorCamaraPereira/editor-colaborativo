'use strict';
/*
 * WebSocket (RFC 6455) implementado na mão, sem biblioteca.
 *
 * O protocolo tem duas partes:
 * 1) Handshake: o navegador manda um GET com "Upgrade: websocket" e uma
 *    chave aleatória. O servidor responde 101 com a chave transformada
 *    por SHA-1 + um GUID fixo do protocolo. É só isso que separa um
 *    WebSocket de uma requisição HTTP comum no começo.
 * 2) Frames: depois do handshake, os dois lados trocam "quadros" binários.
 *    Cada frame tem: bit de "último fragmento", opcode (1=texto, 2=binário,
 *    8=fechar, 9=ping, 10=pong), tamanho do payload (7 bits, ou 16/64 bits
 *    quando é grande) e — só do cliente pro servidor — uma máscara de
 *    4 bytes com a qual o payload vem embaralhado (XOR). O servidor nunca
 *    mascara o que manda.
 *
 * Aqui só precisamos de mensagens de texto JSON, então o suporte é:
 * texto (com fragmentação), ping/pong e fechamento. Payload máximo de
 * 1 MB por mensagem pra ninguém derrubar o servidor com um frame gigante.
 */
const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 1024 * 1024;

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode, sem máscara (servidor -> cliente)
  return Buffer.concat([header, data]);
}

class WSConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    this.onMessage = null;
    this.onClose = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._emitClose());
    socket.on('error', () => this._emitClose());
  }

  _emitClose() {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) this.onClose();
  }

  send(obj) {
    if (this.closed || this.socket.destroyed) return;
    const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
    this.socket.write(encodeFrame(1, text));
  }

  close() {
    if (this.closed) return;
    try { this.socket.write(encodeFrame(8, Buffer.alloc(0))); } catch (_) { /* já era */ }
    this.socket.end();
    this._emitClose();
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this._readFrame();
      if (!frame) break;
      this._handleFrame(frame);
      if (this.closed) break;
    }
  }

  // Lê um frame completo do buffer; retorna null se ainda faltam bytes.
  _readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < offset + 2) return null;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      if (big > BigInt(MAX_PAYLOAD)) { this.close(); return null; }
      length = Number(big);
      offset += 8;
    }
    if (length > MAX_PAYLOAD) { this.close(); return null; }
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.slice(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + length) return null;
    let payload = buf.slice(offset, offset + length);
    if (mask) {
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    this.buffer = buf.slice(offset + length);
    return { fin, opcode, payload };
  }

  _handleFrame({ fin, opcode, payload }) {
    if (opcode === 8) { this.close(); return; }              // fechar
    if (opcode === 9) {                                        // ping -> pong
      if (!this.socket.destroyed) this.socket.write(encodeFrame(10, payload));
      return;
    }
    if (opcode === 10) return;                                 // pong, ignora
    if (opcode === 1 || opcode === 2 || opcode === 0) {        // texto/binário/continuação
      this.fragments.push(payload);
      const total = this.fragments.reduce((n, f) => n + f.length, 0);
      if (total > MAX_PAYLOAD) { this.close(); return; }
      if (!fin) return;
      const full = Buffer.concat(this.fragments).toString('utf8');
      this.fragments = [];
      if (this.onMessage) this.onMessage(full);
    }
  }
}

// Faz o handshake a partir do evento 'upgrade' do servidor HTTP.
function handleUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  return new WSConnection(socket);
}

module.exports = { handleUpgrade, encodeFrame, acceptKey };
