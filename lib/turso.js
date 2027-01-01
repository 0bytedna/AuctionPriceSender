const crypto = require('node:crypto');
const books = require('./buyerBook');

function fromEnv(env = process.env) {
  const { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: authToken, WA_STORAGE_KEY: secret } = env;
  if (!url && !authToken && !secret) return null;
  if (!/^(libsql|https):\/\//.test(url || '') || !authToken || !/^[a-f0-9]{64}$/i.test(secret || '')) {
    throw new Error('Set TURSO_DATABASE_URL, TURSO_AUTH_TOKEN and a 64-character hex WA_STORAGE_KEY together.');
  }
  const db = require('@libsql/client').createClient({ url, authToken });
  return new TursoStore(db, Buffer.from(secret, 'hex'));
}

class TursoStore {
  constructor(db, key) {
    this.db = db;
    this.key = key;
    this.pending = Promise.resolve();
    this.epoch = 0;
  }

  async init(dataDir) {
    await this.db.batch([
      'CREATE TABLE IF NOT EXISTS auction_buyers (id INTEGER PRIMARY KEY, body TEXT NOT NULL, revision TEXT NOT NULL, previous TEXT)',
      'CREATE TABLE IF NOT EXISTS auction_wa (category TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY(category,id))'
    ], 'write');
    const existing = await this.db.execute('SELECT id FROM auction_buyers WHERE id=1');
    if (!existing.rows.length) {
      const seed = [...books.loadBook(dataDir).values()].map(({Names, Numbers}) => ({Names, Numbers}));
      await this.db.execute({sql:'INSERT OR IGNORE INTO auction_buyers(id,body,revision) VALUES (1,?,?)',
        args:[JSON.stringify(seed), crypto.randomUUID()]});
    }
  }

  async readBook() {
    const {rows} = await this.db.execute('SELECT body,revision FROM auction_buyers WHERE id=1');
    if (!rows.length) throw new Error('Missing Turso Buyer Book');
    return {book: books.parseBook(rows[0].body), revision: rows[0].revision};
  }

  async saveBook(buyers, expected) {
    const revision = crypto.randomUUID();
    const result = await this.db.execute({
      sql:'UPDATE auction_buyers SET previous=body,body=?,revision=? WHERE id=1 AND revision=?',
      args:[JSON.stringify(books.normalizeBook(buyers)),revision,expected || '']
    });
    if (result.rowsAffected !== 1) throw new Error('Buyer Book changed. Reload before saving.');
    return revision;
  }

  seal(category, id, json) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([category,id])));
    const data = Buffer.concat([cipher.update(json,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
  }

  open(category, id, value) {
    const data = Buffer.from(value,'base64');
    const cipher = crypto.createDecipheriv('aes-256-gcm', this.key,data.subarray(0,12));
    cipher.setAAD(Buffer.from(JSON.stringify([category,id])));
    cipher.setAuthTag(data.subarray(12,28));
    return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8');
  }

  enqueue(work) {
    const result = this.pending.then(work);
    this.pending = result.catch(() => {});
    return result;
  }

  resetAuth() {
    ++this.epoch;
    return this.enqueue(() => this.db.execute('DELETE FROM auction_wa'));
  }

  async authState({BufferJSON, initAuthCreds, proto}) {
    const epoch = this.epoch;
    const decode = (type, row) => {
      const value = JSON.parse(this.open(type,row.id,row.value),BufferJSON.reviver);
      return type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
    };
    const write = (type,id,value) => value == null
      ? {sql:'DELETE FROM auction_wa WHERE category=? AND id=?',args:[type,id]}
      : {sql:'INSERT OR REPLACE INTO auction_wa(category,id,value) VALUES(?,?,?)',
         args:[type,id,this.seal(type,id,JSON.stringify(value,BufferJSON.replacer))]};
    const commit = statements => this.enqueue(async () => {
      if (epoch !== this.epoch || !statements.length) return;
      await this.db.batch(statements,'write');
    });
    const db = this.db;
    const drain = () => this.pending;
    const keys = {
      async *listIds(type) {
        await drain();
        const {rows} = await db.execute({sql:'SELECT id FROM auction_wa WHERE category=?',args:[type]});
        for (const row of rows) yield row.id;
      },
      async *list(type) {
        await drain();
        const {rows} = await db.execute({sql:'SELECT id,value FROM auction_wa WHERE category=?',args:[type]});
        for (const row of rows) yield [row.id,decode(type,row)];
      },
      get: async (type, ids) => {
        await this.pending;
        const result = Object.create(null);
        for (let i=0; i<ids.length; i+=300) {
          const chunk = ids.slice(i,i+300);
          const {rows} = await db.execute({
            sql:'SELECT id,value FROM auction_wa WHERE category=? AND id IN (' + chunk.map(()=>'?').join(',') + ')',
            args:[type,...chunk]
          });
          for (const row of rows) result[row.id] = decode(type,row);
        }
        return result;
      },
      set: data => commit(Object.entries(data).flatMap(([type,entries]) =>
        Object.entries(entries).map(([id,value]) => write(type,id,value)))),
      clear: () => commit([{sql:'DELETE FROM auction_wa WHERE category<>?',args:['credentials']}])
    };
    const saved = await keys.get('credentials',['main']);
    const creds = saved.main || initAuthCreds();
    const saveCreds = () => commit([write('credentials','main',creds)]);
    if (!saved.main) await saveCreds();
    return {state:{creds,keys},saveCreds};
  }
}
module.exports = {fromEnv,TursoStore};
