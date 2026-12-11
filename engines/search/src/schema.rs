use napi_derive::napi;
use std::sync::LazyLock;
use tantivy::schema::{
    Field, IndexRecordOption, Schema, TextFieldIndexing, TextOptions, Value, FAST, INDEXED, STORED,
    STRING,
};
use tantivy::{DocAddress, Searcher, TantivyDocument, TantivyError, Term};

#[napi(object)]
pub struct SearchDocument {
    pub pid: String,
    pub resource: String,
    pub revision: String,
    pub module: String,
    #[napi(js_name = "type")]
    pub kind: String,
    pub places: Vec<String>,
    pub field: Option<String>,
    pub persons: Option<Vec<String>>,
    pub updated_at: i64,
    pub words: String,
    pub acl_tokens: Vec<String>,
    pub labels: Vec<String>,
    pub entity_ids: Option<Vec<String>>,
    pub entity_types: Option<Vec<String>>,
    pub version: i64,
}

#[napi(object)]
pub struct ResourceAcl {
    pub resource: String,
    pub acl_tokens: Vec<String>,
    pub labels: Vec<String>,
}

pub struct Fields {
    pub schema: Schema,
    pub pid: Field,
    pub resource: Field,
    pub revision: Field,
    pub module: Field,
    pub kind: Field,
    pub place: Field,
    pub field: Field,
    pub person: Field,
    pub updated_at: Field,
    pub words: Field,
    pub acl_tokens: Field,
    pub labels: Field,
    pub entity_ids: Field,
    pub entity_types: Field,
    pub version: Field,
}

pub static F: LazyLock<Fields> = LazyLock::new(|| {
    let mut schema = Schema::builder();
    // A column of token ordinals lets an ACL change replay frequencies without fetching source text.
    let text = TextOptions::default()
        .set_indexing_options(
            TextFieldIndexing::default()
                .set_tokenizer("whitespace")
                .set_index_option(IndexRecordOption::WithFreqs),
        )
        .set_fast("whitespace");
    Fields {
        pid: schema.add_text_field("pid", STRING | STORED | FAST),
        resource: schema.add_text_field("resource", STRING | STORED),
        revision: schema.add_text_field("revision", STORED),
        module: schema.add_text_field("module", STRING | STORED),
        kind: schema.add_text_field("type", STRING | STORED),
        place: schema.add_text_field("place", STRING | STORED),
        field: schema.add_text_field("field", STRING | STORED),
        person: schema.add_text_field("person", STRING | STORED),
        updated_at: schema.add_i64_field("updated_at", INDEXED | FAST | STORED),
        words: schema.add_text_field("words", text),
        acl_tokens: schema.add_text_field("acl_tokens", STRING),
        labels: schema.add_text_field("labels", STRING),
        entity_ids: schema.add_text_field("entity_ids", STRING | STORED),
        entity_types: schema.add_text_field("entity_types", STRING | STORED),
        version: schema.add_u64_field("version", FAST | STORED),
        schema: schema.build(),
    }
});

#[test]
fn only_metadata_is_retrievable_as_stored_fields() {
    for field in [F.words, F.acl_tokens, F.labels] {
        let entry = F.schema.get_field_entry(field);
        assert!(entry.is_indexed());
        assert!(!entry.is_stored());
    }
    for field in [F.pid, F.revision, F.entity_ids] {
        assert!(F.schema.get_field_entry(field).is_stored());
    }
}

pub fn term(field: Field, value: &str) -> Term {
    Term::from_field_text(field, value)
}

fn add_many(doc: &mut TantivyDocument, field: Field, values: &[String]) {
    for value in values {
        doc.add_text(field, value);
    }
}

impl SearchDocument {
    pub fn document(&self) -> TantivyDocument {
        let mut doc = TantivyDocument::new();
        for (field, text) in [
            (F.pid, &self.pid),
            (F.resource, &self.resource),
            (F.revision, &self.revision),
            (F.module, &self.module),
            (F.kind, &self.kind),
            (F.words, &self.words),
        ] {
            doc.add_text(field, text);
        }
        if let Some(field) = &self.field {
            doc.add_text(F.field, field);
        }
        doc.add_i64(F.updated_at, self.updated_at);
        doc.add_u64(F.version, self.version as u64);
        add_many(&mut doc, F.place, &self.places);
        add_many(
            &mut doc,
            F.person,
            self.persons.as_deref().unwrap_or_default(),
        );
        add_many(
            &mut doc,
            F.entity_ids,
            self.entity_ids.as_deref().unwrap_or_default(),
        );
        add_many(
            &mut doc,
            F.entity_types,
            self.entity_types.as_deref().unwrap_or_default(),
        );
        add_many(&mut doc, F.acl_tokens, &self.acl_tokens);
        add_many(&mut doc, F.labels, &self.labels);
        doc
    }
}

pub fn stored(doc: &TantivyDocument, field: Field) -> tantivy::Result<String> {
    doc.get_first(field)
        .and_then(|value| value.as_str().map(str::to_owned))
        .ok_or_else(|| TantivyError::SchemaError("missing search metadata".into()))
}

impl ResourceAcl {
    pub fn replace(
        &self,
        searcher: &Searcher,
        address: DocAddress,
    ) -> tantivy::Result<TantivyDocument> {
        let mut doc: TantivyDocument = searcher.doc(address)?;
        let reader = searcher.segment_reader(address.segment_ord);
        let mut text = String::new();
        if let Some(column) = reader.fast_fields().str("words")? {
            let mut token = String::new();
            for ord in column.term_ords(address.doc_id) {
                if !column.ord_to_str(ord, &mut token)? {
                    return Err(TantivyError::SchemaError("missing word ordinal".into()));
                }
                text.push_str(&token);
                text.push(' ');
            }
        }
        doc.add_text(F.words, text);
        add_many(&mut doc, F.acl_tokens, &self.acl_tokens);
        add_many(&mut doc, F.labels, &self.labels);
        Ok(doc)
    }
}
