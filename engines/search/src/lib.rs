//! Keyword ranking over pre-segmented words and opaque filter tokens.
#[cfg(feature = "chat-bench")]
mod chat;
mod index_manager;
mod query;
mod schema;

use index_manager::{Batch, Checkpoint, Manager, Stats};
use napi::bindgen_prelude::{AsyncTask, ToNapiValue, TypeName};
use napi::{Env, Error, Result, Task};
use napi_derive::napi;
use query::{Cursor, Hit, SearchFilter};
use schema::{ResourceAcl, SearchDocument, F};
use std::sync::Arc;
use tantivy::directory::error::OpenReadError;
use tantivy::TantivyError;

fn failure(error: TantivyError) -> Error {
    let corrupt = match &error {
        TantivyError::DataCorruption(_)
        | TantivyError::SchemaError(_)
        | TantivyError::DeserializeError(_)
        | TantivyError::OpenReadError(OpenReadError::FileDoesNotExist(_))
        | TantivyError::OpenReadError(OpenReadError::IncompatibleIndex(_))
        | TantivyError::IncompatibleIndex(_) => true,
        TantivyError::IoError(io_error)
        | TantivyError::OpenReadError(OpenReadError::IoError { io_error, .. }) => {
            matches!(
                io_error.kind(),
                std::io::ErrorKind::InvalidData | std::io::ErrorKind::UnexpectedEof
            )
        }
        _ => false,
    };
    if corrupt {
        Error::from_reason("search_index_corrupt: invalid metadata or segment")
    } else {
        Error::from_reason(error.to_string())
    }
}

type Job<T> = Box<dyn FnOnce() -> tantivy::Result<T> + Send>;
pub struct Work<T>(Option<Job<T>>);

impl<T: ToNapiValue + TypeName + Send + 'static> Task for Work<T> {
    type Output = T;
    type JsValue = T;

    fn compute(&mut self) -> Result<T> {
        let run = self.0.take().expect("libuv runs each task once");
        run().map_err(failure)
    }

    fn resolve(&mut self, _env: Env, output: T) -> Result<T> {
        Ok(output)
    }
}

#[napi]
pub struct NativeIndex {
    manager: Arc<Manager>,
}

#[napi]
pub fn create_index(directory: String, writers: u32, heap: u32) -> NativeIndex {
    NativeIndex {
        manager: Arc::new(Manager::new(directory, writers, heap)),
    }
}

impl NativeIndex {
    fn run<T: ToNapiValue + TypeName + Send + 'static>(
        &self,
        operation: impl FnOnce(&Manager) -> tantivy::Result<T> + Send + 'static,
    ) -> AsyncTask<Work<T>> {
        let manager = self.manager.clone();
        AsyncTask::new(Work(Some(Box::new(move || operation(&manager)))))
    }
}

#[napi]
impl NativeIndex {
    #[napi]
    pub fn apply_batch(&self, key: String, batch: Batch) -> AsyncTask<Work<()>> {
        self.run(move |m| m.apply(&key, batch))
    }

    #[napi]
    pub fn upsert_batch(&self, key: String, documents: Vec<SearchDocument>) -> AsyncTask<Work<()>> {
        self.run(move |m| m.write(key, |writer| writer.upsert(documents)))
    }

    #[napi]
    pub fn delete_by_pids(&self, key: String, pids: Vec<String>) -> AsyncTask<Work<()>> {
        self.run(move |m| {
            m.write(key, |writer| {
                writer.delete(F.pid, &pids);
                Ok(())
            })
        })
    }

    #[napi]
    pub fn delete_by_resources(&self, key: String, resources: Vec<String>) -> AsyncTask<Work<()>> {
        self.run(move |m| {
            m.write(key, |writer| {
                writer.delete(F.resource, &resources);
                Ok(())
            })
        })
    }

    #[napi]
    pub fn update_resource_acl(
        &self,
        key: String,
        resource: String,
        acl_tokens: Vec<String>,
        labels: Vec<String>,
    ) -> AsyncTask<Work<()>> {
        self.run(move |m| {
            m.write(key, |writer| {
                writer.update_acl(&[ResourceAcl {
                    resource,
                    acl_tokens,
                    labels,
                }])
            })
        })
    }

    #[napi]
    pub fn commit(&self, key: String, next: Option<Checkpoint>) -> AsyncTask<Work<()>> {
        self.run(move |m| m.commit(&key, next))
    }

    #[napi]
    pub fn checkpoint(&self, key: String) -> AsyncTask<Work<Option<Checkpoint>>> {
        self.run(move |m| Ok(m.read(&key)?.and_then(|snapshot| snapshot.checkpoint)))
    }

    #[napi]
    pub fn search(
        &self,
        key: String,
        words: Vec<String>,
        filter: SearchFilter,
        limit: u32,
        after: Option<Cursor>,
    ) -> AsyncTask<Work<Vec<Hit>>> {
        self.run(move |m| {
            let Some(snapshot) = m.read(&key)? else {
                return Ok(Vec::new());
            };
            query::search(snapshot.searcher, &words, &filter, limit, after)
        })
    }

    #[napi]
    pub fn stats(&self, key: String) -> AsyncTask<Work<Stats>> {
        self.run(move |m| m.stats(&key))
    }

    #[napi]
    pub fn drop_workspace(&self, key: String) -> AsyncTask<Work<()>> {
        self.run(move |m| m.drop_workspace(&key))
    }

    #[napi]
    pub fn close(&self) -> AsyncTask<Work<()>> {
        self.run(|m| m.close())
    }
}
