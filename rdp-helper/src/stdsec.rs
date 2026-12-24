//! Standard RDP Security (MS-RDPBCGR 5.3) for servers set to the legacy "RDP
//! Security Layer". Nothing proves who the server is, and RC4 with an MD5/SHA-1
//! MAC is weak, so Hostbay uses it only on a host the user set to it, and pins
//! the server's key the way it pins a TLS certificate.
//!
//! IronRDP speaks only the variant of this layer without encryption. [`Legacy`]
//! sits between IronRDP and the socket and turns one into the other: it asks
//! for RC4 in the client's settings, hides the server's random and key from
//! IronRDP, sends the Security Exchange PDU just before the Client Info PDU, and
//! from then on encrypts what IronRDP writes and decrypts what it reads. The
//! wire rules follow FreeRDP (libfreerdp/core/rdp.c, fastpath.c, security.c,
//! connection.c).

use std::borrow::Cow;
use std::io::{self, Read, Write};

use ironrdp::pdu::mcs::{McsMessage, SendDataIndication, SendDataRequest};
use ironrdp::pdu::rdp::headers::BasicSecurityHeaderFlags as Sec;
use ironrdp::pdu::x224::X224;
use md5::Md5;
use num_bigint::BigUint;
use sha1::{Digest, Sha1};

/// The only encryption method the client offers or accepts: 128-bit RC4. The
/// offer travels unauthenticated, so offering 40 or 56-bit as well would let
/// someone in the path pick a key short enough to brute-force the password.
const METHOD_128: u32 = 0x02;
/// From this encryption level up, the server encrypts all it sends too.
const LEVEL_CLIENT_COMPATIBLE: u32 = 2;

const CS_SECURITY: u16 = 0xC002;
const SC_SECURITY: u16 = 0x0C02;
const SC_MCS_MSGCHANNEL: u16 = 0x0C04;

/// fpInputHeader / fpOutputHeader flag bits.
const FP_SALTED: u8 = 0x40;
const FP_ENCRYPTED: u8 = 0x80;

const PAD1: [u8; 40] = [0x36; 40];
const PAD2: [u8; 48] = [0x5C; 48];

/// After this many uses a key is updated (MS-RDPBCGR 5.3.7).
const KEY_UPDATE_AFTER: u32 = 4096;

fn bad(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, format!("RDP Security Layer: {}", msg.into()))
}

/// The byte stream IronRDP reads and writes, carried over `inner` with
/// Standard RDP Security.
pub struct Legacy<S> {
    inner: S,
    client_random: [u8; 32],
    /// The server's random and key, from its Connect Response.
    server: Option<ServerKey>,
    /// The server's certificate blob, waiting to be pinned by the caller.
    cert: Option<Vec<u8>>,
    session: Option<Session>,
    /// The MCS message channel (auto-detect), whose PDUs always carry a
    /// basic security header.
    message_channel: Option<u16>,
    /// Until the server's first PDU after licensing, IronRDP writes a basic
    /// security header on what it sends (Client Info, licensing); afterwards
    /// it writes none.
    licensing: bool,
    /// Bytes read from `inner` that do not make a whole PDU yet.
    rx_raw: Vec<u8>,
    /// PDUs ready for IronRDP, and how far it has read into them.
    rx_out: Vec<u8>,
    rx_pos: usize,
    /// Bytes IronRDP wrote that do not make a whole PDU yet.
    tx_raw: Vec<u8>,
}

impl<S> Legacy<S> {
    pub fn new(inner: S) -> io::Result<Self> {
        let mut client_random = [0u8; 32];
        getrandom::getrandom(&mut client_random).map_err(|e| io::Error::other(format!("random: {e}")))?;
        Ok(Self::with_random(inner, client_random))
    }

    fn with_random(inner: S, client_random: [u8; 32]) -> Self {
        Self {
            inner,
            client_random,
            server: None,
            cert: None,
            session: None,
            message_channel: None,
            licensing: true,
            rx_raw: Vec::new(),
            rx_out: Vec::new(),
            rx_pos: 0,
            tx_raw: Vec::new(),
        }
    }

    /// The server's certificate blob, once its Connect Response has arrived.
    /// The caller pins it before letting the connection go on: the next PDUs
    /// lead to the Client Info PDU, which carries the password.
    pub fn take_cert(&mut self) -> Option<Vec<u8>> {
        self.cert.take()
    }

