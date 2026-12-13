importScripts('common.js', 'config.js', 'remote.js', 'host.js');

// Clique no ícone abre o painel de controle
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
});

// Mensagens do content script / painel
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && typeof msg.type === 'string' && msg.type.startsWith('remote:')) {
    const fn = {
      'remote:status': () => ZFRemote.status(),
      'remote:login': () => ZFRemote.login(msg.email, msg.password),
      'remote:signup': () => ZFRemote.signup(msg.email, msg.password),
      'remote:logout': () => ZFRemote.logout(),
      'remote:claim': () => ZFRemote.claim(),
      'remote:finish': () => ZFRemote.finish(msg.id, msg.ok, msg.result),
      'remote:publish': () => ZFRemote.publish(msg.data),
      'remote:chat': () => ZFRemote.publishChat(msg.chatId, msg.data),
      'remote:audio': () => ZFRemote.audioGet(msg.path),
      'remote:audioDel': () => ZFRemote.audioDel(msg.path),
      'remote:notify': () => ZFRemote.notify(msg.payload),
      'remote:hookInfo': () => ZFRemote.hookInfo(),
      'remote:salesLog': () => ZFRemote.salesLog()
    }[msg.type];
    if (!fn) return;
    Promise.resolve()
      .then(fn)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((e) => sendResponse({ ok: false, error: e.message || String(e) }));
    return true;
  }
  // painel pede a lista de grupos: pergunta para a aba do WhatsApp
  if (msg && msg.type === 'wa:groups') {
    chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }).then(async (tabs) => {
      let last = 'Abra o WhatsApp Web neste Chrome para carregar os grupos';
      for (const t of tabs) {
        try {
          const r = await chrome.tabs.sendMessage(t.id, { type: 'zf:groups' });
          if (r && r.list) return sendResponse(r);
          if (r && r.error) last = r.error;
        } catch (e) {}
      }
      sendResponse({ error: last });
    });
    return true;
  }
  // painel → WhatsApp (etiquetas etc.): tenta a aba que está no comando primeiro
  if (msg && msg.type === 'wa:call') {
    chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }).then(async (tabs) => {
      let last = 'Abra o WhatsApp Web neste navegador';
      for (const t of tabs) {
        try {
          const r = await chrome.tabs.sendMessage(t.id, { type: 'zf:call', method: msg.method, args: msg.args || [] });
          if (r && 'result' in r) return sendResponse(r);
          if (r && r.error) last = r.error;
        } catch (e) {}
      }
      sendResponse({ error: last });
    });
    return true;
  }
  if (msg && msg.type === 'wa:gmembers') {
    chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }).then(async (tabs) => {
      let last = 'Abra o WhatsApp Web neste Chrome para puxar os membros';
      for (const t of tabs) {
        try {
          const r = await chrome.tabs.sendMessage(t.id, { type: 'zf:gmembers', groupId: msg.groupId });
          if (r && r.members) return sendResponse(r);
          if (r && r.error) last = r.error;
        } catch (e) {}
      }
      sendResponse({ error: last });
    });
    return true;
  }
  if (msg && msg.type === 'wa:gtick') {
    chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }).then(async (tabs) => {
      if (!tabs.length) return sendResponse({ ok: false, why: 'closed' });
      let why = '';
      const dead = [];
      for (const t of tabs) {
        try {
          const r = await chrome.tabs.sendMessage(t.id, { type: 'zf:gtick' });
          if (r && r.ok) return sendResponse(r);
          if (r && r.why) why = r.why;
        } catch (e) {
          dead.push(t.id);
        }
      }
      // ninguém respondeu: a aba está aberta mas sem a extensão → recarrega e o envio sai quando voltar
      if (dead.length === tabs.length) {
        for (const id of dead) { lastRevive.delete(id); await reviveWa(id, 'enviar agora'); }
        return sendResponse({ ok: false, why: 'reloaded' });
      }
      sendResponse({ ok: false, why: why || 'loading' });
    });
    return true;
  }
  if (msg && msg.type === 'wa:gsend') {
    chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }).then(async (tabs) => {
      let last = 'Abra o WhatsApp Web neste Chrome para enviar';
      for (const t of tabs) {
        try {
          const r = await chrome.tabs.sendMessage(t.id, { type: 'zf:gsend', postId: msg.postId, groups: msg.groups, targets: msg.targets });
          if (r && r.ok) return sendResponse(r);
          if (r && r.error) last = r.error;
        } catch (e) {}
      }
      sendResponse({ error: last });
    });
    return true;
  }
  if (msg && msg.type === 'openDashboard') {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html' + (msg.hash || '')) });
  }
  if (msg && msg.type === 'focusWhatsApp') {
    chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }, (tabs) => {
      if (tabs.length) {
        chrome.tabs.update(tabs[0].id, { active: true });
        chrome.windows.update(tabs[0].windowId, { focused: true });
        sendResponse({ ok: true });
      } else {
        chrome.tabs.create({ url: 'https://web.whatsapp.com/' });
        sendResponse({ ok: false });
      }
    });
    return true;
  }
});

