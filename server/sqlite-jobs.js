// Local equivalent of the existing server-only PostgreSQL job contract.
// Every claim is committed before a caller can start work or send mail.
export function sqliteJobs(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bb_schedule (
      uid TEXT PRIMARY KEY, due INTEGER NOT NULL,
      lease_until INTEGER NOT NULL DEFAULT 0, lease_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS bb_schedule_due ON bb_schedule(due,lease_until);
    CREATE TABLE IF NOT EXISTS bb_outbox (
      uid TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','accepted','unknown','failed')),
      created INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(uid,id)
    );
    CREATE INDEX IF NOT EXISTS bb_outbox_user ON bb_outbox(uid,created DESC);
  `);
  function execute(name,args) {
    const {p_op:op,p_uid:uid='',p_id:id='',p_value:value='',p_kind:kind='',p_now:now=Date.now()}=args;
    if(!Number.isSafeInteger(now))throw Error('invalid timestamp');
    if(name==='bb_due')return {due:!!db.prepare('SELECT 1 FROM bb_schedule WHERE due<=? AND lease_until<? LIMIT 1').get(now,now)};
    if(name!=='bb_jobs')throw Error('unsupported local RPC');
    if(op==='claim') {
      const row=db.prepare("SELECT uid FROM bb_schedule WHERE due<=? AND lease_until<? AND (?='' OR uid=?) ORDER BY due,uid LIMIT 1").get(now,now,uid,uid);
      if(!row)return {};
      if(!id)throw Error('lease id required');
      db.prepare('UPDATE bb_schedule SET lease_until=?,lease_id=? WHERE uid=?').run(now+360000,id,row.uid);
      return {uid:row.uid};
    }
    if(!uid)throw Error('user required');
    switch(op) {
      case 'status': {
        const row=db.prepare('SELECT due,lease_until FROM bb_schedule WHERE uid=?').get(uid);
        return row?{running:row.lease_until>now,queued:row.due<=now&&row.lease_until<=now}:{};
      }
      case 'enroll':
        db.prepare('INSERT INTO bb_schedule(uid,due) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET due=excluded.due').run(uid,now);break;
      case 'finish':
        db.prepare("UPDATE bb_schedule SET due=?,lease_until=0,lease_id='' WHERE uid=? AND lease_id=?").run(now,uid,id);break;
      case 'remove':
        db.prepare('DELETE FROM bb_schedule WHERE uid=?').run(uid);
        db.prepare('DELETE FROM bb_outbox WHERE uid=?').run(uid);break;
      case 'enqueue':
        db.prepare('INSERT INTO bb_outbox(uid,id,payload,kind,created,updated) VALUES(?,?,?,?,?,?) ON CONFLICT(uid,id) DO NOTHING').run(uid,id,value,kind,now,now);break;
      case 'mail_claim': {
        // A crash after SMTP acceptance is ambiguous: never silently send again.
        db.prepare("UPDATE bb_outbox SET state='unknown',updated=? WHERE uid=? AND state='sending' AND updated<?").run(now,uid,now-240000);
        const row=db.prepare("SELECT id,payload FROM bb_outbox WHERE uid=? AND state='pending' ORDER BY created,id LIMIT 1").get(uid);
        if(!row)return {};
        db.prepare("UPDATE bb_outbox SET state='sending',updated=? WHERE uid=? AND id=?").run(now,uid,row.id);
        return {id:row.id,payload:row.payload};
      }
      case 'mail_done':
        db.prepare("UPDATE bb_outbox SET state=?,updated=? WHERE uid=? AND id=? AND state='sending'").run(kind,now,uid,id);break;
      case 'mail_cancel':
        db.prepare("UPDATE bb_outbox SET state='failed',updated=? WHERE uid=? AND state='pending'").run(now,uid);break;
      case 'history':
        return {messages:db.prepare('SELECT id,kind,state,created,updated FROM bb_outbox WHERE uid=? ORDER BY created DESC,id LIMIT 30').all(uid).map(row=>({...row}))};
      default:throw Error('unsupported job operation');
    }
    return {};
  }
  return {async rpc(name,args={}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const data=execute(name,args);db.exec('COMMIT');return {data,error:null};
    } catch {
      db.exec('ROLLBACK');return {data:null,error:{code:'LOCAL_DATABASE_ERROR'}};
    }
  }};
}