    /// One whole PDU from the server, as IronRDP should see it.
    fn incoming(&mut self, mut pdu: Vec<u8>) -> io::Result<Vec<u8>> {
        // A clear PDU from a server that promised to encrypt everything was
        // put in the stream by someone else: it carries no MAC to check.
        let all_encrypted = self.server.as_ref().is_some_and(|s| s.level >= LEVEL_CLIENT_COMPATIBLE);
        let forged = || bad("the server sent an unencrypted PDU after agreeing to encrypt all it sends");
        if is_fast_path(&pdu) {
            if let Some(session) = self.session.as_mut() {
                if pdu[0] & FP_ENCRYPTED != 0 {
                    let start = fast_path_body(&pdu)?;
                    if pdu.len() < start + 8 {
                        return Err(bad("short fast-path PDU"));
                    }
                    let sig: [u8; 8] = pdu[start..start + 8].try_into().unwrap();
                    let mut body = pdu.split_off(start + 8);
                    session.open(&sig, &mut body, pdu[0] & FP_SALTED != 0)?;
                    return Ok(fast_path(pdu[0] & !(FP_ENCRYPTED | FP_SALTED), &body));
                }
                if all_encrypted {
                    return Err(forged());
                }
            }
            return Ok(pdu);
        }
        if pdu.get(7..9) == Some(&[0x7F, 0x66]) && self.server.is_none() {
            let (patched, server) = strip_server_security(&pdu)?;
            // No encryption would send the password in clear and skip the
            // key pin, so someone in the path could ask for it: refuse.
            if server.method == 0 {
                return Err(bad("the server offered no encryption, so Hostbay did not send the password"));
            }
            if server.method != METHOD_128 {
                return Err(bad(format!(
                    "the server chose encryption method {:#x}, but Hostbay accepts only 128-bit RC4: set the server's encryption level to Client Compatible or High",
                    server.method
                )));
            }
            if server.level < LEVEL_CLIENT_COMPATIBLE {
                return Err(bad(format!(
                    "the server chose encryption level {:#x}, below Client Compatible; Hostbay refused to send the password",
                    server.level
                )));
            }
            self.cert = Some(server.cert.clone());
            self.server = Some(server);
            self.message_channel = message_channel(&pdu);
            return Ok(patched);
        }
        let Some(session) = self.session.as_mut() else { return Ok(pdu) };
        let Ok(X224(McsMessage::SendDataIndication(msg))) = ironrdp::pdu::decode::<X224<McsMessage<'_>>>(&pdu) else {
            return Ok(pdu);
        };
        // Every slow-path PDU carries a security header in this layer.
        let data = msg.user_data.as_ref();
        if data.len() < 4 {
            return Err(bad("short security header"));
        }
        let flags = Sec::from_bits_retain(u16::from_le_bytes([data[0], data[1]]));
        // IronRDP expects a basic header only where TLS would carry one too.
        let keep = Sec::LICENSE_PKT | Sec::AUTODETECT_REQ | Sec::HEARTBEAT;
        let mut body = data[4..].to_vec();
        if flags.contains(Sec::ENCRYPT) {
            if body.len() < 8 {
                return Err(bad("short encrypted PDU"));
            }
            let sig: [u8; 8] = body[..8].try_into().unwrap();
            body.drain(..8);
            session.open(&sig, &mut body, flags.contains(Sec::SECURE_CHECKSUM))?;
        } else if all_encrypted && !flags.intersects(keep) {
            // Licensing may come in clear (FreeRDP allows it) and a heartbeat
            // has only a basic header; neither can draw or touch the clipboard.
            return Err(forged());
        }
        let user_data = if flags.intersects(keep) {
            let mut v = (flags - Sec::ENCRYPT - Sec::SECURE_CHECKSUM).bits().to_le_bytes().to_vec();
            v.extend_from_slice(&data[2..4]);
            v.extend_from_slice(&body);
            v
        } else {
            self.licensing = false;
            body
        };
        let out = SendDataIndication { initiator_id: msg.initiator_id, channel_id: msg.channel_id, user_data: Cow::Owned(user_data) };
        ironrdp::pdu::encode_vec(&X224(McsMessage::SendDataIndication(out))).map_err(|e| bad(e.to_string()))
    }

    /// One whole PDU from IronRDP, as the server should see it: one or two
    /// PDUs (the Security Exchange goes just before the Client Info PDU).
    fn outgoing(&mut self, mut pdu: Vec<u8>) -> io::Result<Vec<u8>> {
        if is_fast_path(&pdu) {
            let Some(session) = self.session.as_mut() else { return Ok(pdu) };
            let start = fast_path_body(&pdu)?;
            let mut body = pdu.split_off(start);
            let sig = session.seal(&mut body);
            let mut sealed = sig.to_vec();
            sealed.extend_from_slice(&body);
            return Ok(fast_path(pdu[0] | FP_ENCRYPTED, &sealed));
        }
        if pdu.get(7..9) == Some(&[0x7F, 0x65]) && self.server.is_none() {
            offer_encryption(&mut pdu)?;
            return Ok(pdu);
        }
        let Some(server) = self.server.as_ref() else { return Ok(pdu) };
        let Ok(X224(McsMessage::SendDataRequest(msg))) = ironrdp::pdu::decode::<X224<McsMessage<'_>>>(&pdu) else {
            return Ok(pdu);
        };
        let mut out = Vec::new();
        let data = msg.user_data.as_ref();
        if self.session.is_none() {
            // The first data PDU is Client Info, with the password: the
            // caller must have taken the server's key to pin it first.
            if self.cert.is_some() {
                return Err(bad("the server's key was not pinned before the password"));
            }
            // Exchange keys right before Client Info.
            let exchange = security_exchange(server, &self.client_random);
            out = send_data_request(msg.initiator_id, msg.channel_id, exchange)?;
            self.session = Some(Session::new(&self.client_random, &server.random));
        }
        let session = self.session.as_mut().unwrap();
        let header = data.len() >= 4
            && (Some(msg.channel_id) == self.message_channel || self.licensing && {
                let flags = Sec::from_bits_retain(u16::from_le_bytes([data[0], data[1]]));
                flags.intersects(Sec::INFO_PKT | Sec::LICENSE_PKT)
            });
        let (flags, mut body) = if header {
            (Sec::from_bits_retain(u16::from_le_bytes([data[0], data[1]])), data[4..].to_vec())
        } else {
            (Sec::empty(), data.to_vec())
        };
        // Licensing PDUs may go unencrypted (FreeRDP does unless the server
        // asks otherwise); everything else is encrypted.
        let user_data = if flags.contains(Sec::LICENSE_PKT) {
            data.to_vec()
        } else {
            let sig = session.seal(&mut body);
            let mut v = (flags | Sec::ENCRYPT).bits().to_le_bytes().to_vec();
            v.extend_from_slice(&[0, 0]);
            v.extend_from_slice(&sig);
            v.extend_from_slice(&body);
            v
        };
        out.extend(send_data_request(msg.initiator_id, msg.channel_id, user_data)?);
        Ok(out)
    }
}

impl<S: Read> Read for Legacy<S> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.rx_pos < self.rx_out.len() {
                let n = buf.len().min(self.rx_out.len() - self.rx_pos);
                buf[..n].copy_from_slice(&self.rx_out[self.rx_pos..self.rx_pos + n]);
                self.rx_pos += n;
                return Ok(n);
            }
            if let Some(pdu) = take_pdu(&mut self.rx_raw)? {
                self.rx_out = self.incoming(pdu)?;
                self.rx_pos = 0;
                continue;
            }
            // A read timeout (the active loop's 12 ms) keeps the partial PDU.
            const MAX_RX_RAW: usize = 16 * 1024 * 1024;
            if self.rx_raw.len() > MAX_RX_RAW {
                return Err(bad("incoming RDP PDU buffer exceeded maximum size"));
            }
            let mut chunk = [0u8; 16 * 1024];
            let n = self.inner.read(&mut chunk)?;
            if n == 0 {
                return Ok(0);
            }
            self.rx_raw.extend_from_slice(&chunk[..n]);
        }
    }
}