// Primeira instalação: se existir seed.json na pasta e ainda não houver dados, carrega como ponto de partida.
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason !== 'install') return;
  try {
    const cur = await chrome.storage.local.get(['items', 'funnels']);
    if ((cur.items && cur.items.length) || (cur.funnels && cur.funnels.length)) return;
    const res = await fetch(chrome.runtime.getURL('seed.json'));
    if (!res.ok) return;
    const seed = await res.json();
    const out = {};
    for (const k of ['items', 'funnels', 'remarketing', 'triggers', 'schedules', 'campaigns', 'settings']) if (seed[k]) out[k] = seed[k];
    await chrome.storage.local.set(out);
  } catch (e) {
    // sem seed.json: começa vazio
  }
});

// ---------------------------------------------------------------- relógio + celular
// O Chrome desacelera timers de abas escondidas. Daqui (service worker) mandamos um "tick" por
// segundo para as abas do WhatsApp; cada chamada de API da extensão mantém este worker acordado.
let leaderTabId = null;
try {
  chrome.storage.session.get('leaderTabId').then((d) => {
    if (d && d.leaderTabId && !leaderTabId) leaderTabId = d.leaderTabId;
  });
} catch (e) {}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'zf:leader' || !sender.tab) return;
  if (msg.leader) leaderTabId = sender.tab.id;
  else if (leaderTabId === sender.tab.id) leaderTabId = null;
  ZFHost.setTab(sender.tab.id, !!msg.leader);
  try {
    chrome.storage.session.set({ leaderTabId });
  } catch (e) {}
  // responde se este aparelho pode rodar o motor (Mac x servidor 24h)
  sendResponse(ZFHost.current());
});

// ---- vigia: se a aba do WhatsApp ficar sem a extensão rodando, recarrega ela sozinha (no máx. 1x a cada 10 min)
const deadTicks = new Map();
const lastRevive = new Map();
async function reviveWa(tabId, why) {
  if (Date.now() - (lastRevive.get(tabId) || 0) < 10 * 60000) return false;
  lastRevive.set(tabId, Date.now());
  deadTicks.delete(tabId);
  try {
    await chrome.tabs.reload(tabId);
    chrome.storage.local.set({ waRevived: { at: Date.now(), why } }).catch(() => {});
    return true;
  } catch (e) {
    return false;
  }
}
// extensão instalada/atualizada (↻): as abas do WhatsApp abertas ficam sem a extensão → recarrega
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason !== 'update' && details.reason !== 'install') return;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
    for (const t of tabs) if (t.status === 'complete' && !t.discarded) reviveWa(t.id, 'extensão atualizada');
  } catch (e) {}
});

let clockN = 0;
let remoteBusy = false;
let lastPublish = 0;
async function clock() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  } catch (e) {
    return;
  }
  for (const t of tabs) {
    chrome.tabs.sendMessage(t.id, { type: 'zf:tick' }).then(() => deadTicks.delete(t.id), (e) => {
      // aba do WhatsApp carregada mas sem a extensão rodando dentro (ex.: extensão atualizada com a aba aberta)
      if (!/Receiving end does not exist|Could not establish connection/i.test((e && e.message) || '')) return deadTicks.delete(t.id);
      if (t.status !== 'complete' || t.discarded) return;
      const n = (deadTicks.get(t.id) || 0) + 1;
      deadTicks.set(t.id, n);
      if (n === 30) reviveWa(t.id, 'a extensão parou de responder nesta aba');
    });
  }
  clockN++;
  if (clockN % 3 === 0) remoteCycle(tabs);
}
setInterval(clock, 1000);

