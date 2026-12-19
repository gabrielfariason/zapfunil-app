// Roda no contexto da página do WhatsApp Web (world: MAIN), onde o WPP (wa-js) está disponível.
// Faz a ponte entre o content script e o WhatsApp.
(function () {
  'use strict';
  const TAG = 'ZAPFUNIL';

  function post(payload) {
    window.postMessage(Object.assign({ __zf: TAG, dir: 'toContent' }, payload), '*');
  }

  function wid(id) {
    if (!id) return null;
    if (typeof id === 'string') return id;
    return id._serialized || (id.toString && id.toString()) || null;
  }

  function waitReady() {
    return new Promise((resolve) => {
      const check = () => {
        if (window.WPP && WPP.isFullReady) return resolve(true);
        setTimeout(check, 500);
      };
      check();
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // "data:audio/ogg; codecs=opus;base64,..." → "data:audio/ogg;base64,..."
  // (o WhatsApp recusa data URL com parâmetros/espaços: erro invalid_data_url)
  function cleanDataUrl(u) {
    if (typeof u !== 'string') return u;
    const m = /^data:([^,]*),/.exec(u);
    if (!m) return u;
    const parts = m[1].split(';').map((x) => x.trim()).filter(Boolean);
    const b64 = parts.some((x) => x.toLowerCase() === 'base64');
    const type = parts[0] && parts[0].includes('/') ? parts[0].toLowerCase() : 'application/octet-stream';
    return 'data:' + type + (b64 ? ';base64' : '') + u.slice(m[0].length - 1);
  }

  const LABEL = { image: '📷 Foto', video: '🎬 Vídeo', ptt: '🎤 Áudio', audio: '🎵 Áudio', document: '📄 Documento', sticker: '🌟 Figurinha', location: '📍 Localização', vcard: '👤 Contato', multi_vcard: '👤 Contatos', revoked: '🚫 Mensagem apagada', call_log: '📞 Chamada', ciphertext: '⏳ Aguardando mensagem', poll_creation: '📊 Enquete' };
  function labelOf(m) {
    const base = LABEL[m.type] || '• ' + (m.type || 'mensagem');
    const d = Math.round(m.duration || 0);
    const dur = (m.type === 'ptt' || m.type === 'audio' || m.type === 'video') && d ? ' ' + Math.floor(d / 60) + ':' + String(d % 60).padStart(2, '0') : '';
    return base + dur;
  }
  function preview(m) {
    if (!m) return '';
    if (m.type === 'chat') return String(m.body || '').slice(0, 120);
    return labelOf(m) + (m.caption ? ': ' + String(m.caption).slice(0, 80) : '');
  }
  function serializeMsg(m) {
    try {
      if (!m || !m.id) return null;
      const out = { id: wid(m.id), fromMe: !!m.id.fromMe, t: m.t || 0, type: m.type, ack: m.ack || 0 };
      if (m.type === 'chat') out.text = String(m.body || '').slice(0, 4000);
      else {
        out.text = m.caption ? String(m.caption).slice(0, 2000) : '';
        out.label = labelOf(m);
        if ((m.type === 'image' || m.type === 'video' || m.type === 'sticker') && typeof m.body === 'string' && /^\/9j\/|^iVBOR/.test(m.body) && m.body.length < 30000) {
          out.thumb = (m.body.startsWith('iVBOR') ? 'data:image/png;base64,' : 'data:image/jpeg;base64,') + m.body;
        }
        if (m.type === 'document') out.file = m.filename || m.caption || 'arquivo';
        if (m.duration) out.duration = Math.round(m.duration);
      }
      return out;
    } catch (e) {
      return null;
    }
  }

  // "marcar todos" sem @ no texto: a menção vai escondida, todo mundo é notificado
  const memberCache = new Map();
  async function mentionList(chatId, opts) {
    if (opts && Array.isArray(opts.mentionIds) && opts.mentionIds.length && /@g\.us$/.test(chatId) && !opts.mentionAll) return opts.mentionIds.map(String);
    if (!opts || !opts.mentionAll || !/@g\.us$/.test(chatId)) return null;
    const c = memberCache.get(chatId);
    if (c && Date.now() - c.at < 10 * 60000) return c.ids;
    let me = '';
    try { me = wid(WPP.conn.getMyUserId()); } catch (e) {}
    const ps = await WPP.group.getParticipants(chatId);
    const ids = (ps || []).map((p) => wid(p.id)).filter((x) => x && x !== me);
    memberCache.set(chatId, { at: Date.now(), ids });
    return ids;
  }

  // ---------------------------------------------------------------- ÁUDIO PTT compatível com o celular
  // O WhatsApp do celular só toca "áudio gravado" em Ogg/Opus leve (mono, ~16–32 kbps, páginas pequenas), igual ao que
  // o próprio app grava. MP3 ou Opus de alta taxa chegam como "não foi possível reproduzir". Reencoda no navegador (WebCodecs).
  const pttCache = new Map();
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function opusInfo(u8) {
    // taxa média aproximada: bytes / duração (lida da última granule do Ogg)
    const txt = new TextDecoder('latin1').decode(u8.subarray(0, 120));
    if (!txt.startsWith('OggS') || txt.indexOf('OpusHead') < 0) return null;
    let last = -1;
    for (let p = u8.length - 27; p >= 0 && p > u8.length - 70000; p--) {
      if (u8[p] === 0x4f && u8[p + 1] === 0x67 && u8[p + 2] === 0x67 && u8[p + 3] === 0x53) { last = p; break; }
    }
    if (last < 0) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset);
    const gran = dv.getUint32(last + 6, true) + dv.getUint32(last + 10, true) * 4294967296;
    const secs = gran / 48000;
    let maxPage = 0;
    for (let p = 0; p < u8.length - 27; ) {
      if (u8[p] === 0x4f && u8[p + 1] === 0x67 && u8[p + 2] === 0x67 && u8[p + 3] === 0x53) {
        const n = u8[p + 26];
        let len = 0;
        for (let k = 0; k < n; k++) len += u8[p + 27 + k];
        maxPage = Math.max(maxPage, len);
        p += 27 + n + len;
      } else p++;
    }
    return { kbps: secs > 0 ? (u8.length * 8) / 1000 / secs : 999, maxPage };
  }
  const OGG_CRC = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      t[i] = r >>> 0;
    }
    return t;
  })();
  function oggPage(packets, granule, serial, seq, flags) {
    const lace = [];
    for (const pk of packets) {
      let n = pk.length;
      while (n >= 255) { lace.push(255); n -= 255; }
      lace.push(n);
    }
    const body = packets.reduce((a, p) => a + p.length, 0);
    const page = new Uint8Array(27 + lace.length + body);
    const dv = new DataView(page.buffer);
    page.set([0x4f, 0x67, 0x67, 0x53, 0, flags]);
    dv.setUint32(6, granule % 4294967296, true);
    dv.setUint32(10, Math.floor(granule / 4294967296), true);
    dv.setUint32(14, serial, true);
    dv.setUint32(18, seq, true);
    page[26] = lace.length;
    page.set(lace, 27);
    let off = 27 + lace.length;
    for (const pk of packets) { page.set(pk, off); off += pk.length; }
    let crc = 0;
    for (let i = 0; i < page.length; i++) crc = ((crc << 8) ^ OGG_CRC[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
    dv.setUint32(22, crc, true);
    return page;
  }
  async function encodeOpusOgg(bytes) {
    if (typeof AudioEncoder === 'undefined') throw new Error('sem WebCodecs');
    const ctx0 = new OfflineAudioContext(1, 48000, 48000);
    const decoded = await ctx0.decodeAudioData(bytes.slice().buffer);
    // mono 48 kHz
    const len = Math.ceil(decoded.duration * 48000);
    const off = new OfflineAudioContext(1, len, 48000);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start();
    const pcm = (await off.startRendering()).getChannelData(0);
    const packets = [];
    let err = null;
    const enc = new AudioEncoder({ output: (chunk) => { const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); packets.push(b); }, error: (e) => (err = e) });
    const base = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000 };
    try {
      enc.configure(Object.assign({}, base, { opus: { application: 'voip', frameDuration: 20000, complexity: 10 } }));
    } catch (e) {
      enc.configure(base);
    }
    const STEP = 4800;
    for (let i = 0; i < pcm.length; i += STEP) {
      const part = pcm.subarray(i, Math.min(pcm.length, i + STEP));
      enc.encode(new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: part.length, numberOfChannels: 1, timestamp: Math.round((i / 48000) * 1e6), data: part }));
    }
    await enc.flush();
    enc.close();
    if (err) throw err;
    if (!packets.length) throw new Error('nada codificado');
    const serial = (Math.random() * 4294967295) >>> 0;
    const PRESKIP = 312;
    const head = new Uint8Array(19);
    head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 1]);
    new DataView(head.buffer).setUint16(10, PRESKIP, true);
    new DataView(head.buffer).setUint32(12, 48000, true);
    const vendor = new TextEncoder().encode('ZapFunil');
    const tags = new Uint8Array(8 + 4 + vendor.length + 4);
    tags.set(new TextEncoder().encode('OpusTags'));
    new DataView(tags.buffer).setUint32(8, vendor.length, true);
    tags.set(vendor, 12);
    const pages = [oggPage([head], 0, serial, 0, 0x02), oggPage([tags], 0, serial, 1, 0)];
    let seq = 2;
    let gran = PRESKIP;
    const PER = 25; // 25 × 20 ms = 0,5 s por página (páginas pequenas, como o app)
    for (let i = 0; i < packets.length; i += PER) {
      const grp = packets.slice(i, i + PER);
      gran += grp.length * 960;
      const last = i + PER >= packets.length;
      pages.push(oggPage(grp, last ? Math.min(gran, PRESKIP + pcm.length) : gran, serial, seq++, last ? 0x04 : 0));
    }
    const total = pages.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(total);
    let o2 = 0;
    for (const p of pages) { out.set(p, o2); o2 += p.length; }
    return out;
  }
  async function pttSafe(dataUrl) {
    try {
      const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(dataUrl || '');
      if (!m || !m[2]) return dataUrl;
      const mime = m[1].toLowerCase();
      const bytes = b64ToBytes(m[3]);
      if (/ogg|opus/.test(mime)) {
        const inf = opusInfo(bytes);
        if (inf && inf.kbps <= 40 && inf.maxPage <= 9000) return dataUrl; // já está no formato do app
      }
      const key = bytes.length + ':' + m[3].slice(0, 64) + m[3].slice(-64);
      if (pttCache.has(key)) return pttCache.get(key);
      const ogg = await withTimeout(encodeOpusOgg(bytes), 60000, 'converter áudio');
      const url = 'data:audio/ogg; codecs=opus;base64,' + bytesToB64(ogg);
      if (pttCache.size > 30) pttCache.clear();
      pttCache.set(key, url);
      return url;
    } catch (e) {
      console.warn('[ZapFunil] áudio: não converti, envio como está', e);
      return dataUrl;
    }
  }

  // promessa com prazo (algumas chamadas do WhatsApp às vezes nunca respondem)
  function approxBytes(dataUrl) {
    const s = String(dataUrl || ''); const i = s.indexOf(',');
    return Math.round((s.length - i - 1) * 0.75);
  }
  // espera o upload da mídia: termina quando o WhatsApp marca RESOLVED/enviado; erro de upload vira falha (funil mostra e dá pra reenviar)
  // ORDEM: o funil só manda a próxima mensagem depois que a mídia subiu de verdade.
  // Se o upload engasgar (servidor de mídia do WhatsApp pendurado), cancela e sobe de novo na hora
  // (mesma mensagem, mesma posição; nada é duplicado) em vez de esperar os vários minutos do WhatsApp.
  async function waitUpload(id, bytes) {
    if (!id || !(WPP.whatsapp && WPP.whatsapp.MsgStore)) return;
    const MB = bytes / 1048576;
    const attemptMs = (40 + Math.ceil(MB)) * 1000; // 34 MB → 74s, 60 MB → 100s por tentativa (em internet normal sobe em segundos)
    const TRIES = 4;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const stageOf = (m) => String((m && m.mediaData && m.mediaData.mediaStage) || '');
    const done = (m) => (m.ack || 0) >= 1 || stageOf(m) === 'RESOLVED' || stageOf(m) === 'SENDING';
    let msg = null;
    const t0 = Date.now();
    while (!msg) {
      try { msg = WPP.whatsapp.MsgStore.get(id) || null; } catch (e) {}
      if (msg) break;
      if (Date.now() - t0 > 10000) return; // não achou a mensagem (versão diferente do WhatsApp): não trava o funil
      await sleep(500);
    }
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      const ta = Date.now();
      while (Date.now() - ta < attemptMs) {
        if (done(msg)) return;
        const st = stageOf(msg);
        if (/ERROR|FAIL|NEED_UPLOAD/i.test(st)) break; // falhou: tenta de novo já
        await sleep(1000);
      }
      if (done(msg)) return;
      if (attempt === TRIES) break;
      try {
        if (stageOf(msg) !== 'NEED_UPLOAD' && msg.cancelUpload) msg.cancelUpload();
        for (let i = 0; i < 20 && stageOf(msg) !== 'NEED_UPLOAD'; i++) await sleep(250);
        if (stageOf(msg) === 'NEED_UPLOAD' && msg.resumeUpload) msg.resumeUpload();
      } catch (e) {}
      await sleep(1000);
    }
    throw new Error('o vídeo/imagem não subiu (servidor do WhatsApp instável) — funil parado aqui pra não sair fora de ordem; reenvie pelo ▶ daqui');
  }
  function withTimeout(p, ms, what) {
    let t;
    return Promise.race([Promise.resolve(p), new Promise((_, rej) => (t = setTimeout(() => rej(new Error('Tempo esgotado: ' + what)), ms)))]).finally(() => clearTimeout(t));
  }
  // "digitando…/gravando…" é só enfeite: nunca pode travar o envio. Não espera a duração aqui
  // (quem espera é a extensão) e desiste rápido se o WhatsApp não responder.
  async function presence(fn, chatId) {
    try {
      await withTimeout(WPP.chat[fn](chatId), 3000, fn);
      return true;
    } catch (e) {
      if (/Tempo esgotado/.test(e.message)) return false; // WhatsApp não respondeu: segue sem o enfeite
    }
    try {
      if (WPP.chat.find) await withTimeout(WPP.chat.find(chatId), 3000, 'find');
      await withTimeout(WPP.chat[fn](chatId), 3000, fn);
      return true;
    } catch (e) {
      return false;
    }
  }

  async function resolveChatId(target) {
    // target pode ser "5511999999999", "5511999999999@c.us" ou id de grupo "...@g.us"
    if (!target) throw new Error('Contato vazio');
    if (/@(c\.us|g\.us|lid|newsletter)$/.test(target)) return target;
    const digits = String(target).replace(/\D/g, '');
    if (digits.length < 8) throw new Error('Número inválido: ' + target);
    const res = await WPP.contact.queryExists(digits + '@c.us');
    if (!res || !res.wid) throw new Error('Número não tem WhatsApp: ' + digits);
    return wid(res.wid);
  }

  // Fotos de perfil: cache de 12h, buscadas aos poucos (no máximo 3 de cada vez)
  const pics = new Map(); // id -> { url, at }
  let picBusy = false;
  async function fillPics(ids) {
    if (picBusy) return;
    picBusy = true;
    try {
      const todo = ids.filter((id) => { const c = pics.get(id); return !c || Date.now() - c.at > 12 * 3600000; }).slice(0, 40);
      for (let i = 0; i < todo.length; i += 3) {
        await Promise.all(todo.slice(i, i + 3).map(async (id) => {
          let url = null;
          try { url = (await WPP.contact.getProfilePictureUrl(id)) || null; } catch (e) {}
          pics.set(id, { url, at: Date.now() });
        }));
      }
    } finally {
      picBusy = false;
    }
  }

  function contactName(chatId) {
    try {
      const c = WPP.whatsapp.ContactStore && WPP.whatsapp.ContactStore.get(chatId);
      // nome salvo tipo "1agosto28_172" (etiqueta de lead) não é nome: usa o nome que a pessoa colocou no WhatsApp
      const isName = (n) => !!n && /\p{L}/u.test(n) && !/[\d_@]/.test(String(n).trim().split(/\s+/)[0]);
      if (c) return [c.name, c.pushname, c.verifiedName].find(isName) || c.name || c.pushname || c.verifiedName || c.formattedName || '';
    } catch (e) {}
    try {
      const chat = WPP.chat.get(chatId);
      if (chat) return chat.formattedTitle || chat.name || '';
    } catch (e) {}
    return '';
  }

  const methods = {
    async ready() {
      await waitReady();
      return true;
    },
    // Conectar este WhatsApp Web pelo número (código de 8 letras, sem QR Code)
    async linkCode(phone) {
      const t0 = Date.now();
      while (!(window.WPP && WPP.isReady && WPP.conn && WPP.conn.genLinkDeviceCodeForPhoneNumber)) {
        if (Date.now() - t0 > 30000) throw new Error('WhatsApp ainda carregando, tente de novo');
        await sleep(500);
      }
      if (WPP.isFullReady) throw new Error('Este WhatsApp já está conectado');
      const num = String(phone || '').replace(/\D/g, '');
      if (num.length < 10) throw new Error('Número inválido');
      return await WPP.conn.genLinkDeviceCodeForPhoneNumber(num, true);
    },
    async status() {
      return { ready: !!(window.WPP && WPP.isFullReady), version: window.WPP ? WPP.version : null };
    },
    async activeChat() {
      const chat = WPP.chat.getActiveChat();
      if (!chat) return null;
      const id = wid(chat.id);
      return { id, name: contactName(id), isGroup: /@g\.us$/.test(id) };
    },
    // número de telefone (só dígitos, com DDI) de uma conversa — também para conversas @lid
    async phoneOf(chatId) {
      const id = String(chatId || '');
      if (/@c\.us$/.test(id)) return id.replace(/@.*/, '');
      if (/@lid$/.test(id)) {
        try {
          const e = await withTimeout(WPP.contact.getPnLidEntry(id), 4000, 'lid');
          if (e && e.phoneNumber) return wid(e.phoneNumber).replace(/@.*/, '');
        } catch (e) {}
      }
      return '';
    },
    async resolve(target) {
      const id = await chatKey(await resolveChatId(target));
      return { id, name: contactName(id) };
    },
    async contactName(chatId) {
      return contactName(chatId);
    },
    // nome que a pessoa colocou no próprio WhatsApp (não o nome salvo nos contatos)
    async profileName(chatId) {
      const ids = [chatId];
      try {
        if (/@lid$/.test(chatId)) {
          const e = await withTimeout(WPP.contact.getPnLidEntry(chatId), 3000, 'lid');
          if (e && e.phoneNumber) ids.push(wid(e.phoneNumber));
        }
      } catch (e) {}
      for (const id of ids) {
        try {
          const c = WPP.whatsapp.ContactStore && WPP.whatsapp.ContactStore.get(id);
          const n = c && (c.pushname || c.verifiedName);
          if (n) return String(n);
        } catch (e) {}
      }
      return '';
    },
    async openChat(chatId) {
      await WPP.chat.openChatBottom(chatId);
      return true;
    },
    // "digitando…/gravando…" é só enfeite: contato sem conversa aberta ainda (disparo em massa) dava
    // "Chat not found" e derrubava o envio. Agora abre a conversa se precisar e, se mesmo assim falhar, segue sem.
    async typing(chatId, ms) {
      return presence('markIsComposing', chatId, ms);
    },
    async recording(chatId, ms) {
      return presence('markIsRecording', chatId, ms);
    },
    async paused(chatId) {
      try { await withTimeout(WPP.chat.markIsPaused(chatId), 3000, 'paused'); } catch (e) {}
      return true;
    },
    async sendText(chatId, text, opts) {
      const o = { createChat: true, linkPreview: true, waitForAck: false };
      const ml = await mentionList(chatId, opts);
      if (ml) o.mentionedList = ml;
      const r = await WPP.chat.sendTextMessage(chatId, text, o);
      return { id: wid(r && r.id) };
    },
    async sendFile(chatId, dataUrl, opts) {
      const o = Object.assign({ createChat: true, waitForAck: false }, opts || {});
      const ml = await mentionList(chatId, o);
      delete o.mentionAll;
      delete o.mentionIds;
      if (ml) o.mentionedList = ml;
      if (o.type === 'audio' && o.isPtt) {
        o.waveform = true;
        // áudio "gravado na hora" precisa ser Opus leve igual ao do celular; MP3 ou Opus pesado não toca no celular de quem recebe
        dataUrl = await pttSafe(dataUrl);
      }
      const r = await WPP.chat.sendFileMessage(chatId, cleanDataUrl(dataUrl), o);
      const id = wid(r && r.id);
      // vídeo/imagem/documento: só segue o funil quando o upload terminar de verdade
      // (antes seguia na hora e, se o servidor de mídia do WhatsApp engasgasse, tudo ficava na fila com relógio)
      if (!(o.type === 'audio' && o.isPtt)) await waitUpload(id, approxBytes(dataUrl));
      return { id };
    },
    // grupos em que você está (para agendar/disparar)
    async listGroups() {
      const chats = await WPP.chat.list({ onlyGroups: true });
      return chats.slice(0, 1000).map((c) => {
        let size = 0;
        try { size = (c.groupMetadata && c.groupMetadata.participants && (c.groupMetadata.participants.length || c.groupMetadata.participants.getModelsArray().length)) || 0; } catch (e) {}
        let ro = false;
        try { ro = !!(c.groupMetadata && c.groupMetadata.announce && !c.groupMetadata.participants.iAmAdmin()); } catch (e) {}
        return { id: wid(c.id), name: c.formattedTitle || c.name || (c.groupMetadata && c.groupMetadata.subject) || '', size, onlyAdmins: ro };
      }).filter((g) => /@g\.us$/.test(g.id));
    },
    // membros de um grupo com número (para disparo no privado). Quem o WhatsApp esconde o número fica de fora.
    async groupMembers(groupId) {
      const ps = (await WPP.group.getParticipants(groupId)) || [];
      let me = '';
      try { me = wid(WPP.conn.getMyUserId()).replace(/@.*/, ''); } catch (e) {}
      const out = [];
      let hidden = 0;
      for (const p of ps) {
        const id = wid(p.id);
        let num = /@c\.us$/.test(id) ? id.replace(/@.*/, '') : '';
        if (!num) {
          try { if (p.phoneNumber) num = wid(p.phoneNumber).replace(/@.*/, ''); } catch (e) {}
        }
        if (!num) {
          try { const e = await WPP.contact.getPnLidEntry(id); if (e && e.phoneNumber && e.phoneNumber.id) num = String(e.phoneNumber.id); } catch (e) {}
        }
        if (me && (num === me || id.replace(/@.*/, '') === me)) continue;
        if (!num) { hidden++; continue; }
        out.push({ number: num, name: contactName(num + '@c.us') || contactName(id) || '', admin: !!(p.isAdmin || p.isSuperAdmin) });
      }
      return { members: out, hidden };
    },
    async listChats() {
      const chats = await WPP.chat.list({ onlyUsers: true });
      return chats.slice(0, 2000).map((c) => {
        const id = wid(c.id);
        return { id, name: contactName(id) };
      });
    },
    async recentChats(n) {
      const chats = await WPP.chat.list({ onlyUsers: true, count: n || 60 });
      return chats.map((c) => {
        const id = wid(c.id);
        let last = null;
        try {
          last = c.msgs && c.msgs.last ? c.msgs.last() : null;
        } catch (e) {}
        const pc = pics.get(id);
        return {
          id,
          name: contactName(id) || c.formattedTitle || '',
          pic: pc && pc.url ? pc.url : null,
          t: c.t || 0,
          unread: c.unreadCount || 0,
          last: last ? { fromMe: !!(last.id && last.id.fromMe), text: preview(last), ack: last.ack || 0 } : null
        };
      });
    },
    async loadPics(ids) {
      fillPics(ids || []).catch(() => {});
      return true;
    },
    // Mensagem da tela (data-id) -> conteúdo para salvar no ZapFunil (baixa a mídia)
    async msgForSave(key) {
      const chat = WPP.chat.getActiveChat();
      if (!chat) throw new Error('Abra a conversa primeiro');
      let arr = [];
      try {
        arr = chat.msgs.getModelsArray ? chat.msgs.getModelsArray() : chat.msgs._models || [];
      } catch (e) {}
      let m = arr.find((x) => x.id && (x.id.id === key || wid(x.id) === key));
      if (!m) {
        const more = await WPP.chat.getMessages(wid(chat.id), { count: 400 });
        m = more.find((x) => x.id && (x.id.id === key || wid(x.id) === key));
      }
      if (!m) throw new Error('Não encontrei essa mensagem. Role a conversa até ela e tente de novo.');
      if (m.isViewOnce) throw new Error('Mensagem de visualização única não pode ser salva');
      const out = { type: m.type, fromMe: !!(m.id && m.id.fromMe), caption: m.caption || '', duration: Math.round(m.duration || 0), filename: m.filename || '' };
      if (m.type === 'chat') {
        out.text = String(m.body || '');
        return out;
      }
      if (!['ptt', 'audio', 'image', 'video', 'document', 'sticker'].includes(m.type)) throw new Error('Esse tipo de mensagem não dá para salvar (' + (LABEL[m.type] || m.type) + ')');
      let blob;
      try {
        blob = await WPP.chat.downloadMedia(wid(m.id));
      } catch (e) {
        throw new Error('Não consegui baixar a mídia (pode ter expirado no WhatsApp). Tente reenviar ou baixar e subir no painel.');
      }
      if (blob.size > 30 * 1024 * 1024) throw new Error('Arquivo grande demais (' + Math.round(blob.size / 1048576) + ' MB). Limite: 30 MB.');
      out.mime = m.mimetype || blob.type || '';
      out.size = blob.size;
      out.data = await new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(cleanDataUrl(fr.result));
        fr.onerror = () => rej(new Error('Falha ao ler a mídia'));
        fr.readAsDataURL(blob);
      });
      return out;
    },
    async unreadTotal() {
      const chats = await WPP.chat.list({ onlyUsers: true, onlyWithUnreadMessage: true });
      return chats.reduce((s, c) => s + (c.unreadCount > 0 ? c.unreadCount : c.unreadCount < 0 ? 1 : 0), 0);
    },
    async chatMessages(chatId, n) {
      const msgs = await WPP.chat.getMessages(chatId, { count: n || 40 });
      return msgs.map(serializeMsg).filter(Boolean);
    },
    async listLabels() {
      try {
        const labels = await WPP.labels.getAllLabels();
        return labels.map((l) => ({ id: l.id, name: l.name }));
      } catch (e) {
        return [];
      }
    },
    async chatsByLabel(labelId) {
      const chats = await WPP.chat.list({ withLabels: [String(labelId)] });
      const out = [];
      for (const c of chats) {
        const id = wid(c.id);
        if (/@g\.us$/.test(id)) continue;
        let number = /@c\.us$/.test(id) ? id.replace(/@.*/, '') : '';
        if (!number) {
          try { const e = await WPP.contact.getPnLidEntry(id); if (e && e.phoneNumber && e.phoneNumber.id) number = String(e.phoneNumber.id); } catch (e) {}
        }
        out.push({ id, number, name: contactName(id) || (number ? contactName(number + '@c.us') : '') });
      }
      return out;
    },
    // ---- etiquetas do WhatsApp Business (jornada do lead)
    async labelsAll() {
      const ls = await WPP.labels.getAllLabels();
      return ls.map((l) => ({ id: String(l.id), name: l.name, count: l.count || 0, color: l.hexColor || '' }));
    },
    // coloca as etiquetas `add` (cria se não existir) e tira as `remove` que o contato tiver
    async applyLabels(chatId, add, remove) {
      chatId = await chatKey(chatId);
      add = (add || []).filter(Boolean);
      remove = (remove || []).filter(Boolean);
      const created = [];
      for (const n of add) {
        if (!(await findLabel(n))) {
          await WPP.labels.addNewLabel(n, { labelColor: labelColor(n) });
          created.push(n);
        }
      }
      const all = await WPP.labels.getAllLabels();
      const byName = (n) => all.find((l) => normName(l.name) === normName(n));
      const cur = chatLabels(chatId);
      const ops = [];
      for (const n of add) {
        const l = byName(n);
        if (l && !(cur && cur.includes(String(l.id)))) ops.push({ labelId: String(l.id), type: 'add' });
      }
      for (const n of remove) {
        const l = byName(n);
        if (l && (!cur || cur.includes(String(l.id))) && !add.some((a) => normName(a) === normName(n))) ops.push({ labelId: String(l.id), type: 'remove' });
      }
      if (ops.length) await WPP.labels.addOrRemoveLabels(chatId, ops);
      return { ok: true, ops: ops.length, created };
    },
    async labelsEnsure(names) {
      const created = [];
      for (const n of names || []) {
        if (!(await findLabel(n))) {
          await WPP.labels.addNewLabel(n, { labelColor: labelColor(n) });
          created.push(n);
        }
      }
      return { created };
    },
    // reorganizar: passa todos os contatos da etiqueta antiga para a nova (tirando a antiga)
    async labelMove(fromId, toName) {
      const from = (await WPP.labels.getAllLabels()).find((l) => String(l.id) === String(fromId));
      if (!from) throw new Error('Etiqueta não encontrada');
      const chats = await WPP.chat.list({ withLabels: [String(fromId)] });
      let n = 0;
      for (const c of chats) {
        const id = wid(c.id);
        await methods.applyLabels(id, toName ? [toName] : [], [from.name]);
        n++;
      }
      return { moved: n };
    },
    // venda NOVA: põe no grupo de alunos; se a pessoa não deixa ser adicionada (privacidade), manda o link no privado
    async groupAddOrInvite(groupId, chatId) {
      const parts = (await WPP.group.getParticipants(groupId).catch(() => [])) || [];
      const ids = parts.map((x) => wid(x.id));
      let pn = '';
      try { const e = await WPP.contact.getPnLidEntry(chatId); pn = e && e.phoneNumber ? wid(e.phoneNumber) : ''; } catch (e) {}
      if (ids.includes(chatId) || (pn && ids.includes(pn))) return { already: true };
      let code = 0;
      try {
        const addId = pn || chatId; // grupo aceita o número (@c.us)
        const r = await withTimeout(WPP.group.addParticipants(groupId, [addId]), 20000, 'adicionar no grupo');
        const v = r && (r[addId] || r[chatId] || Object.values(r)[0]);
        code = Number((v && (v.code || v.status)) || 0);
        if (!code && v && !v.invite_code) code = 200;
      } catch (e) {
        code = 0;
      }
      if (code === 200) return { added: true };
      if (code === 409) return { already: true };
      // não deu para adicionar direto: link de convite no privado
      const inv = await withTimeout(WPP.group.getInviteCode(groupId), 15000, 'link do grupo');
      const link = 'https://chat.whatsapp.com/' + String(inv).replace(/^.*chat\.whatsapp\.com\//, '');
      await WPP.chat.sendTextMessage(chatId, 'aqui o link pra você entrar no grupo dos alunos 👇\n' + link, { createChat: true, waitForAck: false, linkPreview: true });
      return { invited: true, code };
    },
    async labelDelete(id) {
      await WPP.labels.deleteLabel(String(id));
      return { ok: true };
    }
  };
  // conversa que já existe guardada pelo id novo do WhatsApp (@lid): usa ele, senão etiqueta/histórico vão pro lugar errado
  async function chatKey(id) {
    if (!/@c\.us$/.test(id || '')) return id;
    try {
      if (WPP.chat.get(id)) return id;
      const e = await withTimeout(WPP.contact.getPnLidEntry(id), 4000, 'lid');
      const lid = e && e.lid ? wid(e.lid) : '';
      if (lid && WPP.chat.get(lid)) return lid;
    } catch (e) {}
    return id;
  }
  const normName = (n) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  async function findLabel(n) {
    return (await WPP.labels.getAllLabels()).find((l) => normName(l.name) === normName(n));
  }
  function chatLabels(chatId) {
    try {
      const c = WPP.chat.get(chatId);
      if (c && Array.isArray(c.labels)) return c.labels.map(String);
    } catch (e) {}
    return null; // não deu para ler: tenta tirar mesmo assim
  }
  // cor fixa por etapa (paleta do WhatsApp Business tem 20 cores, índices 0–19)
  function labelColor(n) {
    const k = normName(n);
    const map = { abordado: 0, conversando: 1, apresentacao: 2, proposta: 3, 'link enviado': 4, frio: 9 };
    for (const [w, c] of Object.entries(map)) if (k === w || k === 'nova ' + w) return k.startsWith('nova') ? c + 10 : c;
    if (k.startsWith('aluno')) return 5;
    let h = 0;
    for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % 20;
  }

  window.addEventListener('message', async (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d || d.__zf !== TAG || d.dir !== 'toPage') return;
    const fn = methods[d.method];
    if (!fn) return post({ id: d.id, error: 'Método desconhecido: ' + d.method });
    try {
      if (d.method !== 'ready' && d.method !== 'status' && d.method !== 'linkCode') await waitReady();
      const result = await fn.apply(null, d.args || []);
      post({ id: d.id, result });
    } catch (e) {
      post({ id: d.id, error: (e && (e.message || e.code)) || String(e) });
    }
  });

  // Eventos de mensagens novas (para os gatilhos)
  waitReady().then(() => {
    post({ event: 'ready', data: { version: WPP.version } });
    WPP.on('conn.logout', () => post({ event: 'logout', data: {} }));
    WPP.on('chat.new_message', (msg) => {
      try {
        if (!msg || msg.isNewMsg === false) return;
        const fromMe = !!(msg.id && msg.id.fromMe);
        const chatId = wid(msg.id && msg.id.remote) || wid(msg.from);
        if (!chatId || chatId === 'status@broadcast') return;
        post({
          event: 'message',
          data: {
            chatId,
            fromMe,
            isGroup: /@g\.us$/.test(chatId),
            type: msg.type,
            body: typeof msg.body === 'string' && (msg.type === 'chat') ? msg.body : (msg.caption || ''),
            preview: preview(msg),
            name: contactName(chatId),
            author: /@g\.us$/.test(chatId) && !fromMe ? wid(msg.author) || '' : '',
            authorName: /@g\.us$/.test(chatId) && !fromMe && msg.author ? contactName(wid(msg.author)) || msg.notifyName || '' : '',
            t: msg.t
          }
        });
      } catch (e) {}
    });
    // alguém entrou num grupo (para a mensagem de boas-vindas)
    WPP.on('group.participant_changed', (e) => {
      try {
        if (!e || (e.action !== 'add' && e.action !== 'join')) return;
        const parts = (e.participants || []).map(String);
        post({ event: 'groupJoin', data: { groupId: String(e.groupId), action: e.action, participants: parts, names: parts.map((x) => contactName(x) || '') } });
      } catch (err) {}
    });
  });
})();