impl<S: Write> Write for Legacy<S> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.tx_raw.extend_from_slice(buf);
        while let Some(pdu) = take_pdu(&mut self.tx_raw)? {
            let out = self.outgoing(pdu)?;
            self.inner.write_all(&out)?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Remove and return the first whole PDU (TPKT or fast-path) in `buf`.
fn take_pdu(buf: &mut Vec<u8>) -> io::Result<Option<Vec<u8>>> {
    let Some(info) = ironrdp::pdu::find_size(buf).map_err(|e| bad(e.to_string()))? else { return Ok(None) };
    if info.length == 0 {
        return Err(bad("empty PDU"));
    }
    if buf.len() < info.length {
        return Ok(None);
    }
    let rest = buf.split_off(info.length);
    Ok(Some(std::mem::replace(buf, rest)))
}

fn is_fast_path(pdu: &[u8]) -> bool {
    pdu[0] & 0x03 == 0
}

/// Where a fast-path PDU's data starts: after its header and 1 or 2 length bytes.
fn fast_path_body(pdu: &[u8]) -> io::Result<usize> {
    match pdu.get(1) {
        Some(b) if b & 0x80 != 0 => Ok(3),
        Some(_) => Ok(2),
        None => Err(bad("short fast-path PDU")),
    }
}

/// A fast-path PDU with a two-byte length, as FreeRDP writes them.
fn fast_path(header: u8, body: &[u8]) -> Vec<u8> {
    debug_assert!(body.len() + 3 <= 0x7FFF);
    let len = (body.len() + 3).min(0x7FFF) as u16;
    let mut v = vec![header];
    v.extend_from_slice(&(0x8000 | len).to_be_bytes());
    v.extend_from_slice(body);
    v
}

fn send_data_request(initiator_id: u16, channel_id: u16, user_data: Vec<u8>) -> io::Result<Vec<u8>> {
    let msg = SendDataRequest { initiator_id, channel_id, user_data: Cow::Owned(user_data) };
    ironrdp::pdu::encode_vec(&X224(McsMessage::SendDataRequest(msg))).map_err(|e| bad(e.to_string()))
}

/// What the server sent in its security block.
#[derive(Debug, PartialEq)]
struct ServerKey {
    method: u32,
    level: u32,
    random: [u8; 32],
    cert: Vec<u8>,
    modulus: BigUint,
    exponent: BigUint,
    /// Modulus length in bytes: the encrypted client random's length.
    len: usize,
}

/// Find the GCC user data blocks in an MCS Connect Initial or Response: they
/// follow the H.221 key ("Duca" from the client, "McDn" from the server) and
/// a PER length, and run to the end of the PDU. Returns where that length
/// is, how many bytes it takes, and where the blocks start.
fn gcc_blocks(pdu: &[u8], key: &[u8; 4]) -> io::Result<(usize, usize, usize)> {
    let at = pdu.windows(4).position(|w| w == key).ok_or_else(|| bad("no GCC user data"))? + 4;
    let n = match pdu.get(at) {
        Some(b) if b & 0x80 != 0 => 2,
        Some(_) => 1,
        None => return Err(bad("short GCC user data")),
    };
    let start = at + n;
    // The blocks (type u16, length u16) must end exactly where the PDU does.
    let mut p = start;
    while p + 4 <= pdu.len() {
        let len = u16::from_le_bytes([pdu[p + 2], pdu[p + 3]]) as usize;
        if len < 4 {
            return Err(bad("bad GCC block length"));
        }
        p += len;
    }
    if p != pdu.len() {
        return Err(bad("GCC blocks do not fill the PDU"));
    }
    Ok((at, n, start))
}

/// Walk GCC blocks from `start` to the block of type `kind`.
fn find_block(pdu: &[u8], start: usize, kind: u16) -> Option<(usize, usize)> {
    let mut p = start;
    while p + 4 <= pdu.len() {
        let len = u16::from_le_bytes([pdu[p + 2], pdu[p + 3]]) as usize;
        if u16::from_le_bytes([pdu[p], pdu[p + 1]]) == kind {
            return Some((p, len));
        }
        p += len;
    }
    None
}

/// Ask for RC4 in the client's security block (IronRDP offers none).
fn offer_encryption(pdu: &mut [u8]) -> io::Result<()> {
    let (_, _, start) = gcc_blocks(pdu, b"Duca")?;
    let (at, len) = find_block(pdu, start, CS_SECURITY).ok_or_else(|| bad("no client security block"))?;
    if len < 12 {
        return Err(bad("short client security block"));
    }
    pdu[at + 4..at + 8].copy_from_slice(&METHOD_128.to_le_bytes());
    Ok(())
}

/// Take the server's security block out of its Connect Response and put the
/// "no security" one IronRDP accepts in its place. Every length that encloses
/// the block shrinks with it: TPKT, the BER Connect-Response and its userData
/// OCTET STRING, and the two PER lengths of the GCC Conference Create Response.
fn strip_server_security(pdu: &[u8]) -> io::Result<(Vec<u8>, ServerKey)> {
    let (gcc_len_at, gcc_len_n, start) = gcc_blocks(pdu, b"McDn")?;
    let (at, len) = find_block(pdu, start, SC_SECURITY).ok_or_else(|| bad("no server security block"))?;
    let block = &pdu[at..at + len];
    let server = parse_server_security(block)?;

    let replacement = [0x02, 0x0C, 0x0C, 0x00, 0, 0, 0, 0, 0, 0, 0, 0];
    let shrink = len.checked_sub(replacement.len()).ok_or_else(|| bad("short server security block"))?;
    let mut out = [&pdu[..at], &replacement[..], &pdu[at + len..]].concat();
    if shrink == 0 {
        return Ok((out, server));
    }

    // TPKT length.
    if out.len() < 4 {
        return Err(bad("short TPKT header"));
    }
    let tpkt = (u16::from_be_bytes([out[2], out[3]]) as usize).checked_sub(shrink).ok_or_else(|| bad("bad TPKT length"))?;
    out[2..4].copy_from_slice(&(tpkt as u16).to_be_bytes());
    // BER: Connect-Response (tag 7F 66 at 7), then its fields up to userData.
    let mut p = 9;
    let outer = ber_len(&out, p)?;
    set_ber_len(&mut out, p, outer.0.checked_sub(shrink).ok_or_else(|| bad("bad BER length"))?)?;
    p += outer.1;
    for tag in [0x0A, 0x02, 0x30] {
        if out.get(p) != Some(&tag) {
            return Err(bad("unexpected Connect-Response field"));
        }
        let (n, len_bytes) = ber_len(&out, p + 1)?;
        p += 1 + len_bytes + n;
    }
    if out.get(p) != Some(&0x04) {
        return Err(bad("no Connect-Response userData"));
    }
    let user = ber_len(&out, p + 1)?;
    set_ber_len(&mut out, p + 1, user.0.checked_sub(shrink).ok_or_else(|| bad("bad userData length"))?)?;
    // PER: the connectPDU length right after the T.124 key (00 05 00 14 7C 00 01).
    // xrdp writes a fixed 0x2A there, which IronRDP ignores; shrink it only
    // when it really covered the rest of the PDU.
    let ccr = p + 1 + user.1 + 7;
    let connect_pdu = per_len(&out, ccr)?;
    if ccr + connect_pdu.1 + connect_pdu.0 == out.len() + shrink {
        set_per_len(&mut out, ccr, connect_pdu.0.checked_sub(shrink).ok_or_else(|| bad("bad connectPDU length"))?, connect_pdu.1)?;
    }
    let gcc = per_len(&out, gcc_len_at)?;
    if gcc.1 != gcc_len_n {
        return Err(bad("bad GCC user data length"));
    }
    set_per_len(&mut out, gcc_len_at, gcc.0.checked_sub(shrink).ok_or_else(|| bad("bad GCC length"))?, gcc.1)?;
    Ok((out, server))
}

/// The server's MCS message channel id, if its Connect Response gives one.
fn message_channel(pdu: &[u8]) -> Option<u16> {
    let (_, _, start) = gcc_blocks(pdu, b"McDn").ok()?;
    let (at, len) = find_block(pdu, start, SC_MCS_MSGCHANNEL)?;
    (len >= 6).then(|| u16::from_le_bytes([pdu[at + 4], pdu[at + 5]]))
}

fn parse_server_security(block: &[u8]) -> io::Result<ServerKey> {
    let u32_at = |p: usize| -> io::Result<u32> {
        block.get(p..p + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).ok_or_else(|| bad("short server security block"))
    };
    let method = u32_at(4)?;
    let level = u32_at(8)?;
    if method == 0 && level == 0 {
        return Ok(ServerKey { method, level, random: [0; 32], cert: Vec::new(), modulus: BigUint::default(), exponent: BigUint::default(), len: 0 });
    }
    let random_len = u32_at(12)? as usize;
    let cert_len = u32_at(16)? as usize;
    if random_len != 32 || block.len() < 20 + 32 + cert_len {
        return Err(bad("bad server random or certificate length"));
    }
    let random: [u8; 32] = block[20..52].try_into().unwrap();
    let cert = block[52..52 + cert_len].to_vec();
    let (modulus, exponent, len) = server_public_key(&cert)?;
    Ok(ServerKey { method, level, random, cert, modulus, exponent, len })
}

/// The RSA key in a server certificate (MS-RDPBCGR 2.2.1.4.3.1): a
/// proprietary one, or the last certificate of an X.509 chain.
fn server_public_key(cert: &[u8]) -> io::Result<(BigUint, BigUint, usize)> {
    use ironrdp::pdu::rdp::server_license::{cert::CertificateType, ServerCertificate};
    let cert = ironrdp::pdu::decode::<ServerCertificate>(cert).map_err(|e| bad(format!("server certificate: {e}")))?;
    let (modulus, exponent, len) = match cert.certificate {
        CertificateType::Proprietary(p) => {
            // The modulus is little-endian with 8 bytes of zero padding.
            let n = &p.public_key.modulus;
            let len = n.len().checked_sub(8).filter(|&l| l > 0).ok_or_else(|| bad("bad server key length"))?;
            (BigUint::from_bytes_le(n), BigUint::from(p.public_key.public_exponent), len)
        }
        CertificateType::X509(chain) => {
            use pkcs1::der::Decode as _;
            let leaf = chain.certificate_array.last().ok_or_else(|| bad("empty certificate chain"))?;
            let key = crate::rdp::extract_pubkey(leaf).map_err(|e| bad(e.to_string()))?;
            let key = pkcs1::RsaPublicKey::from_der(&key).map_err(|e| bad(format!("server key: {e}")))?;
            let n = key.modulus.as_bytes();
            (BigUint::from_bytes_be(n), BigUint::from_bytes_be(key.public_exponent.as_bytes()), n.len())
        }
    };
    if modulus == BigUint::from(0u8) || exponent == BigUint::from(0u8) || len == 0 {
        return Err(bad("invalid server RSA key"));
    }
    #[cfg(not(test))]
    if len < 64 {
        return Err(bad("server RSA key is too small"));
    }
    Ok((modulus, exponent, len))
}

fn ber_len(b: &[u8], p: usize) -> io::Result<(usize, usize)> {
    match b.get(p) {
        Some(&n) if n < 0x80 => Ok((n as usize, 1)),
        Some(0x81) => b.get(p + 1).map(|&n| (n as usize, 2)).ok_or_else(|| bad("short BER length")),
        Some(0x82) => b.get(p + 1..p + 3).map(|v| (u16::from_be_bytes([v[0], v[1]]) as usize, 3)).ok_or_else(|| bad("short BER length")),
        _ => Err(bad("unsupported BER length")),
    }
}

/// Rewrite a BER length in place, keeping its form (only ever smaller).
fn set_ber_len(b: &mut [u8], p: usize, v: usize) -> io::Result<()> {
    match b[p] {
        n if n < 0x80 => b[p] = v as u8,
        0x81 => b[p + 1] = v as u8,
        0x82 => b[p + 1..p + 3].copy_from_slice(&(v as u16).to_be_bytes()),
        _ => return Err(bad("unsupported BER length")),
    }
    Ok(())
}

fn per_len(b: &[u8], p: usize) -> io::Result<(usize, usize)> {
    match b.get(p) {
        Some(&n) if n & 0x80 == 0 => Ok((n as usize, 1)),
        Some(&n) => b.get(p + 1).map(|&m| ((((n & 0x7F) as usize) << 8) | m as usize, 2)).ok_or_else(|| bad("short PER length")),
        None => Err(bad("short PER length")),
    }
}

/// Rewrite a PER length in place, keeping its form (only ever smaller).
fn set_per_len(b: &mut [u8], p: usize, v: usize, n: usize) -> io::Result<()> {
    if n == 1 {
        b[p] = v as u8;
    } else {
        b[p..p + 2].copy_from_slice(&(0x8000 | v as u16).to_be_bytes());
    }
    Ok(())
}

/// The Security Exchange PDU's data (MS-RDPBCGR 2.2.1.10): the client random,
/// RSA-encrypted little-endian with the server's key, then 8 zero bytes.
fn security_exchange(server: &ServerKey, client_random: &[u8; 32]) -> Vec<u8> {
    let c = BigUint::from_bytes_le(client_random).modpow(&server.exponent, &server.modulus);
    let mut encrypted = c.to_bytes_le();
    encrypted.resize(server.len + 8, 0);
    let flags = Sec::EXCHANGE_PKT | Sec::LICENSE_ENCRYPT_SC;
    let mut v = flags.bits().to_le_bytes().to_vec();
    v.extend_from_slice(&[0, 0]);
    v.extend_from_slice(&(encrypted.len() as u32).to_le_bytes());
    v.extend_from_slice(&encrypted);
    v
}

fn sha1(parts: &[&[u8]]) -> [u8; 20] {
    let mut h = Sha1::new();
    for p in parts {
        h.update(p);
    }
    let mut out = [0u8; 20];
    out.copy_from_slice(&h.finalize());
    out
}

fn md5(parts: &[&[u8]]) -> [u8; 16] {
    let mut h = Md5::new();
    for p in parts {
        h.update(p);
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&h.finalize());
    out
}

/// SaltedHash(S, I) = MD5(S + SHA1(I + S + ClientRandom + ServerRandom)).
fn salted_hash(secret: &[u8], input: &[u8], client: &[u8], server: &[u8]) -> [u8; 16] {
    md5(&[secret, &sha1(&[input, secret, client, server])])
}

fn hash48(secret: &[u8], labels: [&[u8]; 3], client: &[u8], server: &[u8]) -> Vec<u8> {
    labels.iter().flat_map(|l| salted_hash(secret, l, client, server)).collect()
}

/// The client's MAC key and 128-bit RC4 keys (MS-RDPBCGR 5.3.5.1).
fn session_keys(client: &[u8; 32], server: &[u8; 32]) -> [Vec<u8>; 3] {
    let pre_master = [&client[..24], &server[..24]].concat();
    let master = hash48(&pre_master, [b"A", b"BB", b"CCC"], client, server);
    let blob = hash48(&master, [b"X", b"YY", b"ZZZ"], client, server);
    [
        blob[..16].to_vec(),
        md5(&[&blob[32..48], client, server]).to_vec(), // encrypt
        md5(&[&blob[16..32], client, server]).to_vec(), // decrypt
    ]
}

/// The 8-byte MAC of `data` (MS-RDPBCGR 5.3.6.1), salted with the count of
/// PDUs sent before it when the PDU asks for that.
fn mac(key: &[u8], data: &[u8], count: Option<u32>) -> [u8; 8] {
    let count = count.map(u32::to_le_bytes);
    let sha = sha1(&[key, &PAD1, &(data.len() as u32).to_le_bytes(), data, count.as_ref().map_or(&[][..], |c| &c[..])]);
    md5(&[key, &PAD2, &sha])[..8].try_into().unwrap()
}

struct Rc4 {
    s: [u8; 256],
    i: u8,
    j: u8,
}

impl Rc4 {
    fn new(key: &[u8]) -> Self {
        let mut s = [0u8; 256];
        for (i, x) in s.iter_mut().enumerate() {
            *x = i as u8;
        }
        let mut j = 0u8;
        for i in 0..256 {
            j = j.wrapping_add(s[i]).wrapping_add(key[i % key.len()]);
            s.swap(i, j as usize);
        }
        Self { s, i: 0, j: 0 }
    }

    fn apply(&mut self, data: &mut [u8]) {
        for b in data {
            self.i = self.i.wrapping_add(1);
            self.j = self.j.wrapping_add(self.s[self.i as usize]);
            self.s.swap(self.i as usize, self.j as usize);
            *b ^= self.s[self.s[self.i as usize].wrapping_add(self.s[self.j as usize]) as usize];
        }
    }
}

/// One direction's RC4 stream, with its key updates (MS-RDPBCGR 5.3.7).
struct Cipher {
    initial: Vec<u8>,
    key: Vec<u8>,
    rc4: Rc4,
    uses: u32,
    /// PDUs processed in this direction, for salted MACs.
    count: u32,
}

impl Cipher {
    fn new(key: Vec<u8>) -> Self {
        Self { rc4: Rc4::new(&key), initial: key.clone(), key, uses: 0, count: 0 }
    }

    fn apply(&mut self, data: &mut [u8]) {
        if self.uses == KEY_UPDATE_AFTER {
            let sha = sha1(&[&self.initial, &PAD1, &self.key]);
            let mut key = md5(&[&self.initial, &PAD2, &sha])[..self.initial.len()].to_vec();
            Rc4::new(&key.clone()).apply(&mut key);
            self.rc4 = Rc4::new(&key);
            self.key = key;
            self.uses = 0;
        }
        self.rc4.apply(data);
        self.uses += 1;
        self.count = self.count.wrapping_add(1);
    }
}

struct Session {
    sign: Vec<u8>,
    encrypt: Cipher,
    decrypt: Cipher,
}

impl Session {
    fn new(client: &[u8; 32], server: &[u8; 32]) -> Self {
        let [sign, encrypt, decrypt] = session_keys(client, server);
        Self { sign, encrypt: Cipher::new(encrypt), decrypt: Cipher::new(decrypt) }
    }

    /// Encrypt `data` in place and return its MAC.
    fn seal(&mut self, data: &mut [u8]) -> [u8; 8] {
        let sig = mac(&self.sign, data, None);
        self.encrypt.apply(data);
        sig
    }

    /// Decrypt `data` in place and check its MAC.
    fn open(&mut self, sig: &[u8; 8], data: &mut [u8], salted: bool) -> io::Result<()> {
        let count = self.decrypt.count;
        self.decrypt.apply(data);
        let expected = mac(&self.sign, data, salted.then_some(count));
        let diff = expected.iter().zip(sig.iter()).fold(0u8, |acc, (a, b)| acc | (a ^ b));
        if diff != 0 {
            return Err(bad("a PDU from the server failed its integrity check"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    #[test]
    fn rc4_matches_the_published_vectors() {
        let mut d = b"Plaintext".to_vec();
        Rc4::new(b"Key").apply(&mut d);
        assert_eq!(d, hex("bbf316e8d940af0ad3"));
        let mut d = b"Attack at dawn".to_vec();
        Rc4::new(b"Secret").apply(&mut d);
        assert_eq!(d, hex("45a01f645fc35b383552544b9bf5"));
    }

    /// A server's side of one session: its encrypt key is the client's
    /// decrypt key and the other way round.
    fn server_side(client: &[u8; 32], server: &[u8; 32]) -> Session {
        let [sign, encrypt, decrypt] = session_keys(client, server);
        Session { sign, encrypt: Cipher::new(decrypt), decrypt: Cipher::new(encrypt) }
    }

    #[test]
    fn keys_update_after_4096_pdus_on_both_sides() {
        let (c, s) = ([7u8; 32], [9u8; 32]);
        let mut client = Session::new(&c, &s);
        let mut server = server_side(&c, &s);
        for i in 0..5000u32 {
            let mut d = i.to_le_bytes().to_vec();
            let sig = client.seal(&mut d);
            server.open(&sig, &mut d, false).unwrap();
            assert_eq!(d, i.to_le_bytes());
        }
        assert_ne!(client.encrypt.key, client.encrypt.initial);
        // A tampered PDU fails its check.
        let mut d = b"hello".to_vec();
        let sig = client.seal(&mut d);
        d[0] ^= 1;
        assert!(server.open(&sig, &mut d, false).is_err());
    }

    #[test]
    fn salted_macs_count_earlier_pdus() {
        let (c, s) = ([3u8; 32], [4u8; 32]);
        let mut server = server_side(&c, &s);
        let mut client = Session::new(&c, &s);
        for n in 0..3u32 {
            let mut d = b"update".to_vec();
            let sig = mac(&server.sign, &d, Some(n));
            server.encrypt.apply(&mut d);
            client.open(&sig, &mut d, true).unwrap();
            assert_eq!(d, b"update");
        }
    }

    /// A proprietary server certificate around `modulus` (little-endian).
    fn proprietary_cert(modulus_le: &[u8], exponent: u32) -> Vec<u8> {
        let keylen = modulus_le.len() + 8;
        let mut key = b"RSA1".to_vec();
        for v in [keylen as u32, (modulus_le.len() * 8) as u32, (modulus_le.len() - 1) as u32, exponent] {
            key.extend_from_slice(&v.to_le_bytes());
        }
        key.extend_from_slice(modulus_le);
        key.extend_from_slice(&[0; 8]);
        let mut cert = Vec::new();
        for v in [1u32, 1, 1] {
            cert.extend_from_slice(&v.to_le_bytes());
        }
        cert.extend_from_slice(&6u16.to_le_bytes());
        cert.extend_from_slice(&(key.len() as u16).to_le_bytes());
        cert.extend_from_slice(&key);
        cert.extend_from_slice(&8u16.to_le_bytes());
        cert.extend_from_slice(&72u16.to_le_bytes());
        cert.extend_from_slice(&[0; 72]);
        cert
    }

    #[test]
    fn the_client_random_is_encrypted_little_endian() {
        // n = 61 * 53 = 3233, e = 17: a textbook key small enough to check by hand.
        let n: u32 = 3233;
        let cert = proprietary_cert(&n.to_le_bytes()[..2], 17);
        let (modulus, exponent, len) = server_public_key(&cert).unwrap();
        assert_eq!((modulus, exponent, len), (BigUint::from(n), BigUint::from(17u32), 2));
        let server = ServerKey { method: METHOD_128, level: 3, random: [0; 32], cert, modulus: n.into(), exponent: 17u32.into(), len: 2 };
        let mut random = [0u8; 32];
        random[0] = 65; // m = 65, so c = 65^17 mod 3233 = 2790
        let pdu = security_exchange(&server, &random);
        assert_eq!(u16::from_le_bytes([pdu[0], pdu[1]]), 0x0201);
        assert_eq!(u32::from_le_bytes(pdu[4..8].try_into().unwrap()), 10);
        assert_eq!(&pdu[8..], &[0xE6, 0x0A, 0, 0, 0, 0, 0, 0, 0, 0]);
    }

    /// Windows may send an X.509 chain in place of a proprietary certificate:
    /// the key is the last (leaf) certificate's. Throwaway certificates for
    /// example.test, made with openssl for this test.
    #[test]
    fn an_x509_chain_gives_the_leaf_key() {
        let (ca, leaf) = (include_bytes!("../testdata/x509-ca.der"), include_bytes!("../testdata/x509-leaf.der"));
        let mut blob = (0x8000_0002u32).to_le_bytes().to_vec(); // temporary flag | X.509
        blob.extend_from_slice(&2u32.to_le_bytes());
        for c in [&ca[..], &leaf[..]] {
            blob.extend_from_slice(&(c.len() as u32).to_le_bytes());
            blob.extend_from_slice(c);
        }
        blob.extend_from_slice(&[0; 16]); // 8 + 4 * NumCertBlobs of padding
        let (modulus, exponent, len) = server_public_key(&blob).unwrap();
        let want = "bc3b616299d90a7016d5ba9e47301e50aec2c3f8e4a831f8e8acaa454a088bc8e61159ec5a6c202ed480ffacabd0a17ec8270785b5a9bc0d639cf09f830916c9a2635dfc4b5cc081236786b3e83a416e52d7ec05f5e6130f28f20703b0afef0e5500f109eee769c22548859ff9c608ecd8e452c18ade7c12081a7ee263faa039";
        assert_eq!(modulus, BigUint::from_bytes_be(&hex(want)));
        assert_eq!((exponent, len), (BigUint::from(65537u32), 128));
    }

    /// A Connect Response from IronRDP's own encoder, around `security`.
    fn connect_response(security: ironrdp::pdu::gcc::ServerSecurityData) -> Vec<u8> {
        connect_response_with(security, None)
    }

    fn connect_response_with(security: ironrdp::pdu::gcc::ServerSecurityData, message_channel: Option<u16>) -> Vec<u8> {
        use ironrdp::pdu::gcc::*;
        use ironrdp::pdu::mcs::{ConnectResponse, DomainParameters};
        let blocks = ServerGccBlocks {
            core: ServerCoreData {
                version: RdpVersion::V5_PLUS,
                optional_data: ServerCoreOptionalData { client_requested_protocols: None, early_capability_flags: None },
            },
            network: ServerNetworkData { channel_ids: vec![1004, 1005], io_channel: 1003 },
            security,
            message_channel: message_channel.map(|id| ServerMessageChannelData { mcs_message_channel_id: id }),
            multi_transport_channel: None,
        };
        let resp = ConnectResponse {
            conference_create_response: ConferenceCreateResponse::new(1002, blocks).unwrap(),
            called_connect_id: 0,
            domain_parameters: DomainParameters::target(),
        };
        let data = ironrdp::pdu::encode_vec(&resp).unwrap();
        ironrdp::pdu::encode_vec(&X224(ironrdp::pdu::x224::X224Data { data: Cow::Owned(data) })).unwrap()
    }

    #[test]
    fn a_server_without_encryption_is_refused() {
        use ironrdp::pdu::gcc::ServerSecurityData;
        let mut legacy = Legacy::with_random(io::Cursor::new(connect_response(ServerSecurityData::no_security())), [1; 32]);
        let err = legacy.read(&mut [0u8; 64]).unwrap_err();
        assert!(err.to_string().contains("no encryption"), "{err}");
        // The read error ends the connect before IronRDP gets to Client Info.
        assert!(legacy.take_cert().is_none() && legacy.server.is_none());
    }

    /// R28: Client Info, which carries the password, cannot leave before the
    /// caller has taken the server's key to pin it.
    #[test]
    fn the_server_key_is_handed_over_before_client_info() {
        use ironrdp::pdu::gcc::{EncryptionLevel, EncryptionMethod, ServerSecurityData};
        let n: u32 = 3233;
        let cert = proprietary_cert(&n.to_le_bytes()[..2], 17);
        let pdu = connect_response(ServerSecurityData {
            encryption_method: EncryptionMethod::BIT_128,
            encryption_level: EncryptionLevel::High,
            server_random: Some([0x5A; 32]),
            server_cert: cert.clone(),
        });
        let mut legacy = Legacy::with_random(io::Cursor::new(pdu), [1; 32]);
        legacy.read(&mut [0u8; 1024]).unwrap();
        let info = send_data_request(1007, 1003, [&hex("40000000")[..], b"client info"].concat()).unwrap();
        let err = legacy.write_all(&info).unwrap_err();
        assert!(err.to_string().contains("not pinned"), "{err}");
        assert!(legacy.session.is_none());
        assert_eq!(legacy.take_cert(), Some(cert));
        assert_eq!(legacy.take_cert(), None);
        legacy.write_all(&info).unwrap();
        assert!(legacy.session.is_some());
    }

    /// Someone in the path can rewrite the client's offer to 40-bit; the
    /// server's answer shows it, and the connect stops before the password.
    #[test]
    fn a_server_choosing_a_short_key_is_refused() {
        use ironrdp::pdu::gcc::{EncryptionLevel, EncryptionMethod, ServerSecurityData};
        let n: u32 = 3233;
        for method in [EncryptionMethod::BIT_40, EncryptionMethod::BIT_56, EncryptionMethod::FIPS] {
            let pdu = connect_response(ServerSecurityData {
                encryption_method: method,
                encryption_level: EncryptionLevel::ClientCompatible,
                server_random: Some([0x5A; 32]),
                server_cert: proprietary_cert(&n.to_le_bytes()[..2], 17),
            });
            let mut legacy = Legacy::with_random(io::Cursor::new(pdu), [1; 32]);
            let err = legacy.read(&mut [0u8; 64]).unwrap_err();
            assert!(err.to_string().contains("only 128-bit"), "{err}");
            assert!(legacy.take_cert().is_none() && legacy.server.is_none());
        }
    }

    #[test]
    fn the_server_security_block_is_hidden_from_ironrdp() {
        use ironrdp::pdu::gcc::{EncryptionLevel, EncryptionMethod, ServerSecurityData};
        let n: u32 = 3233;
        let cert = proprietary_cert(&n.to_le_bytes()[..2], 17);
        let pdu = connect_response(ServerSecurityData {
            encryption_method: EncryptionMethod::BIT_128,
            encryption_level: EncryptionLevel::High,
            server_random: Some([0x5A; 32]),
            server_cert: cert.clone(),
        });
        let (patched, server) = strip_server_security(&pdu).unwrap();
        assert_eq!((server.method, server.random, server.cert), (METHOD_128, [0x5A; 32], cert));
        assert_eq!(server.modulus, BigUint::from(n));
        // IronRDP decodes the result and finds no security, as it requires.
        let x224 = ironrdp::pdu::decode::<X224<ironrdp::pdu::x224::X224Data<'_>>>(&patched).unwrap();
        let resp = ironrdp::pdu::decode::<ironrdp::pdu::mcs::ConnectResponse>(x224.0.data.as_ref()).unwrap();
        let blocks = resp.conference_create_response.into_gcc_blocks();
        assert_eq!(blocks.security, ServerSecurityData::no_security());
        assert_eq!(blocks.network.channel_ids, [1004, 1005]);
    }

    /// The sealed form of IronRDP's PDUs, decrypted again on the server side.
    #[test]
    fn client_pdus_are_sealed_and_the_exchange_goes_first() {
        let n: u32 = 3233;
        let cert = proprietary_cert(&n.to_le_bytes()[..2], 17);
        let mut legacy = Legacy::with_random(Vec::new(), [6u8; 32]);
        legacy.server =
            Some(ServerKey { method: METHOD_128, level: 3, random: [8u8; 32], cert, modulus: n.into(), exponent: 17u32.into(), len: 2 });
        let mut server = server_side(&[6u8; 32], &[8u8; 32]);

        // Client Info: IronRDP writes INFO_PKT and its own basic header.
        let info = [&hex("40000000")[..], b"client info"].concat();
        legacy.write_all(&send_data_request(1007, 1003, info).unwrap()).unwrap();
        // Then share data with no header, and a fast-path input PDU.
        legacy.licensing = false;
        legacy.write_all(&send_data_request(1007, 1003, b"share data".to_vec()).unwrap()).unwrap();
        legacy.write_all(&[0x04, 0x06, 1, 2, 3, 4]).unwrap();

        let mut wire = std::mem::take(&mut legacy.inner);
        let mut pdus = Vec::new();
        while let Some(p) = take_pdu(&mut wire).unwrap() {
            pdus.push(p);
        }
        assert_eq!(pdus.len(), 4);
        let data = |p: &[u8]| match ironrdp::pdu::decode::<X224<McsMessage<'_>>>(p).unwrap().0 {
            McsMessage::SendDataRequest(m) => m.user_data.into_owned(),
            other => panic!("{other:?}"),
        };
        assert_eq!(u16::from_le_bytes(data(&pdus[0])[..2].try_into().unwrap()), 0x0201);
        for (pdu, flags, plain) in [(&pdus[1], 0x0048u16, &b"client info"[..]), (&pdus[2], 0x0008, b"share data")] {
            let d = data(pdu);
            assert_eq!(u16::from_le_bytes([d[0], d[1]]), flags);
            let mut body = d[12..].to_vec();
            server.open(d[4..12].try_into().unwrap(), &mut body, false).unwrap();
            assert_eq!(body, plain);
        }
        let fp = &pdus[3];
        assert_eq!(fp[0], 0x84);
        let mut body = fp[11..].to_vec();
        server.open(fp[3..11].try_into().unwrap(), &mut body, false).unwrap();
        assert_eq!(body, [1, 2, 3, 4]);
    }

    /// An auto-detect response on the message channel keeps its basic
    /// header, flagged as encrypted, as the server expects.
    #[test]
    fn message_channel_pdus_keep_their_security_header() {
        use ironrdp::pdu::gcc::{EncryptionLevel, EncryptionMethod, ServerSecurityData};
        let n: u32 = 3233;
        let pdu = connect_response_with(
            ServerSecurityData {
                encryption_method: EncryptionMethod::BIT_128,
                encryption_level: EncryptionLevel::High,
                server_random: Some([8u8; 32]),
                server_cert: proprietary_cert(&n.to_le_bytes()[..2], 17),
            },
            Some(1006),
        );
        let mut legacy = Legacy::with_random(io::Cursor::new(pdu), [6u8; 32]);
        legacy.read(&mut [0u8; 1024]).unwrap();
        assert_eq!(legacy.message_channel, Some(1006));
        legacy.take_cert();
        legacy.inner = io::Cursor::new(Vec::new());
        let mut server = server_side(&[6u8; 32], &[8u8; 32]);

        legacy.write_all(&send_data_request(1007, 1003, [&hex("40000000")[..], b"client info"].concat()).unwrap()).unwrap();
        legacy.licensing = false;
        // An RTT response: AUTODETECT_RSP (0x2000), then its body.
        legacy.write_all(&send_data_request(1007, 1006, [&hex("00200000")[..], b"rtt"].concat()).unwrap()).unwrap();

        let mut wire = std::mem::take(legacy.inner.get_mut());
        let mut pdus = Vec::new();
        while let Some(p) = take_pdu(&mut wire).unwrap() {
            pdus.push(p);
        }
        let data = |p: &[u8]| match ironrdp::pdu::decode::<X224<McsMessage<'_>>>(p).unwrap().0 {
            McsMessage::SendDataRequest(m) => m.user_data.into_owned(),
            other => panic!("{other:?}"),
        };
        for (pdu, flags, plain) in [(&pdus[1], 0x0048u16, &b"client info"[..]), (&pdus[2], 0x2008, b"rtt")] {
            let d = data(pdu);
            assert_eq!(u16::from_le_bytes([d[0], d[1]]), flags);
            let mut body = d[12..].to_vec();
            server.open(d[4..12].try_into().unwrap(), &mut body, false).unwrap();
            assert_eq!(body, plain);
        }
    }

    /// The server's PDUs, read back the way IronRDP sees them, a byte at a
    /// time with read timeouts in between.
    #[test]
    fn server_pdus_are_opened_across_partial_reads() {
        struct Drip(Vec<u8>, usize);
        impl Read for Drip {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.1 += 1;
                if self.1 % 2 == 0 {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                if self.0.is_empty() {
                    return Ok(0);
                }
                buf[0] = self.0.remove(0);
                Ok(1)
            }
        }
        let (c, s) = ([6u8; 32], [8u8; 32]);
        let mut server = server_side(&c, &s);
        let seal = |server: &mut Session, flags: u16, body: &[u8]| {
            let mut body = body.to_vec();
            let sig = server.seal(&mut body);
            [&flags.to_le_bytes()[..], &[0, 0], &sig, &body].concat()
        };
        let license = seal(&mut server, 0x0088, b"license");
        let demand = seal(&mut server, 0x0008, b"demand active");
        let mut fp_body = b"bitmap".to_vec();
        let sig = server.seal(&mut fp_body);
        let fp = fast_path(FP_ENCRYPTED, &[&sig[..], &fp_body].concat());
        let indication = |data: Vec<u8>| {
            let m = SendDataIndication { initiator_id: 1002, channel_id: 1003, user_data: Cow::Owned(data) };
            ironrdp::pdu::encode_vec(&X224(McsMessage::SendDataIndication(m))).unwrap()
        };
        let wire = [indication(license), indication(demand), fp].concat();

        let mut legacy = Legacy::with_random(Drip(wire, 0), c);
        legacy.session = Some(Session::new(&c, &s));
        let mut got = Vec::new();
        let mut buf = [0u8; 64];
        loop {
            match legacy.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => got.extend_from_slice(&buf[..n]),
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => panic!("{e}"),
            }
        }
        let want = [
            indication([&hex("80000000")[..], b"license"].concat()),
            indication(b"demand active".to_vec()),
            fast_path(0, b"bitmap"),
        ]
        .concat();
        assert_eq!(got, want);
        assert!(!legacy.licensing);
    }

    /// At Client Compatible or High the server encrypts all but licensing, so
    /// a clear PDU after the key exchange was injected; at Low it is normal.
    #[test]
    fn clear_server_pdus_are_refused_when_the_server_encrypts_all() {
        let n: u32 = 3233;
        let indication = |flags: u16, body: &[u8]| {
            let data = [&flags.to_le_bytes()[..], &[0, 0], body].concat();
            let m = SendDataIndication { initiator_id: 1002, channel_id: 1003, user_data: Cow::Owned(data) };
            ironrdp::pdu::encode_vec(&X224(McsMessage::SendDataIndication(m))).unwrap()
        };
        let legacy = |level: u32| {
            let mut l = Legacy::with_random(Vec::<u8>::new(), [6u8; 32]);
            let cert = proprietary_cert(&n.to_le_bytes()[..2], 17);
            l.server = Some(ServerKey { method: METHOD_128, level, random: [8u8; 32], cert, modulus: n.into(), exponent: 17u32.into(), len: 2 });
            l.session = Some(Session::new(&[6u8; 32], &[8u8; 32]));
            l
        };
        let mut high = legacy(3);
        high.incoming(indication(0x0080, b"license")).unwrap();
        high.incoming(indication(0x4000, b"heartbeat")).unwrap();
        assert!(high.incoming(indication(0, b"deactivate all")).unwrap_err().to_string().contains("unencrypted"));
        assert!(high.incoming(fast_path(0, b"bitmap")).is_err());
        let mut low = legacy(1);
        assert_eq!(low.incoming(indication(0, b"update")).unwrap(), {
            let m = SendDataIndication { initiator_id: 1002, channel_id: 1003, user_data: Cow::Owned(b"update".to_vec()) };
            ironrdp::pdu::encode_vec(&X224(McsMessage::SendDataIndication(m))).unwrap()
        });
        low.incoming(fast_path(0, b"bitmap")).unwrap();
    }
}
