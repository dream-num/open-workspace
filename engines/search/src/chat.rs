//! Literal, newest-first candidate lookup over a workspace's provider stream.
use crate::index_manager::Stats;
use crate::schema::{stored, term};
use crate::{failure, Work};
use napi::bindgen_prelude::{AsyncTask, ToNapiValue, TypeName};
use napi_derive::napi;
use std::cmp::Reverse;
use std::collections::HashSet;
use std::fs;
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use tantivy::directory::MmapDirectory;
use tantivy::query::{BooleanQuery, EnableScoring, Query, TermQuery};
use tantivy::schema::{
    Field, IndexRecordOption, Schema, TextFieldIndexing, TextOptions, Value, FAST, STORED, STRING,
};
use tantivy::tokenizer::{NgramTokenizer, TokenStream, Tokenizer};
use tantivy::{
    DocAddress, Index, IndexReader, IndexSettings, IndexSortByField, IndexWriter, Order,
    ReloadPolicy, Result, Searcher, TantivyDocument, TantivyError, TERMINATED,
};

#[napi(object)]
pub struct ChatEvent {
    pub room: String,
    pub event_id: String,
    pub seq: i64,
    pub search_text: String,
}

#[napi(object)]
#[derive(Debug)]
pub struct ChatHit {
    pub room: String,
    pub event_id: String,
    pub seq: i64,
}

struct Fields {
    schema: Schema,
    room: Field,
    event: Field,
    seq: Field,
    body: Field,
}

static F: LazyLock<Fields> = LazyLock::new(|| {
    let mut schema = Schema::builder();
    let body = TextOptions::default().set_stored().set_indexing_options(
        TextFieldIndexing::default()
            .set_tokenizer("grams")
            .set_fieldnorms(false)
            .set_index_option(IndexRecordOption::Basic),
    );
    Fields {
        room: schema.add_text_field("room", STRING | STORED),
        event: schema.add_text_field("event", STRING | STORED),
        seq: schema.add_i64_field("seq", FAST),
        body: schema.add_text_field("body", body),
        schema: schema.build(),
    }
});

struct State {
    directory: String,
    reader: IndexReader,
    writer: Mutex<IndexWriter>,
}

impl State {
    fn open(directory: String) -> Result<Self> {
        fs::create_dir_all(&directory)?;
        let settings = IndexSettings {
            sort_by_field: Some(IndexSortByField {
                field: "seq".into(),
                order: Order::Desc,
            }),
            ..IndexSettings::default()
        };
        let index = Index::builder()
            .schema(F.schema.clone())
            .settings(settings.clone())
            .open_or_create(MmapDirectory::open(&directory)?)?;
        if index.settings().sort_by_field != settings.sort_by_field {
            return Err(TantivyError::SchemaError(
                "Chat index requires descending sequences".into(),
            ));
        }
        index
            .tokenizers()
            .register("grams", NgramTokenizer::all_ngrams(1, 3)?);
        let writer = Mutex::new(index.writer_with_num_threads(1, 128 * 1024 * 1024)?);
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        Ok(Self {
            directory,
            reader,
            writer,
        })
    }