async function remoteCycle(tabs) {
  if (remoteBusy || !ZFRemote.configured()) return;
  if (!leaderTabId || !tabs.some((t) => t.id === leaderTabId)) return;
  if (!ZFHost.current().ok) return; // outro aparelho está no comando
  remoteBusy = true;
  try {
    const st = await ZFRemote.status();
    if (!st.logged) return;
    let did = false;
    const cmds = await ZFRemote.claim();
    if (cmds.length) {
      let res = null;
      try {
        res = await chrome.tabs.sendMessage(leaderTabId, { type: 'zf:exec', cmds });
      } catch (e) {
        res = null;
      }
      if (!res || res.notReady || !Array.isArray(res.results)) {
        for (const c of cmds) await ZFRemote.release(c.id).catch(() => {});
      } else {
        for (const r of res.results) await ZFRemote.finish(r.id, r.ok, r.result).catch(() => {});
        did = true;
      }
    }
    if (did || Date.now() - lastPublish > 10000) {
      let snap = null;
      try {
        snap = await chrome.tabs.sendMessage(leaderTabId, { type: 'zf:snapshot' });
      } catch (e) {}
      if (snap) {
        snap.host = ZFHost.info();
        await ZFRemote.publish(snap);
        lastPublish = Date.now();
      }
    }
  } catch (e) {
    console.warn('[ZapFunil] remoto', e && e.message);
  } finally {
    remoteBusy = false;
  }
}

