//! Native experiment. Each process indexes only its own opaque keys and slots.
//! A batch crosses Node-API once. Return all local devices for each key.
use std::collections::{BTreeSet, HashMap};

#[cfg(feature = "native-bench")]
use napi_derive::napi;

#[derive(Default)]
#[cfg_attr(feature = "native-bench", napi)]
pub struct LocalIndex {
    keys: HashMap<String, BTreeSet<u32>>,
    slots: HashMap<u32, String>,
}

#[cfg_attr(feature = "native-bench", napi)]
impl LocalIndex {
    #[cfg_attr(feature = "native-bench", napi)]
    pub fn bind(&mut self, slot: u32, key: String) {
        self.release(slot);
        self.keys.entry(key.clone()).or_default().insert(slot);
        self.slots.insert(slot, key);
    }

    #[cfg_attr(feature = "native-bench", napi)]
    pub fn release(&mut self, slot: u32) {
        if let Some(key) = self.slots.remove(&slot) {
            if let Some(slots) = self.keys.get_mut(&key) {
                slots.remove(&slot);
                if slots.is_empty() {
                    self.keys.remove(&key);
                }
            }
        }
    }

    fn select(&self, keys: &[String]) -> Vec<u32> {
        let mut selected = Vec::with_capacity(keys.len().min(self.slots.len()));
        for key in keys {
            if let Some(slots) = self.keys.get(key) {
                selected.extend(slots);
            }
        }
        // Narrow dense slot ranges can be unioned by machine word. A high
        // recycled slot must never cause allocation proportional to its id.
        if selected.len() >= 128 {
            let high = selected.iter().copied().max().unwrap_or_default() as usize;
            let words = high / 64 + 1;
            if words <= selected.len() {
                let mut bits = vec![0u64; words];
                for slot in selected.drain(..) {
                    bits[slot as usize / 64] |= 1u64 << (slot % 64);
                }
                for (i, mut word) in bits.into_iter().enumerate() {
                    while word != 0 {
                        selected.push(i as u32 * 64 + word.trailing_zeros());
                        word &= word - 1;
                    }
                }
                return selected;
            }
        }
        selected.sort_unstable();
        selected.dedup();
        selected
    }
}

#[cfg(feature = "native-bench")]
#[napi]
pub fn local_index() -> LocalIndex {
    LocalIndex::default()
}

#[cfg(feature = "native-bench")]
#[napi]
pub fn local_slots(index: &LocalIndex, keys: Vec<String>) -> napi::bindgen_prelude::Uint32Array {
    index.select(&keys).into()
}

#[cfg(test)]
mod tests {
    use super::LocalIndex;

    #[test]
    fn dense_words_and_sparse_outliers_match_the_ordered_union() {
        let mut index = LocalIndex::default();
        for slot in (0..512).rev() {
            index.bind(slot, (slot % 5).to_string());
        }
        let keys = ["2".into(), "4".into(), "2".into()];
        let mut expected: Vec<_> = (0..512).filter(|i| matches!(i % 5, 2 | 4)).collect();
        assert_eq!(index.select(&keys), expected);
        index.bind(u32::MAX, "4".into());
        expected.push(u32::MAX);
        assert_eq!(index.select(&keys), expected);
    }

    #[test]
    fn sparse_shards_overlap_rebind_and_release() {
        let mut index = LocalIndex::default();
        index.bind(8, "a".into());
        index.bind(1, "a".into());
        index.bind(3, "b".into());
        let keys = ["a".into(), "missing".into(), "a".into(), "b".into()];
        assert_eq!(index.select(&keys), [1, 3, 8]);
        index.bind(8, "c".into());
        index.release(1);
        assert_eq!(index.select(&keys), [3]);
        index.release(8);
        index.release(3);
        assert!(index.keys.is_empty());
        assert!(index.slots.is_empty());
    }
}
