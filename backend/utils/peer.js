const fs = require('fs');

// Which local process is on the other end of a loopback TCP connection, and
// what are its ancestors? Linux only (/proc): the client's socket is found in
// /proc/net/tcp{,6} by its port pair, then the process holding that socket.
// Returns [{ pid, pgrp }] from the peer up towards init, [] when the socket
// or its owner cannot be found, or null when /proc is not available at all.

// The user the peer's socket belongs to, or null.
function peerUid(socket) {
  const row = socketRow(socket.remotePort, socket.localPort);
  return row ? Number(row[7]) : null;
}

function socketInode(localPort, remotePort) {
  const row = socketRow(localPort, remotePort);
  return row ? row[9] : null;
}

function socketRow(localPort, remotePort) {
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let txt;
    try { txt = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    for (const line of txt.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const lp = parseInt(cols[1].split(':')[1], 16);
      const rp = parseInt(cols[2].split(':')[1], 16);
      if (lp === localPort && rp === remotePort && cols[9] !== '0') return cols;
    }
  }
  return null;
}

function ownerOf(inode) {
  const target = `socket:[${inode}]`;
  for (const pid of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    let fds;
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch (_) { continue; }
    for (const fd of fds) {
      try { if (fs.readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return Number(pid); } catch (_) {}
    }
  }
  return null;
}

function stat(pid) {
  const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const rest = s.slice(s.lastIndexOf(')') + 2).split(' '); // comm may contain spaces/parens
  return { ppid: Number(rest[1]), pgrp: Number(rest[2]) };
}

function peerChain(socket) {
  if (!fs.existsSync('/proc/net/tcp')) return null;
  // The client's socket: its local port is our remote port and vice versa.
  const inode = socketInode(socket.remotePort, socket.localPort);
  if (!inode) return [];
  let pid = ownerOf(inode);
  const chain = [];
  while (pid && pid > 1 && chain.length < 64) {
    let st;
    try { st = stat(pid); } catch (_) { break; }
    chain.push({ pid, pgrp: st.pgrp });
    pid = st.ppid;
  }
  return chain;
}

module.exports = { peerChain, peerUid };