// ------------------------------------------------------------ backup automático (vai para Downloads/ZapFunil-backups)
const BK_KEYS = ['items', 'funnels', 'triggers', 'schedules', 'campaigns', 'settings', 'remarketing', 'rmktBlock', 'stats', 'gLists', 'gPosts', 'gSchedules', 'gAuto'];
const BK_DEF = { enabled: true, everyDays: 7, includeMedia: true, keep: 4 };
let bkBusy = false;
async function ensureOffscreen() {
  if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) return;
  try {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['BLOBS'], justification: 'Gerar o arquivo do backup automático' });
  } catch (e) {
    if (!/single offscreen|already/i.test(e.message || '')) throw e;
  }
}
function waitDownload(id) {
  return new Promise((resolve) => {
    const done = (ok, err) => { chrome.downloads.onChanged.removeListener(fn); clearTimeout(t); resolve({ ok, err }); };
    const fn = (d) => {
      if (d.id !== id || !d.state) return;
      if (d.state.current === 'complete') done(true);
      else if (d.state.current === 'interrupted') done(false, (d.error && d.error.current) || 'interrompido');
    };
    const t = setTimeout(() => done(false, 'demorou demais'), 120000);
    chrome.downloads.onChanged.addListener(fn);
    chrome.downloads.search({ id }).then((r) => { if (r[0] && r[0].state === 'complete') done(true); }).catch(() => {});
  });
}
function bkHash(str) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822519); }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36) + str.length.toString(36);
}
async function autoBackup(force) {
  if (bkBusy) return { ok: false, error: 'já está fazendo um backup' };
  const d = await chrome.storage.local.get(['settings', 'hostKind', 'autoBackupLast', 'autoBackupIds', 'autoBackupSig', 'autoBackupMediaSig', 'autoBackupFailAt']);
  if (d.hostKind === 'server') return { ok: false, error: 'o servidor 24h não faz backup local' };
  const cfg = Object.assign({}, BK_DEF, (d.settings && d.settings.autoBackup) || {});
  if (!force) {
    if (!cfg.enabled) return { ok: false, skipped: true };
    if (Date.now() - (d.autoBackupLast || 0) < Math.max(1, Number(cfg.everyDays) || 7) * 86400000) return { ok: false, skipped: true };
    // falhou há pouco: no máximo 1 tentativa por dia (antes tentava de hora em hora e o download aparecia toda hora)
    if (Date.now() - (d.autoBackupFailAt || 0) < 86400000) return { ok: false, skipped: true };
  }
  // só faz backup se algo mudou desde o último; mídia só vai junto se mudou alguma mídia
  const light = await chrome.storage.local.get(BK_KEYS);
  const sigData = Object.assign({}, light);
  delete sigData.stats; // contadores do relatório mudam a cada envio: não contam como "mudou algo"
  const sig = bkHash(JSON.stringify(sigData));
  const mediaSig = bkHash(JSON.stringify((light.items || []).filter((i) => i && (i.hasMedia || i.data)).map((i) => [i.id, i.mediaKb || (i.data || '').length])));
  let withMedia = !!cfg.includeMedia;
  if (!force) {
    if (sig === d.autoBackupSig) {
      await chrome.storage.local.set({ autoBackupLast: Date.now() }); // nada mudou: confere de novo só no próximo ciclo
      return { ok: false, skipped: true, unchanged: true };
    }
    if (mediaSig === d.autoBackupMediaSig) withMedia = false; // mídias iguais às do último backup completo: backup leve
  }
  bkBusy = true;
  const id = Date.now().toString(36);
  try {
    const data = light;
    data.items = await ZF.fullItems(data.items || []); // backup no formato de sempre (mídia dentro do item)
    if (!force && !(data.items || []).length && !(data.funnels || []).length) return { ok: false, skipped: true };
    if (!withMedia) {
      data.items = (data.items || []).map((i) => {
        if (!i.data) return i;
        const c = Object.assign({}, i);
        delete c.data;
        c.noMedia = true;
        return c;
      });
      data.noMedia = true;
    }
    data.__zapfunil = 1;
    data.auto = true;
    data.exportedAt = new Date().toISOString();
    const json = JSON.stringify(data);
    data.items = null; // libera memória
    await ensureOffscreen();
    const CH = 4 * 1024 * 1024;
    for (let i = 0; i < json.length; i += CH) {
      const r = await chrome.runtime.sendMessage({ target: 'zf-offscreen', type: 'chunk', id, data: json.slice(i, i + CH) });
      if (!r || !r.ok) throw new Error('falha ao montar o arquivo');
    }
    const fin = await chrome.runtime.sendMessage({ target: 'zf-offscreen', type: 'finish', id });
    if (!fin || !fin.url) throw new Error('falha ao montar o arquivo');
    const now = new Date();
    const stamp = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0') + '_' + String(now.getHours()).padStart(2, '0') + 'h' + String(now.getMinutes()).padStart(2, '0');
    const dlId = await chrome.downloads.download({ url: fin.url, filename: 'ZapFunil-backups/zapfunil-auto-' + stamp + (withMedia ? '' : '-sem-midias') + '.json', conflictAction: 'uniquify', saveAs: false });
    const res = await waitDownload(dlId);
    chrome.runtime.sendMessage({ target: 'zf-offscreen', type: 'revoke', id }).catch(() => {});
    if (!res.ok) throw new Error('download ' + res.err);
    // guarda só os N mais recentes (apaga os antigos que a própria extensão criou)
    // o último backup COM mídias nunca é apagado (os leves não têm os áudios/vídeos)
    const fullId = withMedia ? dlId : (await chrome.storage.local.get('autoBackupFullId')).autoBackupFullId;
    let ids = (d.autoBackupIds || []).concat([dlId]);
    const keep = Math.max(1, Number(cfg.keep) || 4);
    while (ids.filter((x) => x !== fullId).length > keep - (fullId && fullId !== dlId ? 1 : 0) && ids.length > 1) {
      const old = ids.find((x) => x !== fullId && x !== dlId);
      if (old === undefined) break;
      ids = ids.filter((x) => x !== old);
      await chrome.downloads.removeFile(old).catch(() => {});
      await chrome.downloads.erase({ id: old }).catch(() => {});
    }
    const [item] = await chrome.downloads.search({ id: dlId });
    const ok = { autoBackupLast: Date.now(), autoBackupIds: ids, autoBackupSig: sig, autoBackupFailAt: 0, autoBackupInfo: { at: Date.now(), size: fin.size, file: item ? item.filename : '', error: '' } };
    if (withMedia) Object.assign(ok, { autoBackupMediaSig: mediaSig, autoBackupFullId: dlId });
    await chrome.storage.local.set(ok);
    return { ok: true, size: fin.size, file: item ? item.filename : '' };
  } catch (e) {
    await chrome.storage.local.set({ autoBackupFailAt: Date.now(), autoBackupInfo: Object.assign({}, (await chrome.storage.local.get('autoBackupInfo')).autoBackupInfo || {}, { error: e.message || String(e), errorAt: Date.now() }) });
    return { ok: false, error: e.message || String(e) };
  } finally {
    bkBusy = false;
    try { if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument(); } catch (e) {}
  }
}
chrome.alarms.get('zfBackup').then((a) => { if (!a) chrome.alarms.create('zfBackup', { delayInMinutes: 3, periodInMinutes: 60 }); }).catch(() => {});
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'zfBackup') autoBackup(false).catch(() => {}); });
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'backup:now') {
    autoBackup(true).then(sendResponse);
    return true;
  }
});

