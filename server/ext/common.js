// Utilitários compartilhados (content script e painel de controle)
const ZF = (() => {
  const DEFAULT_SETTINGS = {
    typingCps: 18,          // caracteres por segundo da "digitação" simulada
    typingMin: 1.5,         // segundos mínimos digitando
    typingMax: 9,           // segundos máximos digitando
    recordingFactor: 1,     // gravando = duração do áudio x fator
    recordingMax: 30,       // segundos máximos "gravando"
    ignoreGroups: true,
    panelSide: 'right',
    optOutWords: 'parar, sair, cancelar, nao quero mais, pare de mandar, me tira da lista',
    undoSeconds: 8,         // depois de excluir, quanto tempo o botão "Desfazer" fica na tela (0 = pedir confirmação)
    statsDays: 120,         // quantos dias o relatório guarda
    autoBackup: { enabled: true, everyDays: 7, includeMedia: true, keep: 4 },
    // Vendas (Kiwify/Hubla): qual produto vira qual aluno, boas-vindas e grupo
    sales: {
      enabled: true,
      rules: [
        { match: 'nova', kind: 'nova' },
        { match: 'afiliad', kind: 'afiliado' },
        { match: 'apex', kind: 'apex' }
      ],
      welcome: { apex: '', afiliado: '', nova: '' }, // 'funnel:id' ou 'item:id'
      novaGroupId: '',
      addToGroup: true,
      stopRmkt: true
    },
    // Variações: {oi} vira uma destas opções, sorteada a cada envio
    variations: [
      { key: 'oi', options: ['Oi', 'Olá', 'Opa', 'Oii', 'E aí'] },
      { key: 'show', options: ['Show', 'Boaa', 'Top', 'Perfeito', 'Massa'] },
      { key: 'tudo_bem', options: ['tudo bem?', 'tudo certo?', 'como você está?', 'tudo joia?'] }
    ]
  };

  let customVars = {};
  // Lista de variações → { chave: [opções] }
  function setVariations(list) {
    const out = {};
    for (const v of Array.isArray(list) ? list : []) {
      const k = String((v && v.key) || '').trim().toLowerCase();
      const opts = ((v && v.options) || []).map((o) => String(o).trim()).filter(Boolean);
      if (/^[a-z0-9_]+$/.test(k) && opts.length) out[k] = opts;
    }
    customVars = out;
    return out;
  }
  setVariations(DEFAULT_SETTINGS.variations);

  const UNIT = { s: 1, m: 60, h: 3600, d: 86400 };
  const UNIT_LABEL = { s: 'segundos', m: 'minutos', h: 'horas', d: 'dias' };

  function fmtDelay(sec) {
    sec = Math.round(sec || 0);
    if (sec >= 86400 && sec % 86400 === 0) return sec / 86400 + (sec === 86400 ? ' dia' : ' dias');
    if (sec >= 3600 && sec % 3600 === 0) return sec / 3600 + 'h';
    if (sec >= 60 && sec % 60 === 0) return sec / 60 + 'min';
    return sec + 's';
  }

  // Janela de horário: { enabled, start:'08:00', end:'21:00', days:[0..6] } (0 = domingo)
  // Devolve o primeiro instante >= ts dentro da janela.
  function nextAllowed(ts, win) {
    if (!win || !win.enabled) return ts;
    const days = Array.isArray(win.days) && win.days.length ? win.days.map(Number) : [0, 1, 2, 3, 4, 5, 6];
    const toMin = (hhmm, def) => {
      const m = String(hhmm || def).match(/^(\d{1,2}):(\d{2})$/);
      return m ? Number(m[1]) * 60 + Number(m[2]) : toMin(def, '00:00');
    };
    const start = toMin(win.start, '08:00');
    let end = toMin(win.end, '21:00');
    if (end <= start) end = start + 1;
    let d = new Date(ts);
    for (let i = 0; i < 9; i++) {
      const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      if (days.includes(new Date(dayStart).getDay())) {
        const s = dayStart + start * 60000;
        const e = dayStart + end * 60000;
        if (ts < s) return s;
        if (ts < e) return ts;
      }
      d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
      ts = Math.max(ts, d.getTime());
    }
    return ts;
  }

  function isOptOut(body, wordsCsv) {
    const t = normalizeText(body);
    if (!t) return false;
    return String(wordsCsv || '')
      .split(',')
      .map(normalizeText)
      .filter(Boolean)
      .some((w) => t === w || (w.includes(' ') ? t.includes(w) : new RegExp('(^|\\W)' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|\\W)').test(t) && t.split(' ').length <= 6));
  }

  const KEYS = ['items', 'funnels', 'triggers', 'schedules', 'campaigns', 'settings', 'triggerLog', 'history', 'remarketing', 'rmktQueue', 'rmktBlock', 'stats', 'gLists', 'gPosts', 'gSchedules', 'gAuto', 'leads'];
  const OBJ_KEYS = ['triggerLog', 'rmktBlock', 'stats', 'gAuto', 'leads'];

  // ---- Jornada do lead: cada etapa = uma etiqueta do WhatsApp Business. O lead fica em 1 etapa por jornada;
  // entrar numa etapa tira as outras da mesma jornada e as das jornadas em "clears".
  const DEFAULT_JOURNEYS = [
    { id: 'vendas', name: 'Vendas (APEX + Afiliado)', clears: ['frio'], stages: ['Abordado', 'Conversando', 'Apresentação', 'Proposta', 'Link enviado'] },
    { id: 'nova', name: 'NOVA', clears: ['frio'], stages: ['NOVA Abordado', 'NOVA Conversando', 'NOVA Apresentação', 'NOVA Proposta'] },
    { id: 'alunos', name: 'Alunos', multi: true, clears: ['vendas', 'nova', 'frio'], stages: ['Aluno APEX', 'Aluno Afiliado', 'Aluno NOVA'] },
    { id: 'frio', name: 'Frio', clears: [], stages: ['Frio'] }
  ];
  function journeys(settings) {
    const j = settings && Array.isArray(settings.journeys) && settings.journeys.length ? settings.journeys : DEFAULT_JOURNEYS;
    return j;
  }
  function journeyOf(settings, stage) {
    return journeys(settings).find((j) => (j.stages || []).includes(stage)) || null;
  }
  // o que fazer ao entrar na etapa: { add: [etapa], remove: [...], journey }
  function stagePlan(settings, stage) {
    const js = journeys(settings);
    const j = journeyOf(settings, stage);
    if (!j) return { add: [stage], remove: [], journey: null };
    const remove = j.multi ? [] : j.stages.filter((x) => x !== stage); // multi: pode ter várias (ex.: aluno de 2 produtos)
    for (const id of j.clears || []) {
      const o = js.find((x) => x.id === id);
      if (o) remove.push(...o.stages);
    }
    return { add: [stage], remove: remove.filter((x) => x !== stage), journey: j.id };
  }
  function allStages(settings) {
    return journeys(settings).flatMap((j) => j.stages || []);
  }
  function coldStage(settings) {
    const f = journeys(settings).find((j) => j.id === 'frio');
    return (f && f.stages && f.stages[0]) || 'Frio';
  }

  // "2026-11-22" no fuso local (relatório por dia)
  function dayKey(t) {
    const d = new Date(t || Date.now());
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  // pastas usadas (mensagens + funis), em ordem alfabética
  function folders(list) {
    const set = new Set();
    (list || []).forEach((x) => { const f = String((x && x.folder) || '').trim(); if (f) set.add(f); });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  async function load(keys) {
    const data = await chrome.storage.local.get(keys || KEYS);
    return {
      items: data.items || [],
      funnels: data.funnels || [],
      triggers: data.triggers || [],
      schedules: data.schedules || [],
      campaigns: data.campaigns || [],
      settings: (function () {
        const st = Object.assign({}, DEFAULT_SETTINGS, data.settings || {});
        st.autoBackup = Object.assign({}, DEFAULT_SETTINGS.autoBackup, (data.settings && data.settings.autoBackup) || {});
        setVariations(st.variations);
        return st;
      })(),
      triggerLog: data.triggerLog || {},
      leads: data.leads || {},
      history: data.history || [],
      remarketing: data.remarketing || [],
      rmktQueue: data.rmktQueue || [],
      rmktBlock: data.rmktBlock || {},
      stats: data.stats || {},
      gLists: data.gLists || [],
      gPosts: data.gPosts || [],
      gSchedules: data.gSchedules || [],
      gAuto: data.gAuto || {}
    };
  }

  // ---------------------------------------------------------------- mídias separadas
  // Áudios/vídeos/imagens ficam em chaves próprias ("media:<id>"), fora da lista de itens.
  // Assim salvar qualquer coisa não move dezenas de MB, e tudo fica rápido.
  // Itens antigos (com .data dentro) continuam funcionando: são separados na próxima gravação.
  const MEDIA = 'media:';
  const mediaKey = (id) => MEDIA + id;
  function splitItems(arr) {
    const media = {};
    const items = (arr || []).map((i) => {
      if (!i || typeof i.data !== 'string' || !i.data) return i;
      media[mediaKey(i.id)] = i.data;
      const c = Object.assign({}, i);
      delete c.data;
      c.hasMedia = true;
      c.mediaKb = Math.round((i.data.length * 0.75) / 1024);
      return c;
    });
    return { items, media };
  }
  async function getMedia(id) {
    const k = mediaKey(id);
    return (await chrome.storage.local.get(k))[k] || '';
  }
  // devolve uma cópia do item com .data (lendo a mídia se precisar)
  async function withMedia(item) {
    if (!item || item.data || !item.hasMedia) return item;
    return Object.assign({}, item, { data: await getMedia(item.id) });
  }
  // lista completa no formato antigo (com .data e sem os campos internos) — para backup e sincronização
  async function fullItems(arr) {
    const need = (arr || []).filter((i) => i && !i.data && i.hasMedia).map((i) => mediaKey(i.id));
    const got = need.length ? await chrome.storage.local.get(need) : {};
    return (arr || []).map((i) => {
      if (!i || (!i.hasMedia && !i.data)) return i;
      const c = Object.assign({}, i);
      if (!c.data && got[mediaKey(i.id)]) c.data = got[mediaKey(i.id)];
      delete c.hasMedia;
      delete c.mediaKb;
      return c;
    });
  }
  // grava; se for a lista de itens, separa as mídias antes (mídia primeiro, depois a lista)
  async function save(obj) {
    if (!obj || !Array.isArray(obj.items)) return chrome.storage.local.set(obj);
    const { items, media } = splitItems(obj.items);
    if (Object.keys(media).length) await chrome.storage.local.set(media);
    return chrome.storage.local.set(Object.assign({}, obj, { items }));
  }

  function normalizeNumber(raw) {
    const s = String(raw || '').trim();
    let d = s.replace(/\D/g, '');
    if (!d) return '';
    // Com "+" ou "00" na frente = já tem DDI, mantém como está
    if (s.startsWith('+')) return d;
    if (d.startsWith('00')) return d.slice(2);
    // Número brasileiro sem DDI (10 ou 11 dígitos) -> adiciona 55
    if ((d.length === 10 || d.length === 11) && !d.startsWith('55')) d = '55' + d;
    return d;
  }

  function greeting(date) {
    const h = (date || new Date()).getHours();
    if (h < 5) return 'Boa noite';
    if (h < 12) return 'Bom dia';
    if (h < 18) return 'Boa tarde';
    return 'Boa noite';
  }

  // Variáveis: {nome} {primeiro_nome} {saudacao} {Saudacao} {data} {hora} {numero}
  // Spintax: {opção 1|opção 2|opção 3}

  // nome "estilizado" (𝐆𝐚𝐛𝐫𝐢𝐞𝐥, 𝓖𝓪𝓫𝓻𝓲𝓮𝓵, Ｇａｂｒｉｅｌ, ɢᴀʙʀɪᴇʟ…) → "Gabriel"; tira emoji/enfeite
  const SMALLCAPS = { 'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h', 'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p', 'ǫ': 'q', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z' };
  function cleanName(raw) {
    let t = String(raw || '').normalize('NFKC');
    t = t.replace(/[\u1D00-\u1D22\u0262\u029C\u026A\u029F\u0274\u0280\u028F\uA730\uA731\u01EB\u0299]/g, (c) => SMALLCAPS[c] || c);
    t = t.replace(/[\u{1F1E6}-\u{1F1FF}]/gu, (c) => String.fromCharCode(c.codePointAt(0) - 0x1F1E6 + 65)); // 🇬🇦🇧 → GAB
    t = t.replace(/[^\p{L}\p{M}\s'’-]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (!/\p{L}/u.test(t)) return '';
    // TUDO MAIÚSCULO ou tudo minúsculo → Primeira Maiúscula
    if (t === t.toUpperCase() || t === t.toLowerCase()) t = t.toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
    return t;
  }
  function applyVars(text, ctx) {
    if (!text) return '';
    ctx = ctx || {};
    // ctx.greet = nome do perfil do WhatsApp (ou o que você editou); sem ele, usa ctx.name
    const name = ctx.greet !== undefined ? cleanName(ctx.greet) : String(ctx.name || '').trim();
    // {primeiro_nome}: só se parecer nome de gente ("1agosto28_172" ou "+55 11…" viram vazio → "eaiii, tudo bem?")
    const tok = name.split(/\s+/).find((w) => /[\p{L}\d]/u.test(w)) || '';
    let first = /[\d_@]/.test(tok) ? '' : tok.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
    const now = new Date();
    const g = greeting(now);
    const map = {
      nome: name,
      primeiro_nome: first,
      saudacao: g.toLowerCase(),
      Saudacao: g,
      data: now.toLocaleDateString('pt-BR'),
      hora: now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
      numero: (ctx.number || '').replace(/@.*/, ''),
      grupo: ctx.group || '',
      membro: ctx.member || ''
    };
    // 1º) variações cadastradas: {oi} → "Olá" ({Oi} = primeira letra maiúscula)
    let out = text.replace(/\{([A-Za-z0-9_]+)\}/g, (m, key) => {
      const opts = customVars[key.toLowerCase()];
      if (!opts || Object.prototype.hasOwnProperty.call(map, key)) return m;
      let pick = opts[Math.floor(Math.random() * opts.length)];
      if (/^[A-Z]/.test(key)) pick = pick.charAt(0).toUpperCase() + pick.slice(1);
      return pick;
    });
    out = out.replace(/\{([^{}]+)\}/g, (m, inner) => {
      if (Object.prototype.hasOwnProperty.call(map, inner)) return map[inner];
      if (inner.includes('|')) {
        const opts = inner.split('|');
        return opts[Math.floor(Math.random() * opts.length)];
      }
      return m;
    });
    // limpa espaços duplos causados por nome vazio
    return out.replace(/ {2,}/g, ' ').replace(/ ([,.!?])/g, '$1');
  }

  function normalizeText(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function matchTrigger(trigger, body) {
    const text = normalizeText(body);
    if (!text && trigger.match !== 'any') return false;
    if (trigger.match === 'any') return true;
    const kws = (trigger.keywords || []).map(normalizeText).filter(Boolean);
    return kws.some((k) => {
      if (trigger.match === 'exact') return text === k;
      if (trigger.match === 'starts') return text.startsWith(k);
      if (trigger.match === 'word') return new RegExp('(^|\\W)' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|\\W)').test(text);
      return text.includes(k);
    });
  }

  function typeLabel(t) {
    return { text: 'Mensagem', audio: 'Áudio', image: 'Imagem', video: 'Vídeo', document: 'Documento' }[t] || t;
  }

  function typeIcon(t) {
    return { text: '💬', audio: '🎤', image: '🖼️', video: '🎬', document: '📄' }[t] || '•';
  }

  function fmtDuration(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m + ':' + String(s).padStart(2, '0');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // disparo em massa: põe de volta na fila só quem falhou (logo depois dos que já receberam)
  function campRetryFailed(c) {
    const contacts = Array.isArray(c.contacts) ? c.contacts : [];
    const prog = Math.min(c.progress || 0, contacts.length);
    const results = c.results || [];
    const okRes = [];
    const okC = [];
    const bad = [];
    for (let i = 0; i < prog; i++) {
      const r = results[i];
      if (r && r.ok) {
        okRes.push(r);
        okC.push(contacts[i]);
      } else bad.push(contacts[i]);
    }
    if (!bad.length) return { n: 0, camp: c };
    const camp = Object.assign({}, c, {
      contacts: okC.concat(bad, contacts.slice(prog)),
      results: okRes,
      progress: okC.length,
      sent: okRes.length,
      failed: 0,
      lastError: '',
      status: c.status === 'done' || c.status === 'error' ? 'paused' : c.status
    });
    return { n: bad.length, camp };
  }

  // ---- checkout preenchido: completa links da Hubla, Kiwify e Hotmart com nome, e-mail e telefone do lead
  // buyer = { name, email, phone (só dígitos, com ou sem 55) }
  function checkoutParams(host, b) {
    const ph = String(b.phone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    const p = [];
    if (/hotmart\.com$/.test(host)) {
      if (b.name) p.push(['name', b.name]);
      if (b.email) p.push(['email', b.email]);
      if (ph) { p.push(['phoneac', ph.slice(0, 2)]); p.push(['phonenumber', ph.slice(2)]); }
    } else {
      if (b.name) p.push(['name', b.name]);
      if (b.email) p.push(['email', b.email]);
      if (ph) p.push(['phone', ph]);
    }
    return p;
  }
  const CHECKOUT_RE = /https?:\/\/(pay\.hub\.la|pay\.kiwify\.com(?:\.br)?|pay\.hotmart\.com)\/[^\s<>"')]+/gi;
  function prefillCheckout(text, buyer) {
    if (!buyer || !(buyer.name || buyer.email || buyer.phone)) return text;
    return String(text || '').replace(CHECKOUT_RE, (url) => {
      try {
        const u = new URL(url);
        checkoutParams(u.hostname, buyer).forEach(([k, v]) => { if (!u.searchParams.has(k)) u.searchParams.set(k, v); });
        return u.toString();
      } catch (e) {
        return url;
      }
    });
  }
  const hasCheckout = (text) => { CHECKOUT_RE.lastIndex = 0; const r = CHECKOUT_RE.test(String(text || '')); CHECKOUT_RE.lastIndex = 0; return r; };
  // lê nome completo e e-mail de uma resposta do lead ("1: João Silva / 2: joao@x.com", em uma ou várias mensagens)
  function parseBuyer(text) {
    const out = {};
    const t = String(text || '');
    const em = t.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/);
    if (em) out.email = em[0].toLowerCase();
    for (let line of t.split(/\n|;|\||,(?=\s*(?:\d\s*[:.)-]|e-?mail|nome))|\s(?=\d\s*[:.)\-–]\s)/i)) {
      line = line.replace(/[A-Za-z0-9._%+-]+@\S+/g, ' ')
        .replace(/^\s*\d\s*[:.)\-–]\s*/, '')
        .replace(/^\s*(meu\s+)?(nome(\s+completo)?|e-?mail)\s*(é|e|:|-)?\s*/i, '')
        .replace(/[*_~"“”]/g, '')
        .trim();
      if (!line || /\d/.test(line)) continue;
      const words = line.split(/\s+/).filter(Boolean);
      if (words.length < 2 || words.length > 7) continue;
      if (!words.every((w) => /^[A-Za-zÀ-ÖØ-öø-ÿ'.-]+$/.test(w))) continue;
      if (/\b(meu|minha|segue|aqui|obrigad|valeu|blz|beleza|ok|show|pode|quero|vou|tudo|bom|boa|oi|ola|olá)\b/i.test(line) && words.length < 4) continue;
      out.name = words.map((w) => (/^(da|de|do|das|dos|e)$/i.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(' ');
      break;
    }
    return out;
  }

  return { cleanName, prefillCheckout, hasCheckout, parseBuyer, DEFAULT_JOURNEYS, journeys, journeyOf, stagePlan, allStages, coldStage, campRetryFailed, DEFAULT_SETTINGS, setVariations, dayKey, folders, MEDIA, mediaKey, splitItems, getMedia, withMedia, fullItems, KEYS, OBJ_KEYS, UNIT, UNIT_LABEL, fmtDelay, nextAllowed, isOptOut, uid, load, save, normalizeNumber, applyVars, matchTrigger, normalizeText, typeLabel, typeIcon, fmtDuration, escapeHtml, greeting };
})();
