//! Test-only libpq transport. One pg-pool lease, one PGconn, including rollback.
//! Only the database package supplies SQL. No user identity or policy here.
use napi::{
    bindgen_prelude::{Either, Object},
    Env, Error, Result,
};
use napi_derive::napi;
use std::{
    collections::HashMap,
    ffi::{c_char, c_int, c_void, CStr, CString},
    io::Write,
    ptr::{null, NonNull},
    sync::mpsc::{sync_channel, SyncSender},
};

type Ptr = *mut c_void;
type Text = *const c_char;
#[cfg_attr(windows, link(name = "libpq", kind = "raw-dylib"))]
#[cfg_attr(not(windows), link(name = "pq"))]
unsafe extern "C" {
    fn PQsetNoticeProcessor(
        conn: Ptr,
        callback: Option<extern "C" fn(Ptr, Text)>,
        arg: Ptr,
    ) -> Option<extern "C" fn(Ptr, Text)>;
    fn PQconnectdb(url: Text) -> Ptr;
    fn PQstatus(conn: Ptr) -> c_int;
    fn PQtransactionStatus(conn: Ptr) -> c_int;
    fn PQfinish(conn: Ptr);
    fn PQexec(conn: Ptr, sql: Text) -> Ptr;
    fn PQsendQuery(conn: Ptr, sql: Text) -> c_int;
    fn PQgetResult(conn: Ptr) -> Ptr;
    fn PQprepare(conn: Ptr, key: Text, sql: Text, n: c_int, types: *const u32) -> Ptr;
    fn PQexecPrepared(
        conn: Ptr,
        key: Text,
        n: c_int,
        values: *const Text,
        lengths: *const c_int,
        formats: *const c_int,
        format: c_int,
    ) -> Ptr;
    fn PQexecParams(
        conn: Ptr,
        sql: Text,
        n: c_int,
        types: *const u32,
        values: *const Text,
        lengths: *const c_int,
        formats: *const c_int,
        format: c_int,
    ) -> Ptr;
    fn PQclear(res: Ptr);
    fn PQresultStatus(res: Ptr) -> c_int;
    fn PQresultErrorField(res: Ptr, code: c_int) -> Text;
    fn PQntuples(res: Ptr) -> c_int;
    fn PQnfields(res: Ptr) -> c_int;
    fn PQfname(res: Ptr, col: c_int) -> Text;
    fn PQftype(res: Ptr, col: c_int) -> u32;
    fn PQcmdStatus(res: Ptr) -> Text;
    fn PQcmdTuples(res: Ptr) -> Text;
    fn PQgetisnull(res: Ptr, row: c_int, col: c_int) -> c_int;
    fn PQgetvalue(res: Ptr, row: c_int, col: c_int) -> Text;
}

fn lost() -> Error {
    Error::from_reason("08006".to_owned())
}
extern "C" fn discard_notice(_: Ptr, _: Text) {}

// Bind as parameters even for a whole vector. Always quote text elements,
// including empty strings and the literal "NULL". Reject embedded NUL.
fn argument(value: Either<String, Vec<String>>) -> Result<CString> {
    let items = match value {
        Either::A(text) => return cstring(text),
        Either::B(items) => items,
    };
    let bytes: usize = items.iter().map(|s| s.len() + 3).sum();
    let mut out = Vec::with_capacity(bytes + 2);
    out.push(b'{');
    for (i, s) in items.into_iter().enumerate() {
        if i != 0 {
            out.push(b',');
        }
        out.push(b'"');
        if s.contains(['"', '\\']) {
            for b in s.bytes() {
                if matches!(b, b'"' | b'\\') {
                    out.push(b'\\');
                }
                out.push(b);
            }
        } else {
            out.extend_from_slice(s.as_bytes());
        }
        out.push(b'"');
    }
    out.push(b'}');
    CString::new(out).map_err(|_| Error::from_reason("22021".to_owned()))
}

fn cstring(s: String) -> Result<CString> {
    CString::new(s).map_err(|_| Error::from_reason("22021".to_owned()))
}
struct Reply(NonNull<c_void>);
impl Drop for Reply {
    fn drop(&mut self) {
        // SAFETY: One owner for each non-null result, including failures.
        unsafe { PQclear(self.0.as_ptr()) }
    }
}

fn number(buf: &mut Vec<u8>, n: i64) {
    write!(buf, "{n}\0").expect("writing a number to a Vec");
}