// ------------------------------------------------------------ mídias separadas: migração e limpeza
// 1) itens antigos com a mídia dentro → backup automático primeiro, depois separa (nada é apagado)
// 2) mídia sem item (item excluído) só é apagada se continuar órfã em duas verificações seguidas (1h+ de intervalo)
let migBusy = false;
async function migrateMedia() {
  if (migBusy) return;
  migBusy = true;
  try {
    const { items, mediaMigratedAt } = await chrome.storage.local.get(['items', 'mediaMigratedAt']);
    if (!Array.isArray(items) || !items.some((i) => i && i.data)) return;
    const d = await chrome.storage.local.get(['hostKind', 'mediaMigrationBackup']);
    if (!mediaMigratedAt && !d.mediaMigrationBackup && d.hostKind !== 'server') { // backup antes de migrar: só 1 vez na vida
      const r = await autoBackup(true).catch((e) => ({ ok: false, error: e.message }));
      await chrome.storage.local.set({ mediaMigrationBackup: r && r.ok ? (r.file || 'ok') : 'falhou: ' + ((r && r.error) || '?') });
    }
    // relê (pode ter mudado durante o backup) e separa
    const cur = (await chrome.storage.local.get('items')).items || [];
    const sp = ZF.splitItems(cur);
    if (!Object.keys(sp.media).length) return;
    await chrome.storage.local.set(sp.media);
    // confere antes de tirar a mídia da lista
    const back = await chrome.storage.local.get(Object.keys(sp.media));
    for (const [k, v] of Object.entries(sp.media)) if (back[k] !== v) throw new Error('conferência falhou em ' + k);
    const again = (await chrome.storage.local.get('items')).items || [];
    if (JSON.stringify(again) !== JSON.stringify(cur)) return; // mudou no meio: tenta na próxima
    await chrome.storage.local.set({ items: sp.items, mediaMigratedAt: Date.now() });
  } catch (e) {
    chrome.storage.local.set({ mediaMigrationError: String(e.message || e) }).catch(() => {});
  } finally {
    migBusy = false;
  }
}
async function mediaGc() {
  try {
    const keys = chrome.storage.local.getKeys ? await chrome.storage.local.getKeys() : Object.keys(await chrome.storage.local.get(null));
    const { items, mediaOrphans } = await chrome.storage.local.get(['items', 'mediaOrphans']);
    const used = new Set((items || []).map((i) => ZF.mediaKey(i.id)));
    const orphans = keys.filter((k) => k.startsWith(ZF.MEDIA) && !used.has(k));
    const prev = (mediaOrphans && mediaOrphans.keys) || [];
    const ripe = Date.now() - ((mediaOrphans && mediaOrphans.at) || 0) > 50 * 60000;
    const del = ripe ? orphans.filter((k) => prev.includes(k)) : [];
    if (del.length) await chrome.storage.local.remove(del);
    if (ripe || !mediaOrphans) await chrome.storage.local.set({ mediaOrphans: { at: Date.now(), keys: orphans.filter((k) => !del.includes(k)) } });
  } catch (e) {}
}
setTimeout(() => migrateMedia().then(mediaGc), 4000);
// se alguém gravar a lista com mídia dentro (versão antiga aberta, importação…), separa logo depois
let migT = null;
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local' || !ch.items || !Array.isArray(ch.items.newValue)) return;
  if (!ch.items.newValue.some((i) => i && i.data)) return;
  clearTimeout(migT);
  migT = setTimeout(() => migrateMedia(), 3000);
});
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'zfBackup') migrateMedia().then(mediaGc); });

