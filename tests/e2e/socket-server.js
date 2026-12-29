/**
 * A WebSocket server small enough to read, for tests (RFC 6455, unfragmented
 * messages up to 64 KB): each text message is handed to `onMessage(socket,
 * text)`; `socket.say(text)`, `socket.bytes(buffer)`, `socket.end(code)`.
 */
const http = require('http');
const nodeCrypto = require('crypto');

function frame(opcode, data) {
    const head = data.length < 126 ? Buffer.from([0x80 | opcode, data.length]) : Buffer.from([0x80 | opcode, 126, data.length >> 8, data.length & 255]);
    return Buffer.concat([head, data]);
}

function startSocketServer({ onOpen = () => {}, onMessage = () => {} } = {}) {
    const opened = [];
    const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    const all = new Set(); // every connection, also those a test no longer looks at
    server.on('connection', (raw) => { all.add(raw); raw.on('close', () => all.delete(raw)); });
    server.on('upgrade', (req, raw) => {
        const accept = nodeCrypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        const protocol = (req.headers['sec-websocket-protocol'] || '').split(',')[0].trim();
        raw.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept
            + (protocol ? '\r\nSec-WebSocket-Protocol: ' + protocol : '') + '\r\n\r\n');
        const socket = {
            url: req.url, raw, got: [],
            say: (text) => raw.write(frame(1, Buffer.from(text))),
            bytes: (data) => raw.write(frame(2, Buffer.from(data))),
            end: (code) => raw.end(frame(8, Buffer.from([code >> 8, code & 255])))
        };
        opened.push(socket);
        let rest = Buffer.alloc(0);
        raw.on('error', () => {});
        raw.on('data', (chunk) => {
            rest = Buffer.concat([rest, chunk]);
            for (;;) {
                if (rest.length < 6) return;
                let size = rest[1] & 127;
                let at = 2;
                if (size === 126) { size = rest.readUInt16BE(2); at = 4; }
                if (rest.length < at + 4 + size) return;
                const mask = rest.subarray(at, at + 4);
                const data = Buffer.from(rest.subarray(at + 4, at + 4 + size)).map((b, i) => b ^ mask[i % 4]);
                const opcode = rest[0] & 15;
                rest = rest.subarray(at + 4 + size);
                if (opcode === 8) { raw.end(frame(8, data)); return; }
                if (opcode === 1 || opcode === 2) {
                    socket.got.push(opcode === 1 ? data.toString() : data);
                    onMessage(socket, opcode === 1 ? data.toString() : data);
                }
            }
        });
        onOpen(socket);
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        opened, url: `ws://127.0.0.1:${server.address().port}`,
        close: () => { all.forEach((raw) => raw.destroy()); return new Promise((done) => server.close(done)); }
    })));
}

module.exports = { startSocketServer };
