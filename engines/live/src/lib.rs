//! One index per live hub. Keys are a workspace, a zero byte and an ASCII event
//! pattern. The host owns connections and makes every authorization decision.
#[cfg(any(feature = "native-bench", test))]
mod batch;
#[cfg(feature = "postgres-bench")]
mod postgres;

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
struct Router {
    routes: BTreeMap<Vec<u8>, BTreeSet<u32>>,
    input: Vec<u8>,
    output: Vec<u32>,
}

impl Router {
    fn subscribe(&mut self, token: u32) {
        self.routes
            .entry(self.input.clone())
            .or_default()
            .insert(token);
    }

    fn unsubscribe(&mut self, token: u32) {
        if let Some(peers) = self.routes.get_mut(&self.input) {
            peers.remove(&token);
            if peers.is_empty() {
                self.routes.remove(&self.input);
            }
        }
    }

    fn select(&mut self, key: &[u8], limit: usize) -> bool {
        if let Some(peers) = self.routes.get(key) {
            // A dense candidate list costs more to cross the Wasm boundary than a native scan.
            if self.output.len() + peers.len() >= limit {
                return false;
            }
            self.output.extend(peers);
        }
        true
    }

    fn route(&mut self, limit: usize) -> bool {
        self.output.clear();
        let mut key = std::mem::take(&mut self.input);
        let mut complete = self.select(&key, limit);
        // Try each dotted prefix and the workspace wildcard. Restore the input
        // length on the next call to reserve, before the host fills it again.
        let start = key.iter().position(|b| *b == 0).expect("workspace") + 1;
        for i in (start..key.len()).rev() {
            if i == start || key[i - 1] == b'.' {
                key.truncate(i);
                key.push(b'*');
                if !complete {
                    break;
                }
                complete = self.select(&key, limit);
            }
        }
        self.input = key;
        if complete {
            self.output.sort_unstable();
            self.output.dedup();
        } else {
            self.output.clear();
        }
        complete
    }
}

thread_local! {
    static ROUTER: RefCell<Router> = RefCell::default();
}

// Returned pointers belong to this instance and are consumed synchronously.
// No pointer is accepted from the host. There are no WASI or network imports.
#[no_mangle]
pub extern "C" fn reserve(bytes: usize) -> *mut u8 {
    ROUTER.with_borrow_mut(|router| {
        router.input.resize(bytes, 0);
        router.input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn subscribe(token: u32) {
    ROUTER.with_borrow_mut(|router| router.subscribe(token));
}

#[no_mangle]
pub extern "C" fn unsubscribe(token: u32) {
    ROUTER.with_borrow_mut(|router| router.unsubscribe(token));
}

#[no_mangle]
pub extern "C" fn route() -> *const u32 {
    ROUTER.with_borrow_mut(|router| {
        router.route(usize::MAX);
        router.output.as_ptr()
    })
}

// Zero asks the host to scan. A successful empty Vec still has a non-null pointer.
#[no_mangle]
pub extern "C" fn route_bounded(limit: usize) -> *const u32 {
    ROUTER.with_borrow_mut(|router| {
        if router.route(limit) {
            router.output.as_ptr()
        } else {
            std::ptr::null()
        }
    })
}

#[no_mangle]
pub extern "C" fn count() -> usize {
    ROUTER.with_borrow(|router| router.output.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_subscriptions_are_local_and_removed_when_empty() {
        let mut index = Router::default();
        for (key, token) in [
            ("a\0*", 1),
            ("a\0chat.*", 1),
            ("a\0chat.message.*", 2),
            ("a\0chat.message.created", 3),
            ("b\0*", 4),
            ("a\0ch.*", 5),
        ] {
            index.input = key.into();
            index.subscribe(token);
        }
        index.input = "a\0chat.message.created".into();
        assert!(!index.route(3));
        assert!(index.output.is_empty());
        index.input = "a\0chat.message.created".into();
        assert!(index.route(5));
        assert_eq!(index.output, [1, 2, 3]);
        for key in ["a\0*", "a\0chat.*"] {
            index.input = key.into();
            index.unsubscribe(1);
        }
        assert_eq!(index.routes.len(), 4);
        index.input = "a\0chat.message.created".into();
        assert!(index.route(3));
        assert_eq!(index.output, [2, 3]);
    }
}