// ------------------------------------------------------------ grupos ganharam aba própria:
// agendamentos antigos com grupo viram "post + programação" na aba Grupos (uma vez só)
async function migrateGroupSchedules() {
  const d = await chrome.storage.local.get(['schedules', 'gPosts', 'gSchedules', 'gMigrated']);
  if (d.gMigrated) return;
  const sch = d.schedules || [];
  const posts = d.gPosts || [];
  const gs = d.gSchedules || [];
  const keep = [];
  for (const s of sch) {
    if (!(s.groups || []).length) { keep.push(s); continue; }
    const finished = s.status === 'done' && (s.repeat || 'none') === 'none';
    if (!finished) {
      const pid = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const m = s.mention && s.mention.on;
      posts.push({ id: pid, name: (s.useName || 'Post do agendamento') + ' (' + new Date(s.at).toLocaleDateString('pt-BR') + ')', parts: [s.targetType === 'funnel' ? { kind: 'funnel', funnelId: s.targetId, mention: !!m, delay: 0 } : { kind: 'item', itemId: s.targetId, mention: !!m, delay: 0 }] });
      const at = new Date(s.at);
      const hm = String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0');
      const base = { id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), postId: pid, targets: { lists: [], groups: s.groups }, enabled: s.status !== 'paused', createdAt: Date.now(), done: {}, lateMin: 120 };
      if ((s.repeat || 'none') === 'none') gs.push(Object.assign(base, { mode: 'once', at: s.at }));
      else gs.push(Object.assign(base, { mode: 'week', days: s.repeat === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : [at.getDay()], times: [hm] }));
    }
    if ((s.numbers || []).length) keep.push(Object.assign({}, s, { groups: [], mention: null }));
  }
  await chrome.storage.local.set({ gPosts: posts, gSchedules: gs, schedules: keep, gMigrated: Date.now() });
}
setTimeout(() => migrateGroupSchedules().catch(() => {}), 2500);

// Jornada do lead (1x): liga cada funil existente à sua etiqueta pelo nome — 1/2/3/4 APEX e Afiliado → Vendas,
// NOVA 1–4 → NOVA, "link" → Link enviado. Funil que já tem etiqueta escolhida não é tocado.
function stageForFunnel(name) {
  const n = String(name || '').toLowerCase();
  const num = (n.match(/(?:^|[^\d])([1-4])(?![\d.])/) || [])[1];
  if (/^\s*nova\b/.test(n) && num) return ['NOVA Abordado', 'NOVA Conversando', 'NOVA Apresentação', 'NOVA Proposta'][num - 1];
  if (/apex|afiliado/.test(n)) {
    if (/link/.test(n)) return 'Link enviado';
    if (num) return ['Abordado', 'Conversando', 'Apresentação', 'Proposta'][num - 1];
  }
  return '';
}
async function seedFunnelStages() {
  const d = await chrome.storage.local.get(['funnels', 'zfStagesSeeded']);
  if (d.zfStagesSeeded || !Array.isArray(d.funnels)) return;
  let n = 0;
  const funnels = d.funnels.map((f) => {
    if (f.stage !== undefined) return f;
    const s = stageForFunnel(f.name);
    if (!s) return f;
    n++;
    return Object.assign({}, f, { stage: s });
  });
  if (n) {
    // relê na hora de gravar (algo pode ter mudado nesse meio-tempo, ex.: importação) e só aplica as etiquetas por id
    const map = {};
    funnels.forEach((f) => { if (f.stage) map[f.id] = f.stage; });
    const cur = (await chrome.storage.local.get('funnels')).funnels || [];
    await chrome.storage.local.set({ funnels: cur.map((f) => (f.stage === undefined && map[f.id] ? Object.assign({}, f, { stage: map[f.id] }) : f)) });
  }
  await chrome.storage.local.set({ zfStagesSeeded: Date.now() });
}
setTimeout(() => seedFunnelStages().catch(() => {}), 6000);