impl Reply {
    fn check(&self) -> Result<()> {
        let res = self.0.as_ptr();
        // SAFETY: self owns res until the status field is copied.
        unsafe {
            match PQresultStatus(res) {
                1 | 2 => Ok(()),
                _ => {
                    let code = PQresultErrorField(res, b'C' as i32);
                    if code.is_null() {
                        return Err(lost());
                    }
                    Err(Error::from_reason(
                        CStr::from_ptr(code).to_string_lossy().into_owned(),
                    ))
                }
            }
        }
    }
    // Text mode excludes embedded NUL. A tag distinguishes SQL NULL from empty
    // text. One contiguous allocation crosses Node-API for a complete row set.
    fn pack(&self, buf: &mut Vec<u8>) -> Result<()> {
        self.check()?;
        let res = self.0.as_ptr();
        // SAFETY: indices use this result's dimensions, libpq owns all text
        // until PQclear. No binary results are requested.
        unsafe {
            let rows = PQntuples(res);
            // The host exposes rows and command tags only. A negative
            // lookup needs no names, OIDs, parser setup or field copies.
            let cols = if rows == 0 { 0 } else { PQnfields(res) };
            number(buf, rows as i64);
            number(buf, cols as i64);
            // COMMIT on an aborted transaction reports ROLLBACK. Forward
            // the actual server tag so the outbox never guesses the outcome.
            buf.extend_from_slice(CStr::from_ptr(PQcmdStatus(res)).to_bytes_with_nul());
            buf.extend_from_slice(CStr::from_ptr(PQcmdTuples(res)).to_bytes_with_nul());
            for col in 0..cols {
                buf.extend_from_slice(CStr::from_ptr(PQfname(res, col)).to_bytes_with_nul());
                number(buf, PQftype(res, col) as i64);
            }
            for row in 0..rows {
                for col in 0..cols {
                    if PQgetisnull(res, row, col) != 0 {
                        buf.push(0)
                    } else {
                        buf.push(1);
                        buf.extend_from_slice(
                            CStr::from_ptr(PQgetvalue(res, row, col)).to_bytes_with_nul(),
                        );
                    }
                }
            }
        }
        Ok(())
    }
}

struct Session {
    handle: NonNull<c_void>,
    plans: HashMap<String, CString>,
}

impl Drop for Session {
    fn drop(&mut self) {
        // SAFETY: last owner, no concurrent queries.
        unsafe { PQfinish(self.handle.as_ptr()) }
    }
}
impl Session {
    fn open(url: CString) -> Result<Self> {
        // SAFETY: PQconnectdb consumes the terminated string synchronously.
        let handle = NonNull::new(unsafe { PQconnectdb(url.as_ptr()) }).ok_or_else(lost)?;
        let owner = Self {
            handle,
            plans: HashMap::new(),
        };
        // SAFETY: handle is valid even on connection failure.
        if unsafe { PQstatus(handle.as_ptr()) } != 0 {
            return Err(lost());
        }
        // SAFETY: static callback, no context or secret-bearing notices.
        unsafe {
            PQsetNoticeProcessor(handle.as_ptr(), Some(discard_notice), std::ptr::null_mut());
        }
        Ok(owner)
    }
    // Either begin a scoped append or finish an already locked projection.
    // The host has completed policy checks before handing off the final SQL.
    fn atomic(
        &mut self,
        start: Option<String>,
        sql: String,
        args: Vec<Option<Either<String, Vec<String>>>>,
    ) -> Result<String> {
        let start = start.map(cstring).transpose()?;
        let conn = self.handle.as_ptr();
        // SAFETY: this worker exclusively owns conn. PQexec consumes the
        // terminated command synchronously and returns its last result.
        let command = |text: &CStr| -> Result<Reply> {
            let raw = unsafe { PQexec(conn, text.as_ptr()) };
            let reply = Reply(NonNull::new(raw).ok_or_else(lost)?);
            reply.check()?;
            Ok(reply)
        };
        let write = || -> Result<String> {
            if let Some(start) = start {
                let lock = command(&start)?;
                // SAFETY: the result remains owned until after the check.
                if unsafe { PQntuples(lock.0.as_ptr()) } != 1 {
                    return Err(Error::from_reason("25006".to_owned()));
                }
            } else {
                // SAFETY: only the worker owns this live connection. A terminal
                // statement requires PQTRANS_INTRANS, never implicit autocommit.
                if unsafe { PQtransactionStatus(conn) } != 2 {
                    return Err(Error::from_reason("25000".to_owned()));
                }
            }
            let rows = self.execute(sql, args, false)?;
            let commit = command(c"COMMIT")?;
            // SAFETY: the command tag lives as long as commit.
            if unsafe { CStr::from_ptr(PQcmdStatus(commit.0.as_ptr())) } != c"COMMIT" {
                return Err(Error::from_reason("40000".to_owned()));
            }
            Ok(rows)
        };
        let result = write();
        if result.is_err() {
            let _ = command(c"ROLLBACK");
        }
        result
    }
    fn execute(
        &mut self,
        sql: String,
        params: Vec<Option<Either<String, Vec<String>>>>,
        prepare: bool,
    ) -> Result<String> {
        let conn = self.handle.as_ptr();
        let mut output = Vec::with_capacity(512);
        // Only reusable prepared statements need an owned map key.
        let plan = (prepare && !params.is_empty() && sql.len() <= 8192).then(|| sql.clone());
        let text = cstring(sql)?;
        if params.len() > 65535 {
            return Err(Error::from_reason("54000".to_owned()));
        }
        let owned = params
            .into_iter()
            .map(|v| v.map(argument).transpose())
            .collect::<Result<Vec<_>>>()?;
        let values = owned
            .iter()
            .map(|v| v.as_ref().map_or(null(), |s| s.as_ptr()))
            .collect::<Vec<_>>();
        let n = values.len() as i32;
        // SAFETY: session is exclusively borrowed. SQL, keys, parameter text
        // and pointer array outlive all synchronous calls. n matches values.
        unsafe {
            if n == 0 {
                if PQsendQuery(conn, text.as_ptr()) == 0 {
                    return Err(lost());
                }
                let mut status = Ok(());
                while let Some(raw) = NonNull::new(PQgetResult(conn)) {
                    let result = Reply(raw);
                    if status.is_ok() {
                        status = result.pack(&mut output)
                    }
                }
                status?;
                if output.is_empty() {
                    return Err(lost());
                }
            } else {
                // Cache only bounded SQL shapes on this connection. Never put
                // parameters or query results in the plan map.
                if let Some(sql) = &plan {
                    if self.plans.len() < 96 && !self.plans.contains_key(sql) {
                        let key = cstring(format!("ows_{}", self.plans.len()))?;
                        let raw = PQprepare(conn, key.as_ptr(), text.as_ptr(), n, null());
                        Reply(NonNull::new(raw).ok_or_else(lost)?).check()?;
                        self.plans.insert(sql.clone(), key);
                    }
                }
                let raw = match plan.as_ref().and_then(|sql| self.plans.get(sql)) {
                    Some(key) => {
                        PQexecPrepared(conn, key.as_ptr(), n, values.as_ptr(), null(), null(), 0)
                    }
                    None => PQexecParams(
                        conn,
                        text.as_ptr(),
                        n,
                        null(),
                        values.as_ptr(),
                        null(),
                        null(),
                        0,
                    ),
                };
                Reply(NonNull::new(raw).ok_or_else(lost)?).pack(&mut output)?;
            }
        }
        String::from_utf8(output).map_err(|_| Error::from_reason("22021".to_owned()))
    }
}

