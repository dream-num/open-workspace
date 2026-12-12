//! Lane 6 crate: Valkey bus fan-out (RESP2, sharded SPUBLISH/SSUBSCRIBE in cluster mode),
//! cross-node IDLE wakeups, per-domain outbound rate coordination, and cluster mTLS config.

pub mod bus;
pub mod resp;
pub mod tls;

pub use bus::{ClusterBus, ClusterBusConfig, ClusterBusEvent};
pub use open_workspace_mail_model::bus as channels;
pub use resp::{cluster_hash_slot, BusEndpoint};
pub use tls::{
    ensure_rustls_provider, generate_ephemeral_test_tls, load_client_tls_config,
    load_server_tls_config,
};