// (1x) remarketing da NOVA: adiciona as 4 regras e as 7 mensagens (só o que ainda não existe; nada é apagado ou trocado)
const NOVA_RMKT_ITEMS = [{"id": "nova-rm1-t1", "type": "text", "name": "NOVA Rmkt 1 · Viu minha mensagem?", "text": "opa {primeiro_nome}, conseguiu ver minha mensagem?", "folder": "NOVA Trader"}, {"id": "nova-rm2-t1", "type": "text", "name": "NOVA Rmkt 2 · Tem 10 min agora?", "text": "e aí, consegue tirar 10 min agora?", "folder": "NOVA Trader"}, {"id": "nova-rm2-t2", "type": "text", "name": "NOVA Rmkt 2 · Quando tiver um tempinho", "text": "{primeiro_nome}, quando tiver um tempinho me fala que te explico rapidinho 🙏", "folder": "NOVA Trader"}, {"id": "nova-rm3-t1", "type": "text", "name": "NOVA Rmkt 3 · Assistiu os vídeos?", "text": "conseguiu assistir os vídeos?", "folder": "NOVA Trader"}, {"id": "nova-rm3-t2", "type": "text", "name": "NOVA Rmkt 3 · Ficou dúvida?", "text": "ficou alguma dúvida? pode mandar aqui que eu te respondo", "folder": "NOVA Trader"}, {"id": "nova-rm4-t1", "type": "text", "name": "NOVA Rmkt 4 · O que achou?", "text": "e aí, o que achou?", "folder": "NOVA Trader"}, {"id": "nova-rm4-t2", "type": "text", "name": "NOVA Rmkt 4 · Ficou com dúvidas?", "text": "opa amg, vc ficou com dúvidas? fiquei aguardando seu retorno...", "folder": "NOVA Trader"}];
const NOVA_RMKT_RULES = [{"id": "nova-rmkt-1", "name": "NOVA Rmkt 1 · Abordado", "enabled": true, "mode": "no_reply", "triggers": ["funnel:nova-funil-1", "label:NOVA Abordado"], "stages": [{"delay": 10800, "delayUnit": "h", "targetType": "item", "targetId": "nova-rm1-t1"}], "stopOnManual": true, "stopOnOtherFunnel": true, "restartOnReply": true, "coldOnEnd": true, "coldHours": 24, "replyWindowHours": 72, "window": {"enabled": true, "start": "08:00", "end": "21:00", "days": [0, 1, 2, 3, 4, 5, 6]}, "maxLateHours": 0, "folder": "NOVA Trader"}, {"id": "nova-rmkt-2", "name": "NOVA Rmkt 2 · Conversando", "enabled": true, "mode": "no_reply", "triggers": ["funnel:nova-funil-2", "label:NOVA Conversando"], "stages": [{"delay": 7200, "delayUnit": "h", "targetType": "item", "targetId": "nova-rm2-t1"}, {"delay": 79200, "delayUnit": "h", "targetType": "item", "targetId": "nova-rm2-t2"}], "stopOnManual": true, "stopOnOtherFunnel": true, "restartOnReply": true, "coldOnEnd": true, "coldHours": 24, "replyWindowHours": 72, "window": {"enabled": true, "start": "08:00", "end": "21:00", "days": [0, 1, 2, 3, 4, 5, 6]}, "maxLateHours": 0, "folder": "NOVA Trader"}, {"id": "nova-rmkt-3", "name": "NOVA Rmkt 3 · Apresentação", "enabled": true, "mode": "no_reply", "triggers": ["funnel:nova-funil-3", "label:NOVA Apresentação"], "stages": [{"delay": 21600, "delayUnit": "h", "targetType": "item", "targetId": "nova-rm3-t1"}, {"delay": 151200, "delayUnit": "h", "targetType": "item", "targetId": "nova-rm3-t2"}], "stopOnManual": true, "stopOnOtherFunnel": true, "restartOnReply": true, "coldOnEnd": true, "coldHours": 24, "replyWindowHours": 72, "window": {"enabled": true, "start": "08:00", "end": "21:00", "days": [0, 1, 2, 3, 4, 5, 6]}, "maxLateHours": 0, "folder": "NOVA Trader"}, {"id": "nova-rmkt-4", "name": "NOVA Rmkt 4 · Proposta", "enabled": true, "mode": "no_reply", "triggers": ["funnel:nova-funil-4", "label:NOVA Proposta"], "stages": [{"delay": 7200, "delayUnit": "h", "targetType": "item", "targetId": "nova-rm4-t1"}, {"delay": 79200, "delayUnit": "h", "targetType": "item", "targetId": "nova-rm4-t2"}], "stopOnManual": true, "stopOnOtherFunnel": true, "restartOnReply": true, "coldOnEnd": true, "coldHours": 24, "replyWindowHours": 72, "window": {"enabled": true, "start": "08:00", "end": "21:00", "days": [0, 1, 2, 3, 4, 5, 6]}, "maxLateHours": 0, "folder": "NOVA Trader"}];
async function seedNovaRmkt() {
  const d = await chrome.storage.local.get(['items', 'remarketing', 'funnels', 'zfNovaRmkt1', 'hostKind']);
  if (d.zfNovaRmkt1 || !Array.isArray(d.items) || !Array.isArray(d.funnels)) return;
  if (!d.funnels.some((f) => f.id === 'nova-funil-1')) return; // sem os funis NOVA aqui: não faz nada
  const haveI = new Set(d.items.map((i) => i.id));
  const haveR = new Set((d.remarketing || []).map((r) => r.id));
  const addI = NOVA_RMKT_ITEMS.filter((i) => !haveI.has(i.id));
  const addR = NOVA_RMKT_RULES.filter((r) => !haveR.has(r.id));
  // relê na hora de gravar (o WhatsApp/painel podem ter mexido nesse meio-tempo)
  const cur = await chrome.storage.local.get(['items', 'remarketing']);
  const out = {};
  if (addI.length) out.items = (cur.items || []).concat(addI.filter((i) => !(cur.items || []).some((x) => x.id === i.id)));
  if (addR.length) out.remarketing = (cur.remarketing || []).concat(addR.filter((r) => !(cur.remarketing || []).some((x) => x.id === r.id)));
  out.zfNovaRmkt1 = Date.now();
  await chrome.storage.local.set(out);
}
setTimeout(() => seedNovaRmkt().catch(() => {}), 8000);

