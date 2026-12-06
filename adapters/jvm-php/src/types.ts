/**
 * Contract constants of the Java, Kotlin and PHP adapters.
 *
 * The three adapters share one host-side runner and one tree-sitter worker, but each language keeps
 * its own analyzer id so a grammar update invalidates only the snapshots of that language.
 */

/** Evidence analyzer id of the Java adapter; the worker reports the same value. */
export const JAVA_WORKER_ADAPTER_ID = "java-worker";

/** Evidence analyzer id of the Kotlin adapter; the worker reports the same value. */
export const KOTLIN_WORKER_ADAPTER_ID = "kotlin-worker";

/** Evidence analyzer id of the PHP adapter; the worker reports the same value. */
export const PHP_WORKER_ADAPTER_ID = "php-worker";

/** Adapter version of all three languages; keep it equal to the worker's analyzer version. */
export const TREE_SITTER_ADAPTER_VERSION = "0.1.0";
