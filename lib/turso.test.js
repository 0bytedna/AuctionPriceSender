const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createClient}=require('@libsql/client');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {TursoStore,fromEnv}=require('../lib/turso');
const books=require('../lib/buyerBook');

if (process.argv[2] === '--fixture') {
  exerciseStore(process.argv[3]).catch(error => {console.error(error);process.exitCode=1});
} else {
  test('Turso restart, stale edits, session keys and unlink', () => {
    const dir=fs.mkdtempSync(path.join(require('os').tmpdir(),'auction-db-'));
    try {
      require('node:child_process').execFileSync(process.execPath,[__filename,'--fixture',dir],{stdio:'inherit'});
    } finally {
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });
}

async function exerciseStore(dir) {
  assert.equal(fromEnv({}),null);
  assert.throws(()=>fromEnv({TURSO_DATABASE_URL:'libsql://example'}));
  const b=await import('@whiskeysockets/baileys');

  const url='file:'+path.join(dir,'test.db').replaceAll('\\','/');
  const key=randomBytes(32);
  let db=createClient({url});

  books.ensureBookExists(dir);
  books.saveBook(dir,[{Names:'Example',Numbers:''}],books.revision(dir));
  let store=new TursoStore(db,key);
  await store.init(dir);
  const initial=await store.readBook();
  assert(initial.book.has('EXAMPLE'));
  await store.saveBook([{Names:'Buyer,Alias',Numbers:'9876543210,9123456789'}],initial.revision);
  await assert.rejects(store.saveBook([],initial.revision),/changed/);
  const auth=await store.authState(b);
  auth.state.creds.me={id:'example@s.whatsapp.net'};
  await auth.saveCreds();
  await auth.state.keys.set({session:{abc:Buffer.from('test')},'app-state-sync-key':{id:{keyData:Buffer.from('key')}}});
  assert(!(await db.execute('SELECT value FROM auction_wa')).rows.some(r=>r.value.includes('example')));
  db.close();
  db=createClient({url});
  store=new TursoStore(db,key);
  await store.init(dir);
  const saved=await store.readBook();
  assert.equal(books.lookup(saved.book,'Alias').phones.length,2);
  await assert.rejects(new TursoStore(db,randomBytes(32)).authState(b));
  const restored=await store.authState(b);
  assert.deepEqual(restored.state.creds.me,auth.state.creds.me);
  assert.deepEqual(restored.state.creds.noiseKey.private,auth.state.creds.noiseKey.private);
  assert.equal((await restored.state.keys.get('session',['abc'])).abc.toString(),'test');
  assert.equal(Buffer.from((await restored.state.keys.get('app-state-sync-key',['id'])).id.keyData).toString(),'key');
  await restored.state.keys.set({session:{abc:null}});
  assert.equal((await restored.state.keys.get('session',['abc'])).abc,undefined);
  await store.resetAuth();
  await restored.saveCreds();
  assert.equal((await db.execute('SELECT * FROM auction_wa')).rows.length,0);
  assert.equal((await store.readBook()).revision,saved.revision);
  db.close();
}
