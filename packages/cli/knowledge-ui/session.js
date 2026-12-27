// Only keep the credential and the synchronized view for this page's lifetime.
export function readCredential(text, origin) {
  let data;
  try { data = JSON.parse(text); } catch { /* The validation below reports malformed files. */ }
  if (!data || typeof data.token!=='string' || typeof data.account!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(data.token) || !/^[\w.-]{1,160}$/.test(data.account || '') ||
      !['ask','allow','off'].includes(data.policy ?? 'allow')) {
    throw Error('请选择新版个人凭证 exchange.json。');
  }
  if (origin !== data.origin) throw Error('凭证中的服务地址与此网站不同，请核对地址。');
  return data;
}

export class Session {
  #key;
  #cancel = new AbortController();
  #epoch = '';
  #seq = 0;
  #unresolved;
  #syncId = 0;
  entries = new Map();
  constructor(file, onExpire) {
    this.#key = file.token;
    this.account = file.account;
    this.policy = file.policy ?? 'allow';
    this.onExpire = onExpire;
  }

  close() {
    this.#cancel.abort();
    this.#key = '';
    this.entries.clear();
    this.admin = null;
    this.#unresolved = null;
  }

  get pending() { return this.#unresolved?.op; }
  get locked() { return this.policy === 'off' || this.me?.readOnly; }

  async request(path, method='GET', body) {
    if (!this.#key || !path.startsWith('/v1/') || path.includes('..')) throw Error('请重新登录。');
    const signal = this.#cancel.signal;
    let res, data;
    try {
      res = await fetch(path, {
        method, cache:'no-store', credentials:'omit', redirect:'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers:{authorization:'Bearer '+this.#key, 'x-agora-account':this.account, 'content-type':'application/json'},
        body: body && JSON.stringify(body)
      });
      if (res.status === 401 && res.headers.get('x-agora-exchange') === '1') {
        this.close();
        this.onExpire();
        throw Error('个人凭证已失效，请重新登录。');
      }
      if (!signal.aborted) data = await res.json();
    } catch (error) {
      if (signal.aborted) throw error;
      throw Error('连接中断，请检查网络后重试。');
    }
    signal.throwIfAborted();
    if (res.headers.get('x-agora-account') !== this.account) throw Error('无法核对账号，请检查个人凭证。');
    if (!res.ok) throw Object.assign(Error(data?.message || '知识服务未能完成操作。'), {status:res.status});
    return data;
  }

  async sync() {
    const ticket=++this.#syncId;
    const me = await this.request('/v1/me');
    if (me.name !== this.account || !['admin','member'].includes(me.role)) throw Error('账号或角色不匹配。');
    let seq = this.#seq, epoch = this.#epoch, next = new Map(this.entries);
    let reset=false;
    for (;;) {
      let page;
      try {
        page = await this.request('/v1/changes?since='+seq+(epoch?'&epoch='+encodeURIComponent(epoch):''));
      } catch (e) {
        if (e.status !== 409 || !epoch || reset) throw e;
        reset=true;
        seq = 0;
        epoch = '';
        next.clear();
        continue;
      }
      if (page.since !== seq || epoch && page.epoch !== epoch) throw Error('同步位置已失效，请刷新。');
      epoch = page.epoch;
      for (const change of page.changes) {
        if (change.seq !== ++seq) throw Error('变更记录缺失，请刷新。');
        for (const id of change.removed) next.delete(id);
        for (const row of change.entries) next.set(row.id,{...row,seq});
      }
      if (page.next !== seq || page.more && page.next === page.since) throw Error('无法读取下一页。');
      if (!page.more) break;
    }
    const admin = me.role === 'admin' ? await this.request('/v1/admin/list') : null;
    this.#cancel.signal.throwIfAborted();
    if (ticket!==this.#syncId) throw Error('同步状态已变化，请刷新。');
    this.entries = next;
    this.me = me;
    this.admin = admin;
    this.#seq = seq;
    this.#epoch = epoch;
  }

  // Never issue a fresh creation when the original response may only have been lost.
  async publish(method, path, fields) {
    if (this.locked) throw Error('当前策略或服务处于只读状态。');
    const key = JSON.stringify([method,path,fields]);
    if (this.pending && key !== this.#unresolved.key) throw Error('请先核对上一次操作的回执。');
    if (this.pending) {
      try {
        const receipt = await this.request('/v1/receipts/'+this.pending);
        this.#unresolved = null;
        return receipt;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    this.#unresolved ??= {key,op:crypto.randomUUID()};
    try {
      const result = await this.request(path, method, {...fields,op:this.pending});
      this.#unresolved = null;
      return result;
    } catch (error) {
      if (error.status && error.status < 500) this.#unresolved = null;
      throw error;
    }
  }

  async recover() {
    if (!this.pending) return;
    return this.publish(...JSON.parse(this.#unresolved.key));
  }
}

export function searchEntries(entries, query, tag, noteRows=[]) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = text => terms.every(t => text.toLowerCase().includes(t));
  const text = e => [e.id,e.title,...(e.tags||[]),e.author,e.scope,e.content,...(e.aliases||[])].join('\n');
  const notes = new Set(terms.length ? noteRows.filter(n=>!n.accepted && matches(text(n))).map(n=>n.target) : []);
  return entries.filter(e => (!tag || e.tags?.includes(tag)) && (!terms.length || matches(text(e)) || notes.has(e.id)))
    .sort((a,b) => (terms.length && Number(matches(b.title))-Number(matches(a.title))) || (b.seq || 0)-(a.seq || 0));
}
