<?php
require __DIR__ . '/wp.php';
require __DIR__ . '/other.php';
require __DIR__ . '/../request/my-plugin.php';
// the host never fires plugins_loaded here (an admin-only request, say)
echo my_plugin_store( 'k' ), "\n";