// (1x) checkout preenchido na NOVA: cria a mensagem "NOVA - Pedir dados" e liga o ✍️ no "NOVA - Link R$199" (só adiciona/marca; nada é apagado)
const NOVA_ASK_ITEM = { id: 'nova-pedir-dados', type: 'text', name: 'NOVA - Pedir dados', folder: 'NOVA Trader', askData: true,
  text: 'perfeitoo! vou te pedir so 2 infos aqui, ai já te mando o link com tudo preenchido, aí é só finalizar 🙏\n\n1: seu nome completo\n2: seu e-mail' };
async function seedNovaPrefill() {
  const d = await chrome.storage.local.get(['items', 'zfNovaPrefill1']);
  if (d.zfNovaPrefill1 || !Array.isArray(d.items)) return;
  const link = d.items.find((i) => i.id === 'mx3luwk6x86lon' || (i.type === 'text' && /^nova\s*-\s*link\b/i.test(i.name || '') && /pay\.hub\.la/.test(i.text || '')));
  if (!link) return; // sem a mensagem do link da NOVA aqui: não faz nada
  const cur = (await chrome.storage.local.get('items')).items || [];
  const items = cur.map((i) => (i.id === link.id && !i.prefill ? Object.assign({}, i, { prefill: true }) : i));
  if (!items.some((i) => i.id === NOVA_ASK_ITEM.id)) {
    const at = items.findIndex((i) => i.id === link.id);
    items.splice(at < 0 ? items.length : at, 0, Object.assign({}, NOVA_ASK_ITEM));
  }
  await chrome.storage.local.set({ items, zfNovaPrefill1: Date.now() });
}
setTimeout(() => seedNovaPrefill().catch(() => {}), 9000);

// (1x) ✍️ checkout preenchido também nos links da APEX (Hubla e o secundário da Hotmart) — só marca; o texto não muda
async function seedApexPrefill() {
  const d = await chrome.storage.local.get(['items', 'zfApexPrefill1']);
  if (d.zfApexPrefill1 || !Array.isArray(d.items)) return;
  const IDS = ['zv-c0e975d0-0828', 'zv-73ea8177-4157'];
  const cur = (await chrome.storage.local.get('items')).items || [];
  let n = 0;
  const items = cur.map((i) => {
    if (IDS.indexOf(i.id) < 0 || i.prefill || i.type !== 'text') return i;
    n++;
    return Object.assign({}, i, { prefill: true });
  });
  await chrome.storage.local.set(n ? { items, zfApexPrefill1: Date.now() } : { zfApexPrefill1: Date.now() });
}
setTimeout(() => seedApexPrefill().catch(() => {}), 10000);


// (1x) tira a regra "acesso vitalicio → APEX" (produto não deve disparar nada)
(async () => {
  try {
    const d = await chrome.storage.local.get(['settings', 'zfSalesFix1']);
    if (d.zfSalesFix1) return;
    const st = d.settings;
    if (st && st.sales && Array.isArray(st.sales.rules)) {
      const rules = st.sales.rules.filter((r) => ZF.normalizeText(r.match || '') !== 'acesso vitalicio');
      if (rules.length !== st.sales.rules.length) await chrome.storage.local.set({ settings: Object.assign({}, st, { sales: Object.assign({}, st.sales, { rules }) }) });
    }
    await chrome.storage.local.set({ zfSalesFix1: Date.now() });
  } catch (e) {}
})();