// A blocked advisory lock must never occupy the worker needed for the
// transaction holding it to commit. Give each pool lease one FIFO owner.
// The pointer never crosses a thread boundary. Drop closes a disconnected lease.
type Job = Box<dyn FnOnce(&mut Option<Session>) + Send>;
#[napi]
pub struct PgLease {
    queue: SyncSender<Job>,
}

#[napi]
pub fn pg_lease() -> Result<PgLease> {
    let (queue, receiver) = sync_channel::<Job>(1);
    std::thread::Builder::new()
        .name("ows-pg".into())
        .spawn(move || {
            let mut connection = None;
            while let Ok(job) = receiver.recv() {
                job(&mut connection)
            }
        })
        .map_err(|_| lost())?;
    Ok(PgLease { queue })
}

impl PgLease {
    fn dispatch<'a>(
        &self,
        env: &'a Env,
        work: impl FnOnce(&mut Option<Session>) -> Result<String> + Send + 'static,
    ) -> Result<Object<'a>> {
        let (reply, promise) = env.create_deferred()?;
        self.queue
            .try_send(Box::new(move |session| match work(session) {
                Ok(text) => reply.resolve(move |_| Ok(text)),
                Err(error) => reply.reject(error),
            }))
            .map_err(|_| lost())?;
        Ok(promise)
    }
}
#[napi]
impl PgLease {
    #[napi]
    pub fn open<'a>(&self, env: &'a Env, url: String) -> Result<Object<'a>> {
        self.dispatch(env, move |session| {
            *session = Some(Session::open(cstring(url)?)?);
            Ok(String::new())
        })
    }
    #[napi]
    pub fn execute<'a>(
        &self,
        env: &'a Env,
        sql: String,
        args: Vec<Option<Either<String, Vec<String>>>>,
        prepare: bool,
    ) -> Result<Object<'a>> {
        self.dispatch(env, move |session| {
            session
                .as_mut()
                .ok_or_else(lost)?
                .execute(sql, args, prepare)
        })
    }
    #[napi]
    pub fn atomic<'a>(
        &self,
        env: &'a Env,
        start: String,
        sql: String,
        args: Vec<Option<Either<String, Vec<String>>>>,
    ) -> Result<Object<'a>> {
        self.dispatch(env, move |session| {
            session
                .as_mut()
                .ok_or_else(lost)?
                .atomic(Some(start), sql, args)
        })
    }
    #[napi]
    pub fn finish<'a>(
        &self,
        env: &'a Env,
        sql: String,
        args: Vec<Option<Either<String, Vec<String>>>>,
    ) -> Result<Object<'a>> {
        self.dispatch(env, move |session| {
            session.as_mut().ok_or_else(lost)?.atomic(None, sql, args)
        })
    }
    #[napi]
    pub fn close<'a>(&self, env: &'a Env) -> Result<Object<'a>> {
        self.dispatch(env, |session| {
            session.take();
            Ok(String::new())
        })
    }
}
