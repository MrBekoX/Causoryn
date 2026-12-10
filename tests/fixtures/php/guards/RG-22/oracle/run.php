<?php
define('ABSPATH', __DIR__ . '/../request/');
class WP_List_Table { public static function render(): string { return 'core-table'; } }
require __DIR__ . '/../request/admin.php';
echo show_table(), PHP_EOL;