    fn write(&self, events: Vec<ChatEvent>, replace: bool) -> Result<()> {
        let writer = self.writer.lock()?;
        for row in events {
            if replace {
                writer.delete_term(term(F.event, &row.event_id));
            }
            let mut doc = TantivyDocument::new();
            doc.add_text(F.room, row.room);
            doc.add_text(F.event, row.event_id);
            doc.add_i64(F.seq, row.seq);
            doc.add_text(F.body, row.search_text);
            writer.add_document(doc)?;
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<i64> {
        let writer = self.writer.lock()?;
        match writer.index().load_metas()?.payload {
            Some(value) => value
                .parse()
                .map_err(|_| TantivyError::SchemaError("Invalid Chat sequence checkpoint".into())),
            None if self.reader.searcher().num_docs() == 0 => Ok(0),
            None => Err(TantivyError::SchemaError(
                "Missing Chat sequence checkpoint".into(),
            )),
        }
    }

    fn commit(&self, sequence: Option<i64>) -> Result<()> {
        let mut writer = self.writer.lock()?;
        // The provider cursor must survive a crash exactly when its documents do.
        let mut commit = writer.prepare_commit()?;
        if let Some(sequence) = sequence {
            commit.set_payload(&sequence.to_string());
        }
        commit.commit()?;
        // Searches already in progress hold the previous immutable snapshot.
        self.reader.reload()
    }

    fn stats(&self) -> Result<Stats> {
        let searcher = self.reader.searcher();
        let mut disk_bytes = 0;
        for entry in fs::read_dir(&self.directory)? {
            match entry?.metadata() {
                Ok(meta) => disk_bytes += meta.len() as i64,
                // Background merges may reclaim a segment during enumeration.
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Ok(Stats {
            docs: searcher.num_docs() as i64,
            segments: searcher.segment_readers().len() as u32,
            disk_bytes,
            checkpoint: None,
        })
    }
}

// A short token has its own posting. For longer tokens every overlapping
// trigram must occur, even when the query contains multiple words.
fn query(rooms: &[String], tokens: &[String]) -> Result<BooleanQuery> {
    let mut grams = HashSet::new();
    for token in tokens.iter().filter(|s| !s.is_empty()) {
        let width = token.chars().take(3).count();
        let mut tokenizer = NgramTokenizer::all_ngrams(width, width)?;
        tokenizer.token_stream(token).process(&mut |gram| {
            grams.insert(term(F.body, &gram.text));
        });
    }
    let mut clauses: Vec<Box<dyn Query>> = grams
        .into_iter()
        .map(|gram| Box::new(TermQuery::new(gram, IndexRecordOption::Basic)) as Box<dyn Query>)
        .collect();
    // A lazy union can stop with the newest hits, without building a bitset for every matching room.
    let allowed = rooms
        .iter()
        .map(|room| {
            Box::new(TermQuery::new(term(F.room, room), IndexRecordOption::Basic)) as Box<dyn Query>
        })
        .collect();
    clauses.push(Box::new(BooleanQuery::union(allowed)));
    Ok(BooleanQuery::intersection(clauses))
}

fn search(
    searcher: Searcher,
    rooms: &[String],
    tokens: &[String],
    before: Option<i64>,
    limit: usize,
) -> Result<Vec<ChatHit>> {
    if rooms.is_empty() || tokens.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    let weight = query(rooms, tokens)?.weight(EnableScoring::disabled_from_searcher(&searcher))?;
    let mut segments = Vec::new();
    for (ord, segment) in searcher.segment_readers().iter().enumerate() {
        if segment.num_docs() == 0 {
            continue;
        }
        let seq = segment.fast_fields().i64("seq")?;
        if before.is_some_and(|cursor| seq.min_value() >= cursor) {
            continue;
        }
        segments.push((ord as u32, segment, seq));
    }
    segments.sort_unstable_by_key(|(_, _, seq)| Reverse(seq.max_value()));
    let mut hits: Vec<ChatHit> = Vec::new();
    for (ord, segment, seq) in segments {
        let cutoff = hits.get(limit - 1).map(|hit| hit.seq);
        if cutoff.is_some_and(|last| seq.max_value() <= last) {
            break;
        }
        let sequence = |doc| {
            seq.first(doc)
                .ok_or_else(|| TantivyError::SchemaError("Missing Chat sequence".into()))
        };
        let mut matches = weight.scorer(segment, 1.0)?;
        // Seek past the previous page by binary search over the sorted fast field.
        if let Some(cursor) = before {
            let (mut start, mut end) = (0, segment.max_doc());
            while start < end {
                let mid = start + (end - start) / 2;
                if sequence(mid)? >= cursor {
                    start = mid + 1;
                } else {
                    end = mid;
                }
            }
            if start > matches.doc() {
                matches.seek(start);
            }
        }
        let previous_len = hits.len();
        while matches.doc() != TERMINATED && hits.len() - previous_len < limit {
            let doc = matches.doc();
            let seq = sequence(doc)?;
            if cutoff.is_some_and(|last| seq <= last) {
                break;
            }
            if !segment.is_deleted(doc) {
                let row: TantivyDocument = searcher.doc(DocAddress::new(ord, doc))?;
                let body = row
                    .get_first(F.body)
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| TantivyError::SchemaError("Missing Chat body".into()))?;
                if tokens.iter().all(|token| body.contains(token)) {
                    hits.push(ChatHit {
                        seq,
                        room: stored(&row, F.room)?,
                        event_id: stored(&row, F.event)?,
                    });
                }
            }
            matches.advance();
        }
        // Merges and updates can overlap segment sequence ranges.
        hits.sort_unstable_by_key(|hit| Reverse(hit.seq));
        hits.truncate(limit);
    }
    Ok(hits)
}

#[napi]
pub struct ChatIndex {
    state: Arc<RwLock<Option<State>>>,
}

impl ChatIndex {
    fn run<T: ToNapiValue + TypeName + Send + 'static>(
        &self,
        operation: impl FnOnce(&State) -> Result<T> + Send + 'static,
    ) -> AsyncTask<Work<T>> {
        let state = self.state.clone();
        AsyncTask::new(Work(Some(Box::new(move || {
            let current = state.read()?;
            operation(
                current
                    .as_ref()
                    .ok_or_else(|| TantivyError::InvalidArgument("Chat index closed".into()))?,
            )
        }))))
    }
}

#[napi]
impl ChatIndex {
    #[napi(constructor)]
    pub fn new(directory: String) -> napi::Result<Self> {
        Ok(Self {
            state: Arc::new(RwLock::new(Some(State::open(directory).map_err(failure)?))),
        })
    }

    /// The caller streams unique events for the initial import in sequence order.
    #[napi]
    pub fn append(&self, rows: Vec<ChatEvent>) -> AsyncTask<Work<()>> {
        self.run(move |state| state.write(rows, false))
    }

    #[napi]
    pub fn add(&self, rows: Vec<ChatEvent>) -> AsyncTask<Work<()>> {
        self.run(move |state| state.write(rows, true))
    }

    #[napi]
    pub fn remove(&self, ids: Vec<String>) -> AsyncTask<Work<()>> {
        self.run(move |state| {
            let writer = state.writer.lock()?;
            for id in ids {
                writer.delete_term(term(F.event, &id));
            }
            Ok(())
        })
    }

    #[napi]
    pub fn checkpoint(&self) -> AsyncTask<Work<i64>> {
        self.run(State::checkpoint)
    }

    #[napi]
    pub fn commit(&self, sequence: Option<i64>) -> AsyncTask<Work<()>> {
        self.run(move |state| state.commit(sequence))
    }

    #[napi]
    pub fn search(
        &self,
        rooms: Vec<String>,
        tokens: Vec<String>,
        before_seq: Option<i64>,
        limit: u32,
    ) -> AsyncTask<Work<Vec<ChatHit>>> {
        self.run(move |state| {
            search(
                state.reader.searcher(),
                &rooms,
                &tokens,
                before_seq,
                limit as usize,
            )
        })
    }

    #[napi]
    pub fn stats(&self) -> AsyncTask<Work<Stats>> {
        self.run(State::stats)
    }

    #[napi]
    pub fn close(&self) -> AsyncTask<Work<()>> {
        let state = self.state.clone();
        AsyncTask::new(Work(Some(Box::new(move || {
            if let Some(index) = state.write()?.take() {
                index.writer.into_inner()?.wait_merging_threads()?;
            }
            Ok(())
        }))))
    }
}
