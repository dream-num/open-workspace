use crate::schema::{stored, term, ResourceAcl, SearchDocument, F};
use napi_derive::napi;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;
use tantivy::collector::DocSetCollector;
use tantivy::directory::MmapDirectory;
use tantivy::indexer::NoMergePolicy;
use tantivy::query::{TermQuery, TermSetQuery};
use tantivy::schema::{Field, IndexRecordOption, Value};
use tantivy::{
    Index, IndexReader, IndexWriter, ReloadPolicy, Result, Searcher, TantivyDocument, TantivyError,
};

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Default)]
pub struct Checkpoint {
    pub version: i64,
    pub key: String,
}

#[napi(object)]
pub struct Batch {
    pub resources: Vec<String>,
    pub documents: Vec<SearchDocument>,
    pub checkpoint: Checkpoint,
    pub previous: Option<Checkpoint>,
    pub acls: Option<Vec<ResourceAcl>>,
    pub purge: Option<bool>,
}

#[napi(object)]
pub struct Stats {
    pub docs: i64,
    pub segments: u32,
    pub disk_bytes: i64,
    pub checkpoint: Option<Checkpoint>,
}

fn checkpoint(index: &Index) -> Result<Option<Checkpoint>> {
    let Some(payload) = index.load_metas()?.payload else {
        return Ok(None);
    };
    let invalid = || TantivyError::SchemaError("invalid search checkpoint".into());
    let (version, key) = payload
        .strip_prefix("v1:")
        .and_then(|s| s.split_once(':'))
        .ok_or_else(invalid)?;
    Ok(Some(Checkpoint {
        version: version.parse().map_err(|_| invalid())?,
        key: key.into(),
    }))
}

fn searcher(index: &Index) -> Result<Searcher> {
    let reader: IndexReader = index
        .reader_builder()
        .reload_policy(ReloadPolicy::Manual)
        .try_into()?;
    Ok(reader.searcher())
}

#[derive(Clone)]
pub struct Snapshot {
    pub searcher: Searcher,
    pub checkpoint: Option<Checkpoint>,
}

struct Reader {
    snapshot: Snapshot,
    metadata: Vec<u8>,
    used: Instant,
}

pub struct Manager {
    directory: PathBuf,
    capacity: usize,
    heap: usize,
    readers: Mutex<HashMap<String, Reader>>,
    writers: Mutex<HashMap<String, Writer>>,
}

pub struct Writer {
    writer: IndexWriter,
    // Covers creation and directory removal as well as the lifetime of Tantivy's writer.
    _lock: File,
    used: Instant,
    previous: Option<Checkpoint>,
    // An ACL refresh reads the last commit. Exclude staged replacements and tombstones from that snapshot.
    pending: HashMap<String, Option<SearchDocument>>,
    removed: HashSet<String>,
    purge: bool,
}

fn write_lock(path: &Path) -> Result<File> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.with_extension("lock"))?;
    file.try_lock().map_err(std::io::Error::from)?;
    Ok(file)
}

impl Writer {
    fn open(path: &Path, heap: usize) -> Result<Self> {
        fs::create_dir_all(path.parent().unwrap())?;
        let lock = write_lock(path)?;
        fs::create_dir_all(path)?;
        let index = Index::open_or_create(MmapDirectory::open(path)?, F.schema.clone())?;
        let writer = index.writer_with_num_threads(1, heap)?;
        Ok(Self {
            writer,
            _lock: lock,
            used: Instant::now(),
            previous: checkpoint(&index)?,
            pending: HashMap::new(),
            removed: HashSet::new(),
            purge: false,
        })
    }

    pub fn delete(&mut self, field: Field, ids: &[String]) {
        for id in ids {
            self.writer.delete_term(term(field, id));
            if field == F.pid {
                self.pending.insert(id.clone(), None);
            } else {
                self.removed.insert(id.clone());
            }
        }
        if field == F.resource {
            let deleted: HashSet<_> = ids.iter().collect();
            for item in self.pending.values_mut() {
                if item
                    .as_ref()
                    .is_some_and(|doc| deleted.contains(&doc.resource))
                {
                    *item = None;
                }
            }
        }
        self.purge = true;
    }

