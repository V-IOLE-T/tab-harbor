# Configuration backup and import

Tab Harbor exports versioned JSON backups and supports replacement or incremental import through `TabHarborConfigSync`.

## Import modes

Replacement import preserves the existing behavior: each recognized key present in the backup replaces the stored value; explicit `null` resets that key to its default; omitted keys remain unchanged. The UI requires confirmation before replacement.

Incremental import treats null values from full backups as absent. It imports appearance and feature preferences only when the user selects the optional checkbox in the mode picker; without that checkbox, current preferences remain unchanged. The optional preference set includes all recognized configuration keys except the three entity lists (shortcuts, saved sessions, and todos), including theme appearance and behavior, language, grouping, ordering, Chrome tab groups, deferred-trigger position, and popup view. Entity lists (`quickShortcuts`, `savedTabSessions`, and `todos`) merge by item `id`: existing IDs are updated in place and new IDs append, while existing items absent from the backup remain. Other arrays represent ordering/state and are replaced as a whole; objects merge recursively, and incoming scalar values replace current values. This avoids carrying stale order IDs into a newly imported order.

The implementation and tests are in `extension/config-sync.js` and `extension/config-sync.test.js`.
