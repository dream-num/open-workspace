use crate::schema::{stored, term, F};
use napi_derive::napi;
use std::ops::Bound::{Excluded, Included, Unbounded};
use tantivy::collector::sort_key::{SortBySimilarityScore, SortByString};
use tantivy::collector::{Collector, SegmentCollector, TopDocs};
use tantivy::columnar::{StrColumn, TermOrdHit};
use tantivy::query::{
    AllQuery, BooleanQuery, ConstScoreQuery, EmptyQuery, Occur, Query, RangeQuery, TermQuery,
    TermSetQuery,
};
use tantivy::schema::{Field, IndexRecordOption, Value};
use tantivy::{Order, Score, Searcher, SegmentReader, TantivyDocument, TantivyError, Term};

#[napi(object)]
pub struct SearchFilter {
    pub modules: Option<Vec<String>>,
    pub types: Option<Vec<String>>,
    pub places: Option<Vec<String>>,
    pub field: Option<String>,
    pub persons: Option<Vec<String>>,
    pub entity_ids: Option<Vec<String>>,
    pub entity_types: Option<Vec<String>>,
    pub updated_from: Option<i64>,
    pub updated_to: Option<i64>,
    pub acl_tokens: Option<Vec<String>>,
    pub blocked_labels: Option<Vec<String>>,
}

#[napi(object)]
pub struct Cursor {
    pub score: f64,
    pub pid: String,
}

#[napi(object)]
pub struct Hit {
    pub pid: String,
    pub revision: String,
    pub score: f64,
    pub entity_ids: Vec<String>,
}

fn any(field: Field, values: &[String]) -> Box<dyn Query> {
    match values {
        [] => Box::new(EmptyQuery),
        [one] => Box::new(TermQuery::new(term(field, one), IndexRecordOption::Basic)),
        many => Box::new(TermSetQuery::new(
            many.iter().map(|value| term(field, value)),
        )),
    }
}

fn query(words: &[String], filter: &SearchFilter) -> BooleanQuery {
    let lexical: Box<dyn Query> = if words.is_empty() {
        Box::new(AllQuery)
    } else {
        Box::new(BooleanQuery::union(
            words
                .iter()
                .map(|word| {
                    Box::new(TermQuery::new(
                        term(F.words, word),
                        IndexRecordOption::WithFreqs,
                    )) as Box<dyn Query>
                })
                .collect(),
        ))
    };
    let mut clauses = vec![(Occur::Must, lexical)];
    // Only the lexical branch contributes to BM25. Multiple matching principals must not boost a hit.
    let mut require =
        |clause| clauses.push((Occur::Must, Box::new(ConstScoreQuery::new(clause, 0.0))));
    for (field, values) in [
        (F.module, &filter.modules),
        (F.kind, &filter.types),
        (F.place, &filter.places),
        (F.person, &filter.persons),
        (F.entity_ids, &filter.entity_ids),
        (F.entity_types, &filter.entity_types),
        (F.acl_tokens, &filter.acl_tokens),
    ] {
        if let Some(values) = values {
            require(any(field, values));
        }
    }
    if filter.updated_from.is_some() || filter.updated_to.is_some() {
        require(Box::new(RangeQuery::new(
            filter.updated_from.map_or(Unbounded, |v| {
                Included(Term::from_field_i64(F.updated_at, v))
            }),
            filter.updated_to.map_or(Unbounded, |v| {
                Excluded(Term::from_field_i64(F.updated_at, v))
            }),
        )));
    }
    if let Some(field) = &filter.field {
        require(any(F.field, std::slice::from_ref(field)));
    } else {
        clauses.push((
            Occur::MustNot,
            Box::new(TermQuery::new(
                term(F.field, "formula"),
                IndexRecordOption::Basic,
            )),
        ));
    }
    if let Some(blocked) = &filter.blocked_labels {
        if !blocked.is_empty() {
            clauses.push((Occur::MustNot, any(F.labels, blocked)));
        }
    }
    BooleanQuery::new(clauses)
}

// Filter before the per-segment top K. Dictionary ordinals avoid decoding every tied passage id.
struct After<C> {
    inner: C,
    cursor: Cursor,
}

struct AfterSegment<C> {
    inner: C,
    pids: StrColumn,
    score: Score,
    first: u64,
}

impl<C: Collector> Collector for After<C> {
    type Fruit = C::Fruit;
    type Child = AfterSegment<C::Child>;

    fn requires_scoring(&self) -> bool {
        true
    }

    fn for_segment(&self, segment: u32, reader: &SegmentReader) -> tantivy::Result<Self::Child> {
        let pids = reader
            .fast_fields()
            .str("pid")?
            .ok_or_else(|| TantivyError::SchemaError("missing passage ids".into()))?;
        let first = match pids.dictionary().term_ord_or_next(&self.cursor.pid)? {
            TermOrdHit::Exact(ord) => ord + 1,
            TermOrdHit::Next(ord) => ord,
        };
        Ok(AfterSegment {
            inner: self.inner.for_segment(segment, reader)?,
            pids,
            score: self.cursor.score as f32,
            first,
        })
    }

    fn merge_fruits(
        &self,
        fruits: Vec<<Self::Child as SegmentCollector>::Fruit>,
    ) -> tantivy::Result<Self::Fruit> {
        self.inner.merge_fruits(fruits)
    }
}

impl<C: SegmentCollector> SegmentCollector for AfterSegment<C> {
    type Fruit = C::Fruit;

    fn collect(&mut self, doc: u32, score: Score) {
        if score < self.score
            || (score == self.score && self.pids.ords().first(doc) >= Some(self.first))
        {
            self.inner.collect(doc, score);
        }
    }

    fn harvest(self) -> Self::Fruit {
        self.inner.harvest()
    }
}

pub fn search(
    searcher: Searcher,
    words: &[String],
    filter: &SearchFilter,
    limit: u32,
    after: Option<Cursor>,
) -> tantivy::Result<Vec<Hit>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let query = query(words, filter);
    let top = TopDocs::with_limit(limit as usize).order_by((
        SortBySimilarityScore,
        (SortByString::for_field("pid"), Order::Asc),
    ));
    let matches = match after {
        Some(cursor) => searcher.search(&query, &After { inner: top, cursor })?,
        None => searcher.search(&query, &top)?,
    };
    matches
        .into_iter()
        .map(|((score, _), address)| {
            let doc: TantivyDocument = searcher.doc(address)?;
            Ok(Hit {
                pid: stored(&doc, F.pid)?,
                revision: stored(&doc, F.revision)?,
                score: score as f64,
                entity_ids: doc
                    .get_all(F.entity_ids)
                    .filter_map(|value| value.as_str().map(str::to_owned))
                    .collect(),
            })
        })
        .collect()
}