    pub fn upsert(&mut self, documents: Vec<SearchDocument>) -> Result<()> {
        let reader = searcher(self.writer.index())?;
        let terms = documents.iter().map(|doc| term(F.pid, &doc.pid));
        let mut versions = HashMap::new();
        for address in reader.search(&TermSetQuery::new(terms), &DocSetCollector)? {
            let doc: TantivyDocument = reader.doc(address)?;
            let version = doc
                .get_first(F.version)
                .and_then(|v| v.as_u64())
                .unwrap_or_default();
            versions.insert(stored(&doc, F.pid)?, version as i64);
        }
        for doc in documents {
            if versions
                .get(&doc.pid)
                .is_some_and(|version| *version > doc.version)
                || self
                    .pending
                    .get(&doc.pid)
                    .and_then(Option::as_ref)
                    .is_some_and(|pending| pending.version > doc.version)
            {
                continue;
            }
            self.writer.delete_term(term(F.pid, &doc.pid));
            self.pending.insert(doc.pid.clone(), Some(doc));
        }
        Ok(())
    }

    pub fn update_acl(&mut self, acls: &[ResourceAcl]) -> Result<()> {
        if acls.is_empty() {
            return Ok(());
        }
        let reader = searcher(self.writer.index())?;
        for acl in acls {
            for doc in self
                .pending
                .values_mut()
                .flatten()
                .filter(|doc| doc.resource == acl.resource)
            {
                doc.acl_tokens.clone_from(&acl.acl_tokens);
                doc.labels.clone_from(&acl.labels);
            }
            if self.removed.contains(&acl.resource) {
                continue;
            }
            let resource = term(F.resource, &acl.resource);
            let query = TermQuery::new(resource.clone(), IndexRecordOption::Basic);
            let matches = reader.search(&query, &DocSetCollector)?;
            if !matches.is_empty() {
                self.writer.delete_term(resource);
            }
            for address in matches {
                let updated = acl.replace(&reader, address)?;
                if !self.pending.contains_key(&stored(&updated, F.pid)?) {
                    self.writer.add_document(updated)?;
                }
            }
        }
        Ok(())
    }

    pub fn apply(mut self, batch: Batch) -> Result<()> {
        let current = self.previous.as_ref().cloned().unwrap_or_default();
        // Within a version the SQL producer orders keys by its own collation.
        // Trust that order only for a page based on the exact published cursor.
        let conflict = match batch.previous {
            Some(expected) => expected != current || batch.checkpoint.version < current.version,
            None => batch.checkpoint < current,
        };
        if conflict {
            return Err(TantivyError::InvalidArgument(
                "search checkpoint changed".into(),
            ));
        }
        self.update_acl(batch.acls.as_deref().unwrap_or_default())?;
        for key in batch.resources {
            self.writer.delete_term(term(F.resource, &key));
        }
        for doc in batch.documents {
            self.writer.add_document(doc.document())?;
        }
        self.purge = batch.purge.unwrap_or_default();
        self.publish(Some(batch.checkpoint))
    }

    fn commit(self, next: Option<Checkpoint>) -> Result<()> {
        if next.is_some() && next < self.previous {
            return Err(TantivyError::InvalidArgument(
                "search checkpoint moved backwards".into(),
            ));
        }
        self.publish(next)
    }

    fn publish(mut self, next: Option<Checkpoint>) -> Result<()> {
        if self.purge {
            self.writer.set_merge_policy(Box::new(NoMergePolicy));
        }
        for doc in self.pending.into_values().flatten() {
            self.writer.add_document(doc.document())?;
        }
        let mut commit = self.writer.prepare_commit()?;
        if let Some(cursor) = next.or(self.previous) {
            commit.set_payload(&format!("v1:{}:{}", cursor.version, cursor.key));
        }
        commit.commit()?;
        if self.purge {
            let dirty: Vec<_> = self
                .writer
                .index()
                .searchable_segment_metas()?
                .into_iter()
                .filter(|segment| segment.num_deleted_docs() > 0)
                .map(|segment| segment.id())
                .collect();
            if !dirty.is_empty() {
                self.writer.merge(&dirty).wait()?;
            }
            if !self
                .writer
                .garbage_collect_files()
                .wait()?
                .failed_to_delete_files
                .is_empty()
            {
                return Err(TantivyError::SystemError(
                    "search segments still in use".into(),
                ));
            }
        }
        self.writer.wait_merging_threads()
    }
}

impl Manager {
    pub fn new(root: String, capacity: u32, heap: u32) -> Self {
        Self {
            directory: PathBuf::from(root).join("v1"),
            capacity: capacity.max(1) as usize,
            heap: heap as usize,
            readers: Mutex::default(),
            writers: Mutex::default(),
        }
    }

    fn path(&self, key: &str) -> Result<PathBuf> {
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(TantivyError::InvalidArgument(
                "invalid workspace digest".into(),
            ));
        }
        Ok(self.directory.join(key))
    }

    pub fn read(&self, key: &str) -> Result<Option<Snapshot>> {
        let path = self.path(key)?;
        let mut readers = self.readers.lock()?;
        let metadata = match fs::read(path.join("meta.json")) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                readers.remove(key);
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        };
        if let Some(reader) = readers.get_mut(key) {
            if reader.metadata == metadata {
                reader.used = Instant::now();
                return Ok(Some(reader.snapshot.clone()));
            }
        }
        let index = Index::open_in_dir(&path)?;
        if index.schema() != F.schema {
            return Err(TantivyError::SchemaError("search schema changed".into()));
        }
        let cursor = checkpoint(&index)?;
        let snapshot = Snapshot {
            searcher: searcher(&index)?,
            checkpoint: cursor,
        };
        // Another process may have published a batch while this reader opened.
        if metadata != fs::read(path.join("meta.json"))? {
            return Err(TantivyError::SystemError(
                "search commit changed during reload".into(),
            ));
        }
        if readers.len() >= self.capacity {
            if let Some(oldest) = readers
                .iter()
                .min_by_key(|(_, reader)| reader.used)
                .map(|(key, _)| key.clone())
            {
                readers.remove(&oldest);
            }
        }
        readers.insert(
            key.into(),
            Reader {
                snapshot: snapshot.clone(),
                metadata,
                used: Instant::now(),
            },
        );
        Ok(Some(snapshot))
    }

    pub fn stats(&self, key: &str) -> Result<Stats> {
        let Some(snapshot) = self.read(key)? else {
            return Ok(Stats {
                docs: 0,
                segments: 0,
                disk_bytes: 0,
                checkpoint: None,
            });
        };
        let mut disk_bytes = 0;
        for entry in fs::read_dir(self.path(key)?)? {
            disk_bytes += entry?.metadata()?.len() as i64;
        }
        Ok(Stats {
            docs: snapshot.searcher.num_docs() as i64,
            segments: snapshot.searcher.segment_readers().len() as u32,
            disk_bytes,
            checkpoint: snapshot.checkpoint,
        })
    }

    fn open_writer(&self, key: &str, writers: &mut HashMap<String, Writer>) -> Result<Writer> {
        if writers.len() >= self.capacity {
            if let Some(oldest) = writers
                .iter()
                .min_by_key(|(_, w)| w.used)
                .map(|(key, _)| key.clone())
            {
                self.readers.lock()?.remove(&oldest);
                writers.remove(&oldest).unwrap().commit(None)?;
            }
        }
        Writer::open(&self.path(key)?, self.heap)
    }

    pub fn write(&self, key: String, change: impl FnOnce(&mut Writer) -> Result<()>) -> Result<()> {
        let mut writers = self.writers.lock()?;
        let mut writer = match writers.remove(&key) {
            Some(writer) => writer,
            None => self.open_writer(&key, &mut writers)?,
        };
        change(&mut writer)?;
        writer.used = Instant::now();
        writers.insert(key, writer);
        Ok(())
    }

    pub fn apply(&self, key: &str, batch: Batch) -> Result<()> {
        let mut writers = self.writers.lock()?;
        if writers.contains_key(key) {
            return Err(TantivyError::InvalidArgument(
                "pending search writes".into(),
            ));
        }
        self.readers.lock()?.remove(key);
        self.open_writer(key, &mut writers)?.apply(batch)
    }

    pub fn commit(&self, key: &str, next: Option<Checkpoint>) -> Result<()> {
        let mut writers = self.writers.lock()?;
        self.readers.lock()?.remove(key);
        match writers.remove(key) {
            Some(writer) => writer.commit(next),
            None if next.is_some() => self.open_writer(key, &mut writers)?.commit(next),
            None => Ok(()),
        }
    }

    pub fn drop_workspace(&self, key: &str) -> Result<()> {
        let path = self.path(key)?;
        let mut writers = self.writers.lock()?;
        writers.remove(key);
        self.readers.lock()?.remove(key);
        if path.try_exists()? {
            let _lock = write_lock(&path)?;
            fs::remove_dir_all(path)?;
        }
        Ok(())
    }

    pub fn close(&self) -> Result<()> {
        let mut writers = self.writers.lock()?;
        self.readers.lock()?.clear();
        for (_, writer) in writers.drain() {
            writer.commit(None)?;
        }
        Ok(())
    }
}
